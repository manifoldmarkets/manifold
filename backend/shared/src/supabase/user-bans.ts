import { SupabaseDirectClient } from 'shared/supabase/init'

// Active bans only: not ended by a mod, and not past a temp ban's end time.
export const ACTIVE_BAN_FILTER = `ended_at is null
  and (end_time is null or end_time > now())`

// Whether a mod has restricted this account from bonuses (ban_type 'bonus').
// Call it inside the payout's transaction, so a ban committed before the
// payout stops it.
export async function isBannedFromBonuses(
  pg: SupabaseDirectClient,
  userId: string
) {
  const row = await pg.oneOrNone(
    `select 1 from user_bans
     where user_id = $1 and ban_type = 'bonus' and ${ACTIVE_BAN_FILTER}
     limit 1`,
    [userId]
  )
  return !!row
}

// Which of these accounts a mod has banned from bonuses.
export async function getBonusBannedUserIds(
  pg: SupabaseDirectClient,
  userIds: string[]
) {
  if (!userIds.length) return []
  return pg.map(
    `select distinct user_id from user_bans
     where user_id = any($1) and ban_type = 'bonus' and ${ACTIVE_BAN_FILTER}`,
    [userIds],
    (r: { user_id: string }) => r.user_id
  )
}
