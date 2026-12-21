import { formatOraclePrice } from 'common/perps/oracle-display'
import { PerpContract } from 'common/contract'
import { Notification } from 'common/notification'
import { PerpOrderRequest } from 'common/perps/orders'
import { inferPriceDecimals } from 'common/perps/format'
import { getPrivateUser } from 'shared/utils'
import { getNotificationDestinationsForUser } from 'common/user-notification-preferences'
import { MANIFOLD_AVATAR_URL } from 'common/user'
import { formatMoney, formatMoneyPrecise } from 'common/util/format'
import { nanoid } from 'common/util/random'
import type {
  AdlNotificationResult,
  OracleUpdateResult,
} from 'shared/perps/engine'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { insertNotificationToSupabase } from 'shared/supabase/notifications'

// Emit per-user notifications for one oracle update's liquidations and ADL
// adjustments. Shared by the hourly update-perps job and the fast
// update-oracle-feeds tick so the two paths can't drift. ADL notifications go
// only to users whose positions were actually scaled — applyADL only shrinks
// profitable positions on the winning side, so a blanket "everyone on this
// side" notification would mislead losers.
export const notifyPerpOracleResult = async (
  pg: SupabaseDirectClient,
  contract: PerpContract,
  oraclePrice: number,
  result: AdlNotificationResult & Pick<OracleUpdateResult, 'liquidated'>
) => {
  for (const liq of result.liquidated) {
    await createPerpLiquidationNotification(pg, contract, liq.userId, {
      direction: liq.direction,
      liquidationPrice: liq.liquidationPrice,
      oraclePrice,
      size: liq.size,
      originalCostBasis: liq.originalCostBasis,
    })
  }
  await notifyPerpAdlResult(pg, contract, oraclePrice, result)
}

export const notifyPerpAdlResult = async (
  pg: SupabaseDirectClient,
  contract: PerpContract,
  oraclePrice: number,
  result: AdlNotificationResult
) => {
  for (const adj of result.adlAdjusted) {
    const sizeAfter = adj.position.size
    const sizeBefore = adj.previousPosition.size
    await createPerpAdlNotification(pg, contract, adj.position.userId, {
      direction: adj.position.direction,
      scaleFactor: adj.scaleFactor,
      oraclePrice,
      sizeBefore,
      sizeAfter,
    })
  }
  for (const { position, payout } of result.adlSettled) {
    await createPerpAdlNotification(pg, contract, position.userId, {
      direction: position.direction,
      scaleFactor: 0,
      oraclePrice,
      sizeBefore: position.size,
      sizeAfter: 0,
      settlementPayout: payout,
    })
  }
}

// Notify a user that their perp position was liquidated.
export const createPerpLiquidationNotification = async (
  pg: SupabaseDirectClient,
  contract: PerpContract,
  userId: string,
  data: {
    direction: 'long' | 'short'
    liquidationPrice: number
    oraclePrice: number
    size: number
    originalCostBasis: number
    cause?: 'funding'
  }
) => {
  const privateUser = await getPrivateUser(userId)
  if (!privateUser) return
  const { sendToBrowser } = getNotificationDestinationsForUser(
    privateUser,
    'perp_liquidation'
  )
  if (!sendToBrowser) return

  // Lead with the money. The one number a liquidated trader cares about is
  // how much margin they lost; price context explains why. (QA feedback:
  // "no idea what happened except that I lost".)
  const leverage =
    data.originalCostBasis > 0 ? data.size / data.originalCostBasis : 0
  const levText = leverage >= 1.5 ? `${Math.round(leverage)}× ` : ''
  const decimals = inferPriceDecimals([data.oraclePrice, data.liquidationPrice])
  const lost = `Liquidated: your ${levText}${data.direction} on ${
    contract.question
  } lost its ${formatMoney(data.originalCostBasis)} margin`
  // A funding liquidation happens with the price unchanged, so the price
  // sentence would be false. Name the actual cause instead.
  const sourceText =
    data.cause === 'funding'
      ? `${lost} to funding payments.`
      : `${lost}. The price hit ${formatOraclePrice(
          contract.oracleFeedId,
          data.oraclePrice,
          decimals
        )}, past your liquidation price of ${formatOraclePrice(
          contract.oracleFeedId,
          data.liquidationPrice,
          decimals
        )}.`

  await insertPerpExitNotification(
    pg,
    contract,
    userId,
    'perp_liquidation',
    sourceText,
    data
  )
}

export const createPerpFundingCloseNotification = async (
  pg: SupabaseDirectClient,
  contract: PerpContract,
  userId: string,
  data: {
    direction: 'long' | 'short'
    oraclePrice: number
    fundingCharge: number
    payout: number
    size: number
    originalCostBasis: number
  }
) => {
  const privateUser = await getPrivateUser(userId)
  if (!privateUser) return
  const { sendToBrowser } = getNotificationDestinationsForUser(
    privateUser,
    'perp_funding_close'
  )
  if (!sendToBrowser) return

  const sourceText = `Your ${data.direction} on ${
    contract.question
  } closed because the ${formatMoneyPrecise(
    data.fundingCharge
  )} funding charge left too little margin. Your payout was ${formatMoneyPrecise(
    data.payout
  )}.`
  await insertPerpExitNotification(
    pg,
    contract,
    userId,
    'perp_funding_close',
    sourceText,
    data
  )
}

const insertPerpExitNotification = async (
  pg: SupabaseDirectClient,
  contract: PerpContract,
  userId: string,
  reason: 'perp_liquidation' | 'perp_funding_close',
  sourceText: string,
  data: Record<string, unknown>
) => {
  const notification: Notification = {
    id: nanoid(6),
    userId,
    reason,
    createdTime: Date.now(),
    isSeen: false,
    sourceId: contract.id,
    sourceType: 'contract',
    sourceUpdateType: 'updated',
    sourceContractId: contract.id,
    sourceContractTitle: contract.question,
    sourceContractSlug: contract.slug,
    sourceContractCreatorUsername: contract.creatorUsername,
    sourceUserName: contract.creatorName,
    sourceUserUsername: contract.creatorUsername,
    sourceUserAvatarUrl: contract.creatorAvatarUrl ?? MANIFOLD_AVATAR_URL,
    sourceSlug: contract.slug,
    sourceTitle: contract.question,
    sourceText,
    data,
  }
  await insertNotificationToSupabase(notification, pg)
}

// Notify a user that ADL (auto-deleveraging) reduced their position.
export const createPerpAdlNotification = async (
  pg: SupabaseDirectClient,
  contract: PerpContract,
  userId: string,
  data: {
    direction: 'long' | 'short'
    scaleFactor: number
    oraclePrice: number
    sizeBefore?: number
    sizeAfter?: number
    settlementPayout?: number
  }
) => {
  const privateUser = await getPrivateUser(userId)
  if (!privateUser) return
  const { sendToBrowser } = getNotificationDestinationsForUser(
    privateUser,
    'perp_adl'
  )
  if (!sendToBrowser) return

  // Throttle: while price grinds along the ADL boundary, every tick re-shaves
  // the same position — one dev position got 55 notifications in an
  // afternoon. One per user/contract/hour is signal; the rest is spam. The
  // position panel still shows the live size.
  if (data.settlementPayout == null) {
    const recent = await pg.oneOrNone(
      `select 1 from user_notifications
       where user_id = $1
         and data->>'reason' = 'perp_adl'
         and data->>'sourceContractId' = $2
         and ((data->>'createdTime')::bigint) > $3
       limit 1`,
      [userId, contract.id, Date.now() - 60 * 60 * 1000]
    )
    if (recent) return
  }

  // "Auto-deleveraged by 85.7%" is opaque to a normal user. Say what
  // happened, to which market, by how much, and why - and that their cost
  // basis is untouched (only the claim on future profit was scaled).
  const cutPct = ((1 - data.scaleFactor) * 100).toFixed(1)
  const sizes =
    data.sizeBefore != null && data.sizeAfter != null
      ? ` (${formatMoney(data.sizeBefore)} -> ${formatMoney(
          data.sizeAfter
        )} notional)`
      : ''
  const sourceText =
    data.settlementPayout != null
      ? `Your ${data.direction} on ${
          contract.question
        } was fully auto-deleveraged${sizes} to stay payable. The position is closed and its ${formatMoneyPrecise(
          data.settlementPayout
        )} remaining margin was returned to your balance.`
      : `Your ${data.direction} on ${contract.question} was reduced ${cutPct}%${sizes} to stay payable: your unrealized profit exceeded what the other side's pool can pay. Your cost basis is unchanged.`

  const notification: Notification = {
    id: nanoid(6),
    userId,
    reason: 'perp_adl',
    createdTime: Date.now(),
    isSeen: false,
    sourceId: contract.id,
    sourceType: 'contract',
    sourceUpdateType: 'updated',
    sourceContractId: contract.id,
    sourceContractTitle: contract.question,
    sourceContractSlug: contract.slug,
    sourceContractCreatorUsername: contract.creatorUsername,
    sourceUserName: contract.creatorName,
    sourceUserUsername: contract.creatorUsername,
    sourceUserAvatarUrl: contract.creatorAvatarUrl ?? MANIFOLD_AVATAR_URL,
    sourceSlug: contract.slug,
    sourceTitle: contract.question,
    sourceText,
    data: data as any,
  }
  await insertNotificationToSupabase(notification, pg)
}

// Notify a user that a queued order was rejected or expired. Orders execute
// after the trader may have left the page, and a failed close leaves the
// position open, so this cannot rely on the page's own poller.
export const createPerpOrderFailedNotification = async (
  pg: SupabaseDirectClient,
  contract: PerpContract,
  userId: string,
  data: { orderId: string; request: PerpOrderRequest; error: string | null }
) => {
  const privateUser = await getPrivateUser(userId)
  if (!privateUser) return
  const { sendToBrowser } = getNotificationDestinationsForUser(
    privateUser,
    'perp_order_failed'
  )
  if (!sendToBrowser) return

  const { request } = data
  // A trade order can be an open, an add or a flip: name it, not the outcome.
  const what =
    request.kind === 'close'
      ? `order to close your ${request.direction}`
      : `${formatMoney(request.mana)} ${request.direction} order`
  // A close can fail because the position is already gone (liquidated), so
  // don't claim it is still open.
  const consequence =
    request.kind === 'close'
      ? 'Any position you still hold stays open.'
      : 'Any reserved mana was returned.'
  // Order errors are not all full sentences ("No eligible price arrived
  // before expiry"), so end the reason before the next one starts.
  const reason = (data.error ?? 'it could not be filled').trim()
  const sourceText = `Your ${what} on ${
    contract.question
  } did not execute: ${reason}${
    /[.!?]$/.test(reason) ? '' : '.'
  } ${consequence}`

  const notification: Notification = {
    // Order-derived, so a redelivered outbox entry inserts nothing new.
    id: `perp-order-${data.orderId}`,
    userId,
    reason: 'perp_order_failed',
    createdTime: Date.now(),
    isSeen: false,
    sourceId: contract.id,
    sourceType: 'contract',
    sourceUpdateType: 'updated',
    sourceContractId: contract.id,
    sourceContractTitle: contract.question,
    sourceContractSlug: contract.slug,
    sourceContractCreatorUsername: contract.creatorUsername,
    sourceUserName: contract.creatorName,
    sourceUserUsername: contract.creatorUsername,
    sourceUserAvatarUrl: contract.creatorAvatarUrl ?? MANIFOLD_AVATAR_URL,
    sourceSlug: contract.slug,
    sourceTitle: contract.question,
    sourceText,
  }
  await insertNotificationToSupabase(notification, pg)
}
