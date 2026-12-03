import { JSONContent } from '@tiptap/core'
import {
  APIError,
  APIHandler,
  requireSignedInSession,
} from 'api/helpers/endpoint'
import { Contract, isMultiCpmm } from 'common/contract'
import { ENV, isAdminId, isModId } from 'common/envs/constants'
import { isMnxOwnedPerp } from 'common/perps/creator-accounts'
import { getPerpFeedTicker } from 'common/perps/ticker'
import { DAY_MS } from 'common/util/time'
import { buildArray } from 'common/util/array'
import { removeUndefinedProps } from 'common/util/object'
import { isEmpty } from 'lodash'
import { trackPublicEvent } from 'shared/analytics'
import { trackAuditEvent } from 'shared/audit-events'
import { throwErrorIfNotMod } from 'shared/helpers/auth'
import { ALL_PERP_LAUNCH_MARKETS } from 'shared/perps/launch-manifest'
import { recordContractEdit } from 'shared/record-contract-edit'
import {
  updateContract,
  updateContractNativeColumns,
} from 'shared/supabase/contracts'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { FieldVal } from 'shared/supabase/utils'
import { anythingToRichText } from 'shared/tiptap'
import { getContract, log, revalidateContractStaticProps } from 'shared/utils'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'

export const updateMarket: APIHandler<'market/:contractId/update'> =
  onlyUsersWhoCanPerformAction('updateMarket', async (body, auth) => {
    const { contractId, ...fields } = body
    if (isEmpty(fields))
      throw new APIError(400, 'Must provide some change to the contract')

    const {
      visibility,
      addAnswersMode,
      answersNeedApproval,
      answerAutoApproveMs,
      closeTime,
      sort,
      question,
      coverImageUrl,
      display,
      homePageScoreAdjustment,
      homePageScoreAdjustmentDays,
      creatorBannedFromBetting,
      ticker,

      description: raw,
      descriptionHtml: html,
      descriptionMarkdown: markdown,
      descriptionJson: jsonString,
    } = fields

    const description = anythingToRichText({ raw, html, markdown, jsonString })
    const pg = createSupabaseDirectClient()
    const contract = await getContract(pg, contractId)
    if (!contract) throw new APIError(404, `Contract ${contractId} not found`)
    // Editing someone else's market (close time, who may add answers,
    // visibility...) is a mod power: a signed-in session only.
    if (contract.creatorId !== auth.uid) {
      throwErrorIfNotMod(auth.uid)
      requireSignedInSession(auth, "edit someone else's market")
    }
    if (contract.deleted && !isAdminId(auth.uid))
      throw new APIError(403, 'Deleted markets cannot be edited')

    const launchDefinition =
      contract.outcomeType === 'PERP'
        ? ALL_PERP_LAUNCH_MARKETS.find(
            (market) => market.feedId === contract.oracleFeedId
          )
        : undefined
    if (
      launchDefinition &&
      // MNX owns its display copy. The creator/mod permission check above
      // still applies; oracle feed and ticker cannot be changed by the partner.
      !isMnxOwnedPerp(contract, ENV) &&
      question !== undefined &&
      question !== launchDefinition.question
    )
      throw new APIError(
        400,
        `The launch title for ${launchDefinition.feedId} must be "${launchDefinition.question}". The ticker and market type are shown separately.`
      )

    if (ticker !== undefined) {
      if (contract.outcomeType !== 'PERP')
        throw new APIError(400, 'Only perpetual markets have a ticker')
      // Perps are admin-created, and the ticker is how search and the /perps
      // hub identify the market — not a creator-editable title.
      if (!isAdminId(auth.uid))
        throw new APIError(403, 'Only admins can change a perp market ticker')
      // Same rule as create-perp: a feed named in PERP_FEED_TICKERS has one
      // ticker for every market on it.
      const canonicalTicker = getPerpFeedTicker(contract.oracleFeedId)
      if (canonicalTicker && ticker !== canonicalTicker)
        throw new APIError(
          400,
          `The ticker for ${contract.oracleFeedId} must be "${canonicalTicker}" (PERP_FEED_TICKERS in common/perps/ticker.ts). Change it there if the feed should be renamed.`
        )
    }

    const isUpdatingHomePageScoreAdjustment =
      homePageScoreAdjustment !== undefined ||
      homePageScoreAdjustmentDays !== undefined

    if (isUpdatingHomePageScoreAdjustment) {
      if (!isAdminId(auth.uid) && !isModId(auth.uid)) {
        throw new APIError(
          403,
          'Only admins or mods can update the home page score adjustment'
        )
      }
      if (homePageScoreAdjustment === undefined) {
        throw new APIError(
          400,
          'Must provide homePageScoreAdjustment when updating the home page score adjustment'
        )
      }
      if (
        homePageScoreAdjustment === null &&
        homePageScoreAdjustmentDays !== undefined
      ) {
        throw new APIError(
          400,
          'Cannot provide homePageScoreAdjustmentDays when clearing the home page score adjustment'
        )
      }
      if (
        homePageScoreAdjustment !== null &&
        homePageScoreAdjustmentDays === undefined
      ) {
        throw new APIError(
          400,
          'Must provide homePageScoreAdjustmentDays when setting the home page score adjustment'
        )
      }
    }

    if (creatorBannedFromBetting !== undefined) {
      // Only the creator or a mod/admin can set this flag
      if (
        contract.creatorId !== auth.uid &&
        !isAdminId(auth.uid) &&
        !isModId(auth.uid)
      ) {
        throw new APIError(
          403,
          'Only the creator or a moderator can set the creator betting ban'
        )
      }
      // Only a mod/admin can unset it
      if (
        !creatorBannedFromBetting &&
        contract.creatorId === auth.uid &&
        !isAdminId(auth.uid) &&
        !isModId(auth.uid)
      ) {
        throw new APIError(
          403,
          'Only a moderator or admin can reverse the creator betting ban'
        )
      }
    }

    if (contract.isResolved && closeTime !== undefined) {
      throw new APIError(403, 'Cannot update closeTime for resolved contracts')
    }

    // Holding answers for the creator's approval (common/pending-answer.ts).
    // Turning it off doesn't touch answers already held: they stay with the
    // creator to approve or decline, and keep any automatic approval they
    // were promised.
    if (
      answersNeedApproval !== undefined ||
      answerAutoApproveMs !== undefined
    ) {
      if (contract.outcomeType !== 'MULTIPLE_CHOICE' || !isMultiCpmm(contract))
        throw new APIError(
          400,
          'Only multiple choice markets can hold answers for approval'
        )
      if (
        typeof answerAutoApproveMs === 'number' &&
        !(answersNeedApproval ?? contract.answersNeedApproval)
      )
        throw new APIError(
          400,
          'Answers are only approved automatically where they need approval'
        )
    }

    if (
      contract.siblingContractId &&
      (description != undefined || question != undefined) &&
      !isAdminId(auth.uid) &&
      contract.creatorId !== auth.uid
    ) {
      throw new APIError(
        403,
        'Only Manifold team or the question creator can update title/description of sweepcash questions'
      )
    }

    const update = removeUndefinedProps({
      question,
      coverImageUrl,
      closeTime,
      visibility,
      unlistedById: visibility === 'unlisted' ? auth.uid : undefined,
      addAnswersMode,
      answersNeedApproval,
      answerAutoApproveMs: answerAutoApproveMs ?? undefined,
      sort,
      description,
      display,
      creatorBannedFromBetting,
      ticker,
      lastUpdatedTime: Date.now(),
    })
    await updateContract(pg, contractId, {
      ...update,
      coverImageUrl:
        coverImageUrl === null
          ? FieldVal.delete()
          : update.coverImageUrl || undefined,
      // No wait is kept once it's turned off, or approval is.
      ...(answerAutoApproveMs === null || answersNeedApproval === false
        ? { answerAutoApproveMs: FieldVal.delete() }
        : {}),
    })
    const homePageScoreAdjustmentExpiresAt =
      homePageScoreAdjustment != null && homePageScoreAdjustmentDays != null
        ? Date.now() + homePageScoreAdjustmentDays * DAY_MS
        : null
    if (isUpdatingHomePageScoreAdjustment) {
      await updateContractNativeColumns(pg, contractId, {
        home_page_score_adjustment: homePageScoreAdjustment,
        home_page_score_adjustment_expires_at:
          homePageScoreAdjustmentExpiresAt == null
            ? null
            : new Date(homePageScoreAdjustmentExpiresAt).toISOString(),
      })
    }

    // Cancel creator's open limit orders when banning from betting
    if (creatorBannedFromBetting === true) {
      const { convertBet } = await import('common/supabase/bets')
      const { cancelLimitOrdersQuery } = await import('shared/supabase/bets')
      const { broadcastOrders } = await import('shared/websockets/helpers')
      const creatorLimitOrders = await pg.map(
        `select * from contract_bets
         where contract_id = $1
           and user_id = $2
           and not is_filled
           and not is_cancelled
           and (expires_at is null or expires_at > now())`,
        [contractId, contract.creatorId],
        convertBet
      )
      if (creatorLimitOrders.length > 0) {
        const { query, bets } = cancelLimitOrdersQuery(
          creatorLimitOrders as any[]
        )
        await pg.none(query)
        broadcastOrders(bets)
        log(
          `Cancelled ${creatorLimitOrders.length} limit orders for creator ${contract.creatorId} on contract ${contractId}`
        )
      }
    }

    log(`updated fields: ${Object.keys(fields).join(', ')}`)

    return {
      result: { success: true },
      continue: async () =>
        updateMarketContinuation(
          contract,
          auth.uid,
          visibility,
          closeTime,
          addAnswersMode,
          question,
          description,
          isUpdatingHomePageScoreAdjustment,
          homePageScoreAdjustment,
          homePageScoreAdjustmentExpiresAt ?? undefined,
          creatorBannedFromBetting
        ),
    }
  })

// Note: the contract data passed, which should not be the new data, is saved to the contract_edits table
export const updateMarketContinuation = async (
  contract: Contract,
  userId: string,
  visibility: string | undefined,
  closeTime: number | undefined,
  addAnswersMode: string | undefined,
  question: string | undefined,
  description: JSONContent | undefined,
  isUpdatingHomePageScoreAdjustment: boolean,
  homePageScoreAdjustment: number | null | undefined,
  homePageScoreAdjustmentExpiresAt: number | undefined,
  creatorBannedFromBetting: boolean | undefined
) => {
  log(`Revalidating contract ${contract.id}.`)
  await revalidateContractStaticProps(contract)
  await trackPublicEvent(
    userId,
    'update market',
    removeUndefinedProps({
      contractId: contract.id,
      visibility,
      closeTime,
      addAnswersMode,
      homePageScoreAdjustment,
      homePageScoreAdjustmentExpiresAt,
    })
  )
  if (isUpdatingHomePageScoreAdjustment) {
    await trackAuditEvent(
      userId,
      'admin update market home page score adjustment',
      contract.id,
      undefined,
      removeUndefinedProps({
        homePageScoreAdjustment,
        homePageScoreAdjustmentExpiresAt,
      })
    )
  }
  if (
    question ||
    closeTime ||
    visibility ||
    description ||
    creatorBannedFromBetting !== undefined
  ) {
    await recordContractEdit(
      contract,
      userId,
      buildArray([
        question && 'question',
        closeTime && 'closeTime',
        visibility && 'visibility',
        description && 'description',
        creatorBannedFromBetting !== undefined && 'creatorBannedFromBetting',
      ])
    )
  }
}
