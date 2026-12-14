import { SupabaseTransaction } from 'shared/supabase/init'
import {
  GrantSupporterRow,
  formatMembershipDay,
  formatMembershipDays,
  membershipExtensionMessage,
  membershipUpgradeMessage,
  paidMembershipTier,
} from 'common/membership-grants'
import { SUPPORTER_TIERS, SupporterTier } from 'common/supporter-config'
import { readMembershipGrantView } from './supabase/membership-grants'
import { DAY_MS } from 'common/util/time'
import { getPrivateUser, log } from 'shared/utils'
import {
  freeDaysExpiryMessage,
  MembershipSubscriptionData,
  Notification,
} from 'common/notification'
import {
  broadcastNotification,
  insertNotificationRow,
} from 'shared/supabase/notifications'
import { getNotificationDestinationsForUser } from 'common/user-notification-preferences'
import { createPushNotifications } from 'shared/create-push-notifications'
import {
  MANIFOLD_AVATAR_URL,
  MANIFOLD_USER_NAME,
  MANIFOLD_USER_USERNAME,
} from 'common/user'

export type ExpiringEntitlement = {
  user_id: string
  entitlement_id: string
  expires_time: string
  auto_renew: boolean
  grant_id: string | null
}

export async function writeExpiryNotice(
  tx: SupabaseTransaction,
  entitlement: ExpiringEntitlement,
  now = Date.now()
) {
  const {
    user_id: userId,
    entitlement_id,
    expires_time,
    auto_renew,
    grant_id,
  } = entitlement
  const tier = Object.values(SUPPORTER_TIERS).find(
    (t) => t.id === entitlement_id
  )
  if (!tier) throw new Error(`Unknown entitlement ID: ${entitlement_id}`)
  const amount = tier.price
  const current = await tx.oneOrNone<{ balance: number; expiry_key: string }>(
    `select u.balance, extract(epoch from e.expires_time)::text as expiry_key
     from user_entitlements e join users u on u.id = e.user_id
     where e.user_id = $1 and e.entitlement_id = $2 and e.expires_time = $3
       and e.auto_renew = $4 and (e.metadata->>'membershipGrantId') is not distinct from $5
       and ($5::text is null or exists (
         select 1 from membership_grants g where g.user_id = e.user_id and g.status = 'active'
           -- The upgrade notice covers this grant even after paid access lapses.
           and g.upgraded_time is null
           and g.id::text = $5 and g.ends_time = e.expires_time and g.ends_time > $6
       ))
     for share of e`,
    [userId, entitlement_id, expires_time, auto_renew, grant_id, new Date(now)]
  )
  if (!current || (!grant_id && auto_renew && current.balance >= amount))
    return null

  const view = grant_id ? await readMembershipGrantView(tx, userId, now) : null
  if (grant_id && view?.active?.id !== grant_id) return null
  // Free days of the same tier start as these end: nothing changes for the
  // member, so no notice. Queued trophy prizes chain many short grants
  // (Tod, 29 Nov). A change of tier is still announced.
  if (
    grant_id &&
    view?.next?.kind === 'free' &&
    view.next.tier === view.active?.tier
  )
    return null
  const reason = grant_id
    ? 'free_days'
    : auto_renew
    ? 'insufficient_balance'
    : 'cancelled'
  const id = grant_id
    ? `sub-expiry-grant-${grant_id}-${current.expiry_key}-${reason}`
    : `sub-expiry-paid-${userId}-${entitlement_id}-${current.expiry_key}-${reason}`
  const tierName = view?.active
    ? SUPPORTER_TIERS[view.active.tier].name
    : tier.displayName
  const days = daysUntilExpiry(expires_time, now)
  const notificationData = {
    tierName,
    amount,
    type: 'expiring_soon',
    expiryReason: reason,
    grantEndsTime: view?.active?.endsTime,
    nextMembership: view?.next,
    daysUntilExpiry: days,
  } satisfies MembershipSubscriptionData

  return writeMembershipNotice(
    tx,
    userId,
    now,
    [id],
    notificationData,
    days.toString(),
    view?.active ? '/membership' : '/shop'
  )
}

// One old failure must not pull a newer batch into recovery.
export const noticeRecoveryCutoffSql = "now() - interval '10 minutes'"

export async function writeUpgradeNotice(
  tx: SupabaseTransaction,
  userId: string,
  grantId: string,
  now: number
) {
  const pending = await tx.oneOrNone<{
    tier: SupporterTier
    notice_key: string
    upgraded_time: string
  }>(
    `select tier, notice_key, upgraded_time from pending_membership_upgrades
     where user_id = $1 and id = $2`,
    [userId, grantId]
  )
  if (!pending) return null
  const { active, next } = await readMembershipGrantView(tx, userId, now)
  const tierName = SUPPORTER_TIERS[pending.tier].name
  const running = active?.id === grantId && active.endsTime > now
  // Record the interval in the same transaction as the inbox receipt, even
  // on opt-out. Checkout can restart this grant at a different end time.
  await tx.none(
    `update membership_grants set announced_upgrade_end = ends_time
     where user_id = $1 and id = $2`,
    [userId, grantId]
  )
  return writeMembershipNotice(
    tx,
    userId,
    now,
    [pending.notice_key],
    {
      type: 'upgraded',
      tierName,
      amount: 0,
      grantEndsTime: running ? active.endsTime : undefined,
      nextMembership: running ? next : undefined,
    },
    running
      ? membershipUpgradeMessage(active, active.endsTime, next)
      : `Your free ${tierName} upgrade started ${formatMembershipDay(
          Date.parse(pending.upgraded_time)
        )}.`,
    '/membership'
  )
}

// Reserve one receipt per addition in the inbox transaction. When advancing
// the bank, only announce additions made by the current transaction.
export async function writeExtensionNotice(
  tx: SupabaseTransaction,
  userId: string,
  row: GrantSupporterRow,
  now: number,
  scope: 'batch' | 'sweep' | 'new' = 'batch'
) {
  const tier = paidMembershipTier(row, now)
  if (!tier || row.expiresTime === undefined) return null
  const parts = await tx.manyOrNone<{
    key: string
    tier: SupporterTier
    durationMs: number
    appliedMs: number
  }>(
    `select g.notice_key as key, g.tier, g.duration_ms as "durationMs",
       g.applied_ms as "appliedMs"
     from pending_membership_extensions g
     where g.user_id = $1 and g.applied_tier = $2
       and g.applied_time >= $3 and g.applied_to <= $4
       ${
         scope === 'sweep'
           ? `and g.applied_time < ${noticeRecoveryCutoffSql}`
           : scope === 'new'
           ? 'and g.applied_time = now()'
           : ''
       }
     order by g.applied_to`,
    [
      userId,
      tier,
      new Date(row.grantedTime),
      row.expiresTimeText ?? new Date(row.expiresTime),
    ]
  )
  if (!parts.length) return null
  return writeMembershipNotice(
    tx,
    userId,
    now,
    parts.map((p) => p.key),
    { type: 'extended', tierName: SUPPORTER_TIERS[tier].name, amount: 0 },
    membershipExtensionMessage(
      parts,
      tier,
      row.expiresTime,
      row.autoRenew,
      now
    ),
    '/membership'
  )
}

// Run after announcing the current row in the same transaction. A tier
// replacement or lapse can leave older additions without a current end date.
export async function writePastExtensionNotices(
  tx: SupabaseTransaction,
  userId: string,
  now: number,
  sweep: boolean
) {
  const past = await tx.manyOrNone<{
    tier: SupporterTier
    keys: string[]
    total: number
  }>(
    `select applied_tier as tier, array_agg(notice_key order by applied_to, notice_key) as keys,
       sum(applied_ms)::bigint as total
     from pending_membership_extensions where user_id = $1
       ${sweep ? `and applied_time < ${noticeRecoveryCutoffSql}` : ''}
     group by applied_tier`,
    [userId]
  )
  const notices: ExpiryNoticeDelivery[] = []
  for (const { tier, keys, total } of past) {
    const tierName = SUPPORTER_TIERS[tier].name
    notices.push(
      await writeMembershipNotice(
        tx,
        userId,
        now,
        keys,
        { type: 'extended', tierName, amount: 0 },
        `${formatMembershipDays(
          total,
          'free'
        )} added to your ${tierName} membership.`,
        '/membership'
      )
    )
  }
  return notices
}

async function writeMembershipNotice(
  tx: SupabaseTransaction,
  userId: string,
  now: number,
  keys: string[],
  notificationData: MembershipSubscriptionData,
  sourceText: string,
  sourceSlug: string
) {
  const privateUser = await getPrivateUser(userId, tx)
  const { sendToBrowser, sendToMobile } = privateUser
    ? getNotificationDestinationsForUser(privateUser, 'membership_subscription')
    : { sendToBrowser: false, sendToMobile: false }
  // Remember opted-out grants even if preferences change later.
  const update = notificationData.type !== 'expiring_soon'
  if (!sendToBrowser && !sendToMobile && !update) return null
  const [id] = keys
  const receipts = await tx.manyOrNone(
    `insert into membership_notice_deliveries (notice_key, user_id)
     select unnest($1::text[]), $2 on conflict do nothing returning notice_key`,
    [keys, userId]
  )
  if (!privateUser || !receipts.length || (!sendToBrowser && !sendToMobile))
    return null
  const notification = {
    id,
    userId,
    reason: 'membership_subscription',
    createdTime: now,
    isSeen: false,
    sourceId: id,
    sourceType: 'membership_subscription',
    sourceUpdateType: update ? 'updated' : 'expired',
    sourceUserName: MANIFOLD_USER_NAME,
    sourceUserUsername: MANIFOLD_USER_USERNAME,
    sourceUserAvatarUrl: MANIFOLD_AVATAR_URL,
    sourceText,
    sourceSlug,
    data: notificationData,
  } satisfies Notification

  const inserted =
    sendToBrowser && (await insertNotificationRow(notification, tx))
  return { notification, inserted, privateUser, sendToMobile }
}

export type ExpiryNoticeDelivery = Awaited<ReturnType<typeof writeExpiryNotice>>

export async function publishExpiryNotice(delivery: ExpiryNoticeDelivery) {
  if (!delivery) return false
  const { notification, inserted, privateUser, sendToMobile } = delivery
  if (inserted) broadcastNotification(notification)
  if (sendToMobile) {
    const {
      tierName,
      amount,
      daysUntilExpiry: days,
      expiryReason,
      grantEndsTime,
      nextMembership,
    } = notification.data
    const upgraded = notification.data.type === 'upgraded'
    const extended = notification.data.type === 'extended'
    const title = upgraded
      ? `Free ${tierName} Upgrade`
      : extended
      ? `${tierName} Membership Extended`
      : `${tierName} Membership Expiring Soon`
    const body =
      upgraded || extended
        ? notification.sourceText
        : grantEndsTime !== undefined
        ? freeDaysExpiryMessage(tierName, grantEndsTime, amount, nextMembership)
        : expiryReason === 'cancelled'
        ? `Your ${tierName} membership expires in ${days} day${
            days === 1 ? '' : 's'
          }. Re-subscribe to keep your benefits!`
        : `Your ${tierName} membership expires in ${days} day${
            days === 1 ? '' : 's'
          } and you don't have enough mana to renew (need M$${amount}).`

    try {
      await createPushNotifications([[privateUser, notification, title, body]])
    } catch (error) {
      log(
        `Failed to push membership notice for user ${notification.userId}: ${error}`
      )
    }
  }
  return true
}

// Whole days until an entitlement expires, rounded up.
//
// `expires_time` is a timestamptz and arrives as an ISO string, not a Date:
// shared/supabase/init.ts registers identity type parsers for timestamp and
// timestamptz (#3803). Calling .getTime() on it threw
// "expires_time.getTime is not a function" on every run from 2026-10-04,
// the first day a supporter membership fell inside the 2-3 day window since
// that change, so no expiry warning was ever sent.
export const daysUntilExpiry = (
  expiresTime: string | Date,
  nowMs = Date.now()
) => Math.ceil((new Date(expiresTime).getTime() - nowMs) / DAY_MS)

export type TransitionExpiryNotice = {
  row: GrantSupporterRow
  grantId: string | null
}

export async function writeTransitionExpiryNotice(
  tx: SupabaseTransaction,
  userId: string,
  row: GrantSupporterRow,
  grantId: string | null,
  now: number,
  deferredNotices?: TransitionExpiryNotice[]
) {
  if (deferredNotices) {
    deferredNotices.push({ row, grantId })
    return null
  }
  const { expiresTime } = row
  if (
    expiresTime === undefined ||
    expiresTime <= now ||
    expiresTime > now + 3 * DAY_MS
  )
    return null
  return writeExpiryNotice(
    tx,
    {
      user_id: userId,
      entitlement_id: row.entitlementId,
      expires_time: row.expiresTimeText ?? new Date(expiresTime).toISOString(),
      auto_renew: row.autoRenew,
      grant_id: grantId,
    },
    now
  )
}
