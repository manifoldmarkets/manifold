import { SUPPORTER_ENTITLEMENT_IDS } from 'common/supporter-config'
import { membershipGrantToken } from 'shared/membership-grant-config'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  processUserMembershipGrants,
  retryExtensionNotices,
} from 'shared/membership-grants'
import { relayMembershipBroadcast } from 'shared/relay-membership-broadcast'
import { log } from 'shared/utils'

export async function processMembershipGrants() {
  const pg = createSupabaseDirectClient()
  const users = await pg.manyOrNone<{ user_id: string }>(
    `
    select user_id from membership_grants where status = 'active' and ends_time <= now()
    union
    select b.user_id from membership_grants b where b.status = 'banked'
    and not exists (select 1 from system_trading_status where token = $1 and not status)
    and not exists (select 1 from membership_grants a where a.user_id = b.user_id and a.status = 'active')
    and not exists (
      select 1 from user_entitlements e where e.user_id = b.user_id and e.entitlement_id = any($2)
        and (e.metadata->>'membershipGrantId' is not null
          or ((e.enabled or e.auto_renew) and e.expires_time is null))
    )
  `,
    [membershipGrantToken, SUPPORTER_ENTITLEMENT_IDS]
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
    'select distinct user_id from pending_membership_extensions'
  )
  for (const { user_id } of pending) {
    try {
      await retryExtensionNotices(pg, user_id)
    } catch (error) {
      failed++
      log.error('Failed to send membership extension notice', {
        userId: user_id,
        error,
      })
    }
  }
  log(
    `Membership grants: checked ${users.length} users, started ${started}, ended ${ended}, extended ${extended}, failed ${failed}`
  )
}
