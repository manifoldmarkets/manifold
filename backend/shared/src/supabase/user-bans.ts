import { SupabaseDirectClient } from 'shared/supabase/init'

// Read the recipient's active ban in the payout transaction. Expired bans
// stop applying immediately, even before the hourly cleanup runs.
export async function isBannedFromBonuses(
  pg: SupabaseDirectClient,
  userId: string
) {
  const row = await pg.oneOrNone(
    `select 1 from user_bans
     where user_id = $1 and ban_type = 'bonus' and ended_at is null
       and (end_time is null or end_time > now())
     limit 1`,
    [userId]
  )
  return !!row
}
