import { JSONContent } from '@tiptap/core'
import {
  APIError,
  APIHandler,
  requireSignedInSession,
} from 'api/helpers/endpoint'
import { Contract } from 'common/contract'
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
  broadcastContractUpdate,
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
    if (contract.deleted) {
      if (!isAdminId(auth.uid))
        throw new APIError(403, 'Deleted markets cannot be edited')
      requireSignedInSession(auth, 'edit a deleted market')
    }
    // A market someone else unlisted stays unlisted until a mod relists it.
    const checkRelist = (
      current: Pick<Contract, 'visibility' | 'unlistedById'>
    ) => {
      if (
        visibility === 'public' &&
        current.visibility === 'unlisted' &&
        current.unlistedById &&
        current.unlistedById !== auth.uid
      ) {
        if (!isAdminId(auth.uid) && !isModId(auth.uid))
          throw new APIError(
            403,
            'Only a moderator or admin can relist this market.'
          )
        requireSignedInSession(auth, 'relist a market unlisted by someone else')
      }
    }
    checkRelist(contract)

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
      requireSignedInSession(auth, 'change a perp ticker')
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
      requireSignedInSession(auth, 'adjust the home page score')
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

    // Creators can opt out of betting. Only signed-in staff can undo it.
    if (creatorBannedFromBetting === false) {
      if (!isAdminId(auth.uid) && !isModId(auth.uid)) {
        throw new APIError(
          403,
          'Only a moderator or admin can reverse the creator betting ban'
        )
      }
      requireSignedInSession(auth, 'reverse the creator betting ban')
    }

    if (contract.isResolved && closeTime !== undefined) {
      throw new APIError(403, 'Cannot update closeTime for resolved contracts')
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

    const buildUpdate = (currentVisibility: Contract['visibility']) => {
      const update = removeUndefinedProps({
        question,
        coverImageUrl,
        closeTime,
        visibility,
        // Record who unlists a listed market, and a mod who unlists someone
        // else's market again. The creator unlisting it again does not
        // replace a mod's record, so the mod's unlisting stands.
        unlistedById:
          visibility === 'unlisted' &&
          (currentVisibility !== 'unlisted' || contract.creatorId !== auth.uid)
            ? auth.uid
            : undefined,
        addAnswersMode,
        sort,
        description,
        display,
        creatorBannedFromBetting,
        ticker,
        lastUpdatedTime: Date.now(),
      })
      return {
        ...update,
        coverImageUrl:
          coverImageUrl === null
            ? FieldVal.delete()
            : update.coverImageUrl || undefined,
      }
    }
    if (visibility === undefined) {
      await updateContract(pg, contractId, buildUpdate(contract.visibility))
    } else {
      // A mod can unlist the market after the read above. Check and record
      // who unlisted it against the locked row, so their unlisting stands.
      const { updated, update } = await pg.tx(async (tx) => {
        const current = await tx.one<{
          visibility: Contract['visibility']
          unlisted_by_id: string | null
        }>(
          `select visibility, data->>'unlistedById' as unlisted_by_id
           from contracts where id = $1
           for update`,
          [contractId]
        )
        checkRelist({
          visibility: current.visibility,
          unlistedById: current.unlisted_by_id ?? undefined,
        })
        const update = buildUpdate(current.visibility)
        return {
          updated: await updateContract(tx, contractId, update, {
            broadcast: false,
          }),
          update,
        }
      })
      broadcastContractUpdate(updated, update)
    }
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
