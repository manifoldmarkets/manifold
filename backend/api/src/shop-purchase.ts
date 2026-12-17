import { APIError, type APIHandler } from './helpers/endpoint'
import { runTxnOutsideBetQueue, type TxnData } from 'shared/txn/run-txn'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { getUser } from 'shared/utils'
import {
  checkMembershipQuote,
  checkPriceCeiling,
  runShopCheckout,
} from './helpers/shop-checkout'
import {
  getShopItem,
  getEntitlementId,
  isMerchItem,
  EXCLUSIVE_SLOTS,
  getEntitlementIdsForSlot,
  isSeasonalItemAvailable,
  getSeasonalAvailabilityText,
  AchievementRequirement,
} from 'common/shop/items'
import { advanceGrants } from 'shared/membership-grants'
import { publishExpiryNotice } from 'shared/membership-expiry-notice'
import { recordMembershipPayment } from 'shared/membership-payments'
import {
  getActivePaidSupporterEntitlement,
  membershipChangeCredit,
  membershipQuote,
} from 'common/membership-grants'
import { UserEntitlement } from 'common/shop/types'
import {
  applyShopDiscount,
  getActiveHolidaySale,
  getShopDiscount,
  HOLIDAY_SALE_CHARGE_GRACE_MS,
} from 'common/holiday-sale'
import {
  SUPPORTER_ENTITLEMENT_IDS,
  getBenefit,
  getMaxStreakFreezes,
} from 'common/supporter-config'
import {
  getActiveSupporterEntitlements,
  getUserEntitlements,
} from 'shared/supabase/entitlements'
import { UserUpdate } from 'shared/supabase/users'
import { broadcastShopUserState } from 'shared/shop-broadcast'

// Runs large read-only aggregate queries OUTSIDE the write transaction to avoid
// holding locks open during expensive scans.
async function checkItemRequirement(
  pg: SupabaseDirectClient,
  userId: string,
  requirement: AchievementRequirement
): Promise<void> {
  const { type, threshold, description } = requirement
  let userValue = 0
  let valueName = ''

  switch (type) {
    case 'streak': {
      const row = await pg.oneOrNone<{ currentBettingStreak: number }>(
        `SELECT COALESCE((data->>'currentBettingStreak')::int, 0) as "currentBettingStreak" FROM users WHERE id = $1`,
        [userId]
      )
      userValue = row?.currentBettingStreak ?? 0
      valueName = 'streak'
      break
    }
    case 'profit': {
      const row = await pg.oneOrNone<{ profit: number }>(
        `SELECT COALESCE(SUM(profit), 0) as profit FROM user_contract_metrics WHERE user_id = $1 AND profit > 0`,
        [userId]
      )
      userValue = row?.profit ?? 0
      valueName = 'profit'
      break
    }
    case 'loss': {
      const row = await pg.oneOrNone<{ loss: number }>(
        `SELECT COALESCE(SUM(ABS(profit)), 0) as loss FROM user_contract_metrics WHERE user_id = $1 AND profit < 0`,
        [userId]
      )
      userValue = row?.loss ?? 0
      valueName = 'loss'
      break
    }
    case 'yesProfit': {
      // Profit from contracts where the user has net-bought YES.
      // Excludes redemption bets (sells) so we measure conviction on entry,
      // not net current position.
      const row = await pg.oneOrNone<{ profit: number }>(
        `WITH user_direction AS (
           SELECT contract_id,
                  SUM(CASE WHEN outcome = 'YES' THEN amount ELSE 0 END) -
                  SUM(CASE WHEN outcome = 'NO'  THEN amount ELSE 0 END) AS net_yes
             FROM contract_bets
            WHERE user_id = $1
              AND is_redemption = false
            GROUP BY contract_id
         )
         SELECT COALESCE(SUM(ucm.profit), 0) AS profit
           FROM user_contract_metrics ucm
           JOIN user_direction ud ON ud.contract_id = ucm.contract_id
          WHERE ucm.user_id = $1
            AND ucm.answer_id IS NULL
            AND ucm.profit > 0
            AND ud.net_yes > 0`,
        [userId]
      )
      userValue = row?.profit ?? 0
      valueName = 'YES-side profit'
      break
    }
    case 'noProfit': {
      // Profit from contracts where the user has net-bought NO.
      // Excludes redemption bets (sells) so we measure conviction on entry,
      // not net current position.
      const row = await pg.oneOrNone<{ profit: number }>(
        `WITH user_direction AS (
           SELECT contract_id,
                  SUM(CASE WHEN outcome = 'YES' THEN amount ELSE 0 END) -
                  SUM(CASE WHEN outcome = 'NO'  THEN amount ELSE 0 END) AS net_yes
             FROM contract_bets
            WHERE user_id = $1
              AND is_redemption = false
            GROUP BY contract_id
         )
         SELECT COALESCE(SUM(ucm.profit), 0) AS profit
           FROM user_contract_metrics ucm
           JOIN user_direction ud ON ud.contract_id = ucm.contract_id
          WHERE ucm.user_id = $1
            AND ucm.answer_id IS NULL
            AND ucm.profit > 0
            AND ud.net_yes < 0`,
        [userId]
      )
      userValue = row?.profit ?? 0
      valueName = 'NO-side profit'
      break
    }
    case 'volume': {
      const row = await pg.oneOrNone<{ volume: number }>(
        `SELECT COALESCE(SUM(ABS(amount)), 0) as volume FROM contract_bets WHERE user_id = $1`,
        [userId]
      )
      userValue = row?.volume ?? 0
      valueName = 'volume'
      break
    }
    case 'donations': {
      const row = await pg.oneOrNone<{ donations: number }>(
        `SELECT COALESCE(SUM(num_tickets), 0) as donations FROM charity_giveaway_tickets WHERE user_id = $1`,
        [userId]
      )
      userValue = row?.donations ?? 0
      valueName = 'donations'
      break
    }
    case 'referrals': {
      const row = await pg.oneOrNone<{ referrals: number }>(
        `SELECT COUNT(*) as referrals FROM users WHERE (data->>'referredByUserId') = $1`,
        [userId]
      )
      userValue = row?.referrals ?? 0
      valueName = 'referrals'
      break
    }
    case 'loan': {
      const row = await pg.oneOrNone<{ totalLoans: number }>(
        `SELECT COALESCE(SUM(ucm.loan + ucm.margin_loan), 0) as "totalLoans"
         FROM user_contract_metrics ucm
         JOIN contracts c ON c.id = ucm.contract_id
         WHERE ucm.user_id = $1 AND c.resolution_time IS NULL`,
        [userId]
      )
      userValue = row?.totalLoans ?? 0
      valueName = 'loan balance'
      break
    }
    case 'seasonsPlatinum': {
      const row = await pg.oneOrNone<{ count: number }>(
        `SELECT COUNT(*) as count FROM leagues WHERE user_id = $1 AND division >= 4`,
        [userId]
      )
      userValue = row?.count ?? 0
      valueName = 'seasons at Platinum+'
      break
    }
  }

  if (userValue < threshold) {
    throw new APIError(
      403,
      `Requirement not met: ${description}. Your ${valueName}: ${Math.floor(
        userValue
      )}/${threshold}`
    )
  }
}

export const shopPurchase: APIHandler<'shop-purchase'> = async (
  { itemId, expectedPrice, expectedLostCredit },
  auth
) => {
  const item = getShopItem(itemId)
  if (!item) {
    throw new APIError(404, 'Item not found')
  }

  // Earned items (e.g., charity champion trophy) can only be granted by backend logic,
  // not purchased directly. Hidden free items are also not purchasable.
  if (item.type === 'earned') {
    throw new APIError(403, 'This item cannot be purchased')
  }
  // Merch goes through shop-purchase-merch, which takes the address and
  // places the print order. Here it would charge for an order that never
  // ships, and block the real one-per-customer purchase.
  if (isMerchItem(item)) {
    throw new APIError(400, 'Buy merch from the merch checkout.')
  }
  if (item.hidden && item.price === 0) {
    throw new APIError(403, 'This item is not available for purchase')
  }

  if (!auth) {
    throw new APIError(401, 'Must be logged in')
  }

  // Get the entitlement ID (may differ from item ID for shared entitlements)
  const entitlementId = getEntitlementId(item)
  const isSupporterTierPurchase = SUPPORTER_ENTITLEMENT_IDS.includes(
    entitlementId as (typeof SUPPORTER_ENTITLEMENT_IDS)[number]
  )

  const pg = createSupabaseDirectClient()

  // Check achievement requirement BEFORE entering the transaction.
  // These are large read-only aggregate queries that don't need transactional consistency
  // and should not hold a write lock open while they scan big tables.
  if (item.requirement) {
    await checkItemRequirement(pg, auth.uid, item.requirement)
  }

  const purchase = async (tx: SupabaseTransaction, now: number) => {
    const user = await getUser(auth.uid, tx)
    if (!user) throw new APIError(401, 'Your account was not found')

    if (user.isBannedFromPosting) {
      throw new APIError(403, 'Your account is banned')
    }

    // Check one-time purchase limit via user_entitlements table
    if (item.limit === 'one-time') {
      const existingEntitlement = await tx.oneOrNone(
        `SELECT 1 FROM user_entitlements WHERE user_id = $1 AND entitlement_id = $2`,
        [auth.uid, entitlementId]
      )
      if (existingEntitlement) {
        throw new APIError(403, 'You already own this item')
      }
    }

    // Check seasonal availability
    if (item.seasonalAvailability && !isSeasonalItemAvailable(item)) {
      const availabilityText =
        getSeasonalAvailabilityText(item) ?? 'during its season'
      throw new APIError(403, `This item is only available ${availabilityText}`)
    }

    const supporterEntitlements = await getActiveSupporterEntitlements(
      tx,
      auth.uid,
      now
    )

    // Check streak freeze purchase cap based on supporter tier
    if (itemId === 'streak-forgiveness') {
      const maxFreezes = getMaxStreakFreezes(
        supporterEntitlements,
        user.bonusEligibility,
        now
      )

      // Get current streak freeze count
      const currentFreezes = user.streakForgiveness ?? 0

      if (currentFreezes >= maxFreezes) {
        throw new APIError(
          403,
          `MAX OWNED - You have ${currentFreezes}/${maxFreezes} streak freezes (your tier's maximum)`
        )
      }
    }

    // For supporter tier purchases, check for existing supporter entitlement to calculate upgrade credit
    let existingSupporter: UserEntitlement | null = null
    let upgradeCredit = 0

    if (isSupporterTierPurchase) {
      existingSupporter = getActivePaidSupporterEntitlement(
        supporterEntitlements,
        now
      )

      // Buying the tier you already have on auto-renew would charge for a
      // month the renewal covers anyway. Only a stale page offers it (e.g. a
      // second confirm while the first purchase was still in flight).
      if (
        existingSupporter?.entitlementId === entitlementId &&
        existingSupporter.autoRenew
      ) {
        throw new APIError(
          409,
          `You're already a ${item.name} member, and it renews automatically.`
        )
      }

      upgradeCredit = membershipChangeCredit(
        existingSupporter,
        entitlementId,
        now
      )
    }

    // Discount: the supporter benefit (0 for non-supporters), or a Black
    // Friday / Cyber Monday sale's if bigger; they don't stack. Memberships
    // get neither: tier changes credit unused time at the full tier price.
    // The grace keeps a buy button opened just before a sale ended (or a fast
    // device clock just before it started) at the price it showed.
    const supporterDiscount = isSupporterTierPurchase
      ? 0
      : getBenefit(supporterEntitlements, 'shopDiscount', 0, now)
    const { fraction: shopDiscount, sale } = getShopDiscount(
      supporterDiscount,
      isSupporterTierPurchase
        ? undefined
        : getActiveHolidaySale(now, HOLIDAY_SALE_CHARGE_GRACE_MS)
    )
    const basePrice = applyShopDiscount(item.price, shopDiscount)

    // A lower membership price can still forfeit more unused credit.
    const quote = isSupporterTierPurchase
      ? membershipQuote(basePrice, upgradeCredit)
      : null
    const price = quote?.price ?? basePrice
    if (quote) checkMembershipQuote(quote, expectedPrice, expectedLostCredit)
    else checkPriceCeiling(price, expectedPrice)

    // Check balance (runTxnOutsideBetQueue will also check, but let's give a better error)
    if (user.balance < price) {
      throw new APIError(403, 'Insufficient balance')
    }

    // Create transaction using the standard pattern (skip if price is 0, e.g., downgrade fully covered by credit)
    const balanceUpdates: UserUpdate[] = []
    let txnId: string | null = null
    if (price > 0) {
      const discountPercent = Math.round(shopDiscount * 100)
      const descriptionParts = [`Purchased ${item.name}`]
      if (discountPercent > 0) {
        descriptionParts.push(
          `(${discountPercent}% ${sale ? sale.name : 'supporter'} discount)`
        )
      }
      if (upgradeCredit > 0) {
        descriptionParts.push(`(M$${upgradeCredit} credit from previous tier)`)
      }

      // Use different transaction types for memberships vs cosmetics
      const txnData: TxnData = isSupporterTierPurchase
        ? {
            category: 'MEMBERSHIP_PAYMENT',
            fromType: 'USER',
            fromId: auth.uid,
            toType: 'BANK',
            toId: 'BANK',
            amount: price,
            token: 'M$',
            description: descriptionParts.join(' '),
            data: { itemId, upgradeCredit },
          }
        : {
            category: 'SHOP_PURCHASE',
            fromType: 'USER',
            fromId: auth.uid,
            toType: 'BANK',
            toId: 'BANK',
            amount: price,
            token: 'M$',
            description: descriptionParts.join(' '),
            data: {
              itemId,
              // The discount actually applied, under the key it was named for.
              supporterDiscount: sale ? 0 : shopDiscount,
              ...(sale
                ? {
                    holidaySaleId: sale.id,
                    holidaySaleDiscount: shopDiscount,
                  }
                : {}),
            },
          }

      const txn = await runTxnOutsideBetQueue(tx, txnData, false, (updates) =>
        balanceUpdates.push(...updates)
      )
      txnId = txn.id
    }

    // Create shop_order record
    const order = await tx.one<{ id: string }>(
      `INSERT INTO shop_orders (user_id, item_id, price_mana, txn_id, status)
       VALUES ($1, $2, $3, $4, 'COMPLETED') RETURNING id`,
      [auth.uid, itemId, price, txnId]
    )

    // Create/update entitlement (for non-instant items)
    if (item.type !== 'instant') {
      // For exclusive slots, disable other items in the same slot first
      if (EXCLUSIVE_SLOTS.includes(item.slot)) {
        const slotEntitlementIds = getEntitlementIdsForSlot(item.slot)
        // Disable all other entitlements in this slot (except the one we're about to enable)
        await tx.none(
          `UPDATE user_entitlements
           SET enabled = false
           WHERE user_id = $1
           AND entitlement_id = ANY($2)
           AND entitlement_id != $3`,
          [auth.uid, slotEntitlementIds, entitlementId]
        )
      }

      // For items with explicit conflicts, disable conflicting items
      if (item.conflicts?.length) {
        await tx.none(
          `UPDATE user_entitlements
           SET enabled = false
           WHERE user_id = $1
           AND entitlement_id = ANY($2)`,
          [auth.uid, item.conflicts]
        )
      }

      if (isSupporterTierPurchase) {
        if (!item.duration) throw new Error('Missing membership duration')
        let periodStart: Date | string = new Date(now)
        let periodEnd: Date | string
        if (
          existingSupporter?.entitlementId === entitlementId &&
          existingSupporter.expiresTime !== undefined &&
          existingSupporter.expiresTime > now
        ) {
          // Keep the membership's original granted_time and exact expiry.
          const period = await tx.one<{ start: string; end: string }>(
            `UPDATE user_entitlements SET auto_renew = true, enabled = true,
               expires_time = expires_time + $3 * interval '1 millisecond'
             WHERE user_id = $1 AND entitlement_id = $2
             RETURNING expires_time - $3 * interval '1 millisecond' AS start, expires_time AS "end"`,
            [auth.uid, entitlementId, item.duration]
          )
          periodStart = period.start
          periodEnd = period.end
        } else {
          await tx.none(
            `DELETE FROM user_entitlements
             WHERE user_id = $1 AND entitlement_id = ANY($2)
               AND metadata->>'membershipGrantId' IS NULL`,
            [auth.uid, [...SUPPORTER_ENTITLEMENT_IDS]]
          )
          periodEnd = new Date(now + item.duration)
          await tx.none(
            `INSERT INTO user_entitlements (user_id, entitlement_id, expires_time, enabled, auto_renew)
             VALUES ($1, $2, $3, true, true)`,
            [auth.uid, entitlementId, periodEnd]
          )
        }

        // Record the purchased period before adding any banked time.
        await recordMembershipPayment(tx, {
          userId: auth.uid,
          entitlementId,
          amount: price,
          externalId: txnId ?? `shop-order:${order.id}`,
          kind: !existingSupporter
            ? 'start'
            : existingSupporter.entitlementId === entitlementId
            ? 'renewal'
            : 'change',
          periodStart,
          periodEnd,
        })
      } else {
        let expiresTime: Date | null = null
        if (item.duration) {
          // Check for existing entitlement to stack time
          const existing = await tx.oneOrNone<{
            expires_time: string | null
          }>(
            `SELECT expires_time FROM user_entitlements
             WHERE user_id = $1 AND entitlement_id = $2`,
            [auth.uid, entitlementId]
          )

          const previousExpiry = existing?.expires_time
            ? Date.parse(existing.expires_time)
            : now
          const baseTime = previousExpiry > now ? previousExpiry : now
          expiresTime = new Date(baseTime + item.duration)
        }

        await tx.one(
          `INSERT INTO user_entitlements (user_id, entitlement_id, expires_time, enabled)
             VALUES ($1, $2, $3, true)
             ON CONFLICT (user_id, entitlement_id) DO UPDATE SET
               expires_time = EXCLUDED.expires_time,
               enabled = true
             RETURNING *`,
          [auth.uid, entitlementId, expiresTime]
        )
      }
    }

    // Price only paid time, then restart upgrades and apply extensions against the new plan.
    const grants = isSupporterTierPurchase
      ? await advanceGrants(tx, auth.uid, now)
      : null
    const entitlements =
      grants?.entitlements ?? (await getUserEntitlements(tx, auth.uid))
    const entitlement =
      item.type === 'instant'
        ? undefined
        : entitlements.find((e) => e.entitlementId === entitlementId)

    // Item-specific effects
    if (itemId === 'streak-forgiveness') {
      await tx.none(
        `UPDATE users
         SET data = jsonb_set(
           COALESCE(data, '{}'),
           '{streakForgiveness}',
           to_jsonb(COALESCE((data->>'streakForgiveness')::int, 0) + 1)
         )
         WHERE id = $1`,
        [auth.uid]
      )
    }

    return {
      balanceUpdates,
      notices: grants?.notices ?? [],
      success: true as const,
      entitlement,
      entitlements,
      upgradeCredit,
    }
  }
  const {
    balanceUpdates: _balanceUpdates,
    notices: _notices,
    ...response
  } = await runShopCheckout(auth.uid, isSupporterTierPurchase, purchase, {
    broadcast: (result) => broadcastShopUserState(auth.uid, result),
    notify: async (result) => {
      for (const notice of result.notices) await publishExpiryNotice(notice)
    },
  })
  return response
}
