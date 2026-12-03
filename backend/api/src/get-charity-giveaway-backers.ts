import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIHandler } from 'api/helpers/endpoint'

// Everyone who converted mana into entries for one charity in one giveaway,
// with each person's entries added up, biggest giver first.
export const getCharityGiveawayBackers: APIHandler<
  'get-charity-giveaway-backers'
> = async (props) => {
  const { giveawayNum, charityId, limit } = props
  const pg = createSupabaseDirectClient()

  const rows = await pg.manyOrNone<{
    user_id: string
    username: string
    name: string
    avatar_url: string | null
    total_tickets: number
    total_mana_spent: number
    num_entries: number
    last_entry_ms: number
    total_backers: number
  }>(
    `SELECT t.user_id, u.username, u.name, u.data->>'avatarUrl' as avatar_url,
            t.total_tickets, t.total_mana_spent, t.num_entries, t.last_entry_ms,
            t.total_backers
     FROM (
       SELECT user_id,
              SUM(num_tickets) as total_tickets,
              SUM(mana_spent) as total_mana_spent,
              COUNT(*) as num_entries,
              ts_to_millis(MAX(created_time)) as last_entry_ms,
              COUNT(*) OVER () as total_backers
       FROM charity_giveaway_tickets
       WHERE giveaway_num = $1 AND charity_id = $2
       GROUP BY user_id
       ORDER BY total_mana_spent DESC, total_tickets DESC, user_id
       LIMIT $3
     ) t
     JOIN users u ON u.id = t.user_id
     ORDER BY t.total_mana_spent DESC, t.total_tickets DESC, t.user_id`,
    [giveawayNum, charityId, limit]
  )

  return {
    backers: rows.map((r) => ({
      userId: r.user_id,
      username: r.username,
      name: r.name,
      avatarUrl: r.avatar_url ?? '',
      totalTickets: Number(r.total_tickets),
      totalManaSpent: Number(r.total_mana_spent),
      numEntries: Number(r.num_entries),
      lastEntryTime: Number(r.last_entry_ms),
    })),
    totalBackers: rows.length > 0 ? Number(rows[0].total_backers) : 0,
  }
}
