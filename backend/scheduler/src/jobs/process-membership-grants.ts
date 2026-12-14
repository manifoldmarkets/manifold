import {
  SUPPORTER_ENTITLEMENT_IDS,
  SUPPORTER_TIERS,
  TIER_ORDER,
} from 'common/supporter-config'
import { noticeRecoveryCutoffSql } from 'shared/membership-expiry-notice'
import { membershipGrantToken } from 'shared/membership-grant-config'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  processUserMembershipGrants,
  writeCurrentExpiryNotice,
} from 'shared/membership-grants'
import { relayMembershipBroadcast } from 'shared/relay-membership-broadcast'
import { log } from 'shared/utils'

export async function processMembershipGrants() {
  const pg = createSupabaseDirectClient()
  const users = await pg.manyOrNone<{ user_id: string }>(
    `
    select user_id from membership_grants where status = 'active' and ends_time <= now()
    union
    select b.user_id from membership_grants b
    left join user_entitlements e on e.user_id = b.user_id
      and e.entitlement_id = any($2::text[]) and e.metadata->>'membershipGrantId' is null
      and (e.auto_renew or (e.enabled and (e.expires_time is null or e.expires_time > now())))
    cross join lateral (select array_position($2::text[], 'supporter-' || b.tier) as grant_rank,
      array_position($2::text[], e.entitlement_id) as paid_rank) ranks
    where b.status = 'banked'
      and not exists (select 1 from system_trading_status where token = $1 and not status)
      and (
        -- A free start or higher-tier upgrade needs an open slot.
        ((paid_rank is null or grant_rank > paid_rank)
          and not exists (select 1 from membership_grants a
            where a.user_id = b.user_id and a.status = 'active'))
        -- Extensions need an expiry and at least one converted millisecond.
        or (grant_rank <= paid_rank and e.expires_time is not null
          and b.duration_ms::numeric * ($3::numeric[])[grant_rank] >= ($3::numeric[])[paid_rank])
      )
  `,
    [
      membershipGrantToken,
      SUPPORTER_ENTITLEMENT_IDS,
      TIER_ORDER.map((tier) => SUPPORTER_TIERS[tier].price),
    ]
  )
  let started = 0
  let extended = 0
  let ended = 0
  let failed = 0
  for (const { user_id } of users) {
    try {
      const change = await processUserMembershipGrants(
        pg,
        user_id,
        'advance',
        relayMembershipBroadcast
      )
      if (change.started) started++
      if (change.extended) extended++
      if (change.ended) ended++
    } catch (err) {
      failed++
      log.error('Failed to process membership grants', {
        userId: user_id,
        error: String(err),
      })
    }
  }
  const pending = await pg.manyOrNone<{ user_id: string }>(
    `select user_id from pending_membership_extensions where applied_time < ${noticeRecoveryCutoffSql}
     union select user_id from pending_membership_upgrades where upgraded_time < ${noticeRecoveryCutoffSql}`
  )
  for (const { user_id } of pending) {
    try {
      await writeCurrentExpiryNotice(pg, user_id, true)
    } catch (error) {
      failed++
      log.error('Failed to send membership grant notice', {
        userId: user_id,
        error,
      })
    }
  }
  log(
    `Membership grants: checked ${users.length} users, started ${started}, ended ${ended}, extended ${extended}, failed ${failed}`
  )
}
