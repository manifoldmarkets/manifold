import {
  GrantSupporterRow,
  MembershipGrant,
  planMembershipBenefit,
  orderedBankedGrants,
  paidMembershipTier,
  planGrantStart,
} from 'common/membership-grants'
import { getSupporterRows } from './supabase/entitlements'
import { heldGrants } from './supabase/membership-grants'
import { SupabaseTransaction } from './supabase/init'
import {
  TransitionExpiryNotice,
  writeUpgradeNotice,
  writeTransitionExpiryNotice,
} from './membership-expiry-notice'
import { canStartMembershipGrant } from './membership-grant-config'

export async function writeSupporterRow(
  tx: SupabaseTransaction,
  userId: string,
  previous: GrantSupporterRow | null,
  next: GrantSupporterRow | null
) {
  if (!next) {
    if (previous)
      await tx.none(
        'delete from user_entitlements where user_id = $1 and entitlement_id = $2',
        [userId, previous.entitlementId]
      )
    return
  }
  const values = [
    userId,
    next.entitlementId,
    new Date(next.grantedTime),
    next.expiresTimeText ?? new Date(next.expiresTime!),
    next.autoRenew,
    next.metadata ?? null,
    next.enabled,
  ]
  if (previous) {
    // Keep the original database timestamp (including its sub-ms precision).
    await tx.one(
      `update user_entitlements set entitlement_id = $2, enabled = $7,
      expires_time = $4, auto_renew = $5, metadata = $6 where user_id = $1 and entitlement_id = $8 returning entitlement_id`,
      [...values, previous.entitlementId]
    )
  } else {
    await tx.one(
      `insert into user_entitlements (user_id, entitlement_id, granted_time, expires_time, auto_renew, metadata, enabled)
      values ($1,$2,$3,$4,$5,$6,$7) returning entitlement_id`,
      values
    )
  }
}

// The caller locks the supporter row and held grants, and checks the switch.
// Keep timestamp arithmetic in Postgres so the original microseconds survive.
// Only a banked receipt can feed the update. A missing row aborts the transaction.
export async function extendPaidMembership(
  tx: SupabaseTransaction,
  userId: string,
  row: GrantSupporterRow | null,
  grants: MembershipGrant[],
  now: number
) {
  const tier = paidMembershipTier(row, now)
  if (!tier || row?.expiresTime === undefined) return null
  let expiresTime = row.expiresTime
  let expiresTimeText: string | undefined
  for (const grant of orderedBankedGrants(grants)) {
    const benefit = planMembershipBenefit(
      grant.tier,
      grant.durationMs,
      { ...row, expiresTime },
      now
    )
    if (benefit.kind !== 'extension') continue
    const ms = benefit.appliedMs
    expiresTime = benefit.expiresTime
    const updated = await tx.one<{ expires_time: string }>(
      `with applied as (
        update membership_grants g set status = 'applied', applied_time = now(),
          applied_tier = $4, applied_ms = $5, applied_from = e.expires_time,
          applied_to = e.expires_time + $5 * interval '1 millisecond'
        from user_entitlements e
        where g.id = $1 and g.status = 'banked' and g.user_id = $2
          and e.user_id = g.user_id and e.entitlement_id = $3
          and e.metadata->>'membershipGrantId' is null
        returning g.applied_to
      )
      update user_entitlements e set expires_time = applied.applied_to
      from applied where e.user_id = $2 and e.entitlement_id = $3
      returning e.expires_time`,
      [grant.id, userId, row.entitlementId, tier, ms]
    )
    expiresTimeText = updated.expires_time
  }
  return expiresTimeText ? { ...row, expiresTime, expiresTimeText } : null
}

export async function startMembershipGrant(
  tx: SupabaseTransaction,
  userId: string,
  previous: GrantSupporterRow | null,
  start: NonNullable<ReturnType<typeof planGrantStart>>,
  now: number,
  deferredNotices?: TransitionExpiryNotice[],
  quietStart = false
) {
  const { grant, newRow, benefit } = start
  const endsTime = newRow.expiresTime!
  await writeSupporterRow(
    tx,
    userId,
    benefit.kind === 'upgrade' ? null : previous,
    newRow
  )
  const { upgraded } = await tx.one<{ upgraded: boolean }>(
    `update membership_grants set status = 'active', started_time = $2, ends_time = $3,
       upgraded_time = coalesce(upgraded_time, case when $4::text is not null then $2::timestamptz end),
       upgraded_from = coalesce(upgraded_from, $4)
     where id = $1 and status = 'banked' returning upgraded_time is not null as upgraded`,
    [
      grant.id,
      new Date(now),
      new Date(endsTime),
      benefit.kind === 'upgrade' ? benefit.paidTier : null,
    ]
  )
  const notice = upgraded
    ? quietStart
      ? null
      : await writeUpgradeNotice(tx, userId, grant.id, now)
    : await writeTransitionExpiryNotice(
        tx,
        userId,
        newRow,
        grant.id,
        now,
        deferredNotices
      )
  return { id: grant.id, tier: grant.tier, endsTime, notice }
}

export async function getOrStartMembershipGrant(
  tx: SupabaseTransaction,
  userId: string,
  now: number,
  deferredNotices?: TransitionExpiryNotice[]
) {
  const grants = await heldGrants(tx, userId)
  if (!grants.length) return null
  const active = grants.find((grant) => grant.status === 'active')
  if (active)
    return {
      started: false as const,
      tier: active.tier,
      endsTime: active.endsTime!,
      notice: null,
    }
  if (!(await canStartMembershipGrant(tx))) return null
  const { paid: row, free } = await getSupporterRows(tx, userId, true)
  if (free) return null
  const start = planGrantStart(row, grants, now)
  if (!start) return null
  return {
    started: true as const,
    ...(await startMembershipGrant(
      tx,
      userId,
      row,
      start,
      now,
      deferredNotices
    )),
  }
}
