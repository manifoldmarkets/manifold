import { groupBy, mapValues, sumBy } from 'lodash'
import { HOUSE_LIQUIDITY_PROVIDER_ID } from 'common/antes'
import {
  Contract,
  MarketContract,
  MultiContract,
  PseudoNumericContract,
  isMultiCpmm,
} from 'common/contract'
import { getPseudoProbability } from 'common/pseudo-numeric'
import { getPerpPositionTotalCost } from 'common/perps/pnl'
import {
  getContract,
  getUser,
  isProd,
  log,
  revalidateContractStaticProps,
} from 'shared/utils'
import {
  APIError,
  type APIHandler,
  requireSignedInSession,
  validate,
} from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'
import { resolveMarketHelper } from 'shared/resolve-market-helpers'
import { throwErrorIfNotAdmin, throwErrorIfNotMod } from 'shared/helpers/auth'
import { ValidatedAPIParams } from 'common/api/schema'
import {
  resolveBinarySchema,
  resolveMultiSchema,
  resolvePseudoNumericSchema,
} from 'common/api/market-types'
import { betsQueue } from 'shared/helpers/fn-queue'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { SWEEPSTAKES_MOD_IDS } from 'common/envs/constants'
import { notifyPerpOracleResult } from 'shared/notifications/perps'
import { trackPublicEvent } from 'shared/analytics'
import { recordContractEdit } from 'shared/record-contract-edit'
import { createContractResolvedNotifications } from 'shared/create-notification'
import { getContractMetricsForContract } from 'shared/helpers/user-contract-metrics'
import {
  broadcastUpdatedContract,
  broadcastUpdatedMetrics,
} from 'shared/websockets/helpers'

export const resolveMarket: APIHandler<'market/:contractId/resolve'> =
  onlyUsersWhoCanPerformAction(
    'resolveMarket',
    async (props, auth, request) => {
      return await betsQueue.enqueueFnFirst(
        () => resolveMarketMain(props, auth, request),
        [props.contractId, auth.uid]
      )
    }
  )

export const resolveMarketMain: APIHandler<
  'market/:contractId/resolve'
> = async (props, auth) => {
  const db = createSupabaseDirectClient()

  const { contractId } = props
  const contract = await getContract(db, contractId)
  if (!contract) throw new APIError(404, 'Contract not found')
  // Resolving a prize cash market pays out real money.
  if (contract.token === 'CASH')
    requireSignedInSession(auth, 'resolve a prize cash market')

  const { creatorId, outcomeType } = contract
  if (outcomeType === 'STONK') {
    throw new APIError(403, 'STONK contracts cannot be resolved')
  }

  const caller = await getUser(auth.uid)
  if (!caller) throw new APIError(400, 'Caller not found')
  if (caller.userDeleted)
    throw new APIError(403, 'Your account has been deleted')
  // Resolving someone else's market pays out on it: a moderator power, so a
  // signed-in session only. Creators' own keys (and bots) still resolve.
  if (creatorId !== auth.uid) {
    throwErrorIfNotMod(auth.uid)
    requireSignedInSession(auth, "resolve someone else's market")
  }

  const creator = caller.id === creatorId ? caller : await getUser(creatorId)
  if (!creator) throw new APIError(500, 'Creator not found')

  // Perps have a dedicated resolution path: close all positions at oracle
  // price, refund residual pool to the creator, and mark the contract
  // resolved. Bypass the CPMM/multi resolution helper entirely.
  if (outcomeType === 'PERP') {
    // Stricter than the creator-or-mod gate above. Resolution force-settles
    // every open position at the oracle price and cannot be undone, and a
    // perp is meant to run indefinitely — there is no "correct" time to end
    // one. Match the admin gate already on every other perp state-mutating
    // endpoint (create-perp, update-perp-config, add-perp-subsidy).
    throwErrorIfNotAdmin(auth.uid)
    requireSignedInSession(auth, 'resolve a perp')
    if (contract.isResolved)
      throw new APIError(403, 'Contract already resolved')
    const { resolvePerp } = await import('shared/perps/engine')
    const result = await resolvePerp(contractId, auth.uid)
    return {
      result: { message: 'success' },
      continue: async () => {
        const resolvedContract = await getContract(db, contractId)
        if (!resolvedContract || resolvedContract.outcomeType !== 'PERP') {
          log.error(
            `Could not load resolved PERP contract ${contractId} for post-resolution updates`
          )
          return
        }

        const contractMetrics = await getContractMetricsForContract(
          db,
          contractId,
          null
        )
        broadcastUpdatedContract(resolvedContract.visibility, resolvedContract)
        broadcastUpdatedMetrics(contractMetrics)

        const positionsByUser = groupBy(result.closedPositions, 'userId')
        const userPayouts = mapValues(positionsByUser, (positions) =>
          sumBy(positions, ({ payout }) =>
            Number.isFinite(payout) ? Math.max(payout, 0) : 0
          )
        )
        // Describe only the position settled in this resolution. Pairing
        // lifetime invested volume with the final settlement payout would
        // overstate losses for a trader who previously closed and reopened.
        const userIdToContractMetric = mapValues(
          positionsByUser,
          (positions) => {
            const invested = sumBy(positions, getPerpPositionTotalCost)
            const payout = sumBy(positions, ({ payout }) =>
              Number.isFinite(payout) ? Math.max(payout, 0) : 0
            )
            return { invested, profit: payout - invested }
          }
        )

        const results = await Promise.allSettled([
          notifyPerpOracleResult(
            db,
            resolvedContract,
            result.finalPrice,
            result
          ),
          trackPublicEvent(auth.uid, 'resolve market', {
            resolution: 'MKT',
            contractId,
          }),
          recordContractEdit(contract, auth.uid, [
            'poolLong',
            'poolShort',
            'oraclePrice',
            'oraclePriceTime',
            'isResolved',
            'resolutionTime',
            'resolverId',
            'resolution',
            'resolvedOraclePrice',
            'lastUpdatedTime',
          ]),
          revalidateContractStaticProps(resolvedContract),
          createContractResolvedNotifications(
            resolvedContract,
            caller,
            creator,
            'MKT',
            undefined,
            undefined,
            undefined,
            {
              userIdToContractMetric,
              userPayouts,
              creatorPayout: 0,
            }
          ),
        ])
        results.forEach((postResolutionResult) => {
          if (postResolutionResult.status === 'rejected') {
            log.error(
              `PERP ${contractId} post-resolution update failed`,
              postResolutionResult.reason
            )
          }
        })
      },
    }
  }

  if (
    isProd() &&
    contract.token === 'CASH' &&
    auth.uid !== HOUSE_LIQUIDITY_PROVIDER_ID &&
    !SWEEPSTAKES_MOD_IDS.includes(auth.uid)
  ) {
    throw new APIError(
      403,
      'Only the Manifold account and approved mods can resolve sweepcash markets'
    )
  }

  if (contract.resolution) throw new APIError(403, 'Contract already resolved')

  const resolutionParams = getResolutionParams(contract, props)

  if ('answerId' in resolutionParams && 'answers' in contract) {
    const { answerId } = resolutionParams
    const answer = contract.answers.find((a) => a.id === answerId)
    if (answer?.resolution) {
      throw new APIError(403, `${answerId} answer is already resolved`)
    }
  }

  log('Resolving market ', {
    contractSlug: contract.slug,
    contractId,
    resolutionParams,
  })

  // The helper announces each paid user's final balance itself, once, as
  // soon as the resolution commits: nothing to announce here.
  await resolveMarketHelper(
    contract as MarketContract,
    caller,
    creator,
    // With an API key, staff resolve their own markets as any creator would.
    { ...resolutionParams, staffOverrides: auth.creds?.kind !== 'key' }
  )
  return { message: 'success' }
}

export function getResolutionParams(
  contract: Contract,
  props: ValidatedAPIParams<'market/:contractId/resolve'>
) {
  const { outcomeType } = contract
  const isMultiChoice = isMultiCpmm(contract)

  // Routing: independent multi (shouldAnswersSumToOne = false) resolves PER ANSWER (binary
  // schema + answerId); linked multi resolves WHOLE MARKET only (multi schema below — even
  // CHOOSE_ONE becomes a full resolutions map, never a per-answer resolve). This branch is
  // the single enforcement point of "linked answers are never individually resolved".
  // cpmm-multi-2 reserves relaxing this to allow early per-answer NO resolution of linked
  // answers (see the CPMMMulti doc comment in common/src/contract.ts) — don't add new code
  // that bakes the whole-market-only assumption into cpmm-multi-2 handling.
  if (
    outcomeType === 'BINARY' ||
    (isMultiChoice && !contract.shouldAnswersSumToOne)
  ) {
    const binaryParams = validate(resolveBinarySchema, props)
    if (binaryParams.answerId && !isMultiChoice) {
      throw new APIError(
        400,
        'answerId field is only allowed for multiple choice markets'
      )
    }
    if (isMultiChoice && !binaryParams.answerId) {
      throw new APIError(
        400,
        'answerId field is required for multiple choice markets'
      )
    }
    if (binaryParams.answerId && isMultiChoice)
      validateAnswerCpmm(contract, binaryParams.answerId)
    return {
      ...binaryParams,
      value: undefined,
      resolutions: undefined,
    }
  } else if (outcomeType === 'PSEUDO_NUMERIC') {
    const params = validate(resolvePseudoNumericSchema, props)
    if (params.outcome === 'CANCEL') {
      return { ...params, resolutions: undefined }
    }
    // The market shows `value` as its result, so pay out at the probability
    // `value` maps to rather than trusting a separately sent probabilityInt.
    const { min, max, isLogScale } = contract as PseudoNumericContract
    return {
      outcome: params.outcome,
      value: params.value,
      probabilityInt:
        100 * getPseudoProbability(params.value, min, max, isLogScale),
      resolutions: undefined,
    }
  } else if (isMultiChoice || outcomeType === 'NUMBER') {
    const cpmmMultiParams = validate(resolveMultiSchema, props)
    const { outcome } = cpmmMultiParams
    if (outcome === 'CANCEL') {
      return {
        outcome: 'CANCEL',
        resolutions: undefined,
        value: undefined,
        probabilityInt: undefined,
      }
    } else if (outcome === 'CHOOSE_ONE') {
      const { answerId } = cpmmMultiParams
      validateAnswerCpmm(contract, answerId)
      const resolutions = { [answerId]: 100 }
      return {
        outcome: answerId,
        resolutions,
        value: undefined,
        probabilityInt: undefined,
      }
    } else if (outcome === 'CHOOSE_MULTIPLE') {
      const { resolutions } = cpmmMultiParams
      resolutions.forEach(({ answerId }) =>
        validateAnswerCpmm(contract, answerId)
      )
      const pctSum = sumBy(resolutions, ({ pct }) => pct)
      if (Math.abs(pctSum - 100) > 0.1) {
        throw new APIError(400, 'Resolution percentages must sum to 100')
      }
      return {
        outcome,
        resolutions: Object.fromEntries(
          resolutions.map((r) => [r.answerId, r.pct])
        ),
        value: undefined,
        probabilityInt: undefined,
      }
    }
  }
  throw new APIError(400, `Invalid outcome type: ${outcomeType}`)
}

function validateAnswerCpmm(contract: MultiContract, answerId: string) {
  const validIds = contract.answers.map((a) => a.id)
  if (!validIds.includes(answerId)) {
    throw new APIError(403, `${answerId} is not a valid answer ID`)
  }
}
