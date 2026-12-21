import { welcomeHistory, WelcomeTotals } from 'common/welcome-activity'
import { createWelcomeActivityCache } from 'common/welcome-activity-cache'
import {
  createSupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { APIError, APIHandler } from './helpers/endpoint'

// Keep optional social proof off the signup write path. Bound each read
// independently and return aggregate counts only.
const read = <T>(fn: (tx: SupabaseTransaction) => Promise<T>) =>
  createSupabaseDirectClient().tx(async (tx) => {
    await tx.none("set local statement_timeout = '2500ms'")
    return fn(tx)
  })

const activity = createWelcomeActivityCache(
  async (day) => {
    const rows = await read((tx) =>
      tx.manyOrNone<Parameters<typeof welcomeHistory>[0][number]>(
        `select start_date::text, bet_count::int, contract_count::int from daily_stats
      where start_date < $1::date order by start_date`,
        [day]
      )
    )
    const snapshot = welcomeHistory(rows, day)
    if (!snapshot) throw new Error('Incomplete site history')
    return snapshot
  },
  (start, end) =>
    read((tx) =>
      tx.one<WelcomeTotals>(
        // Same trade definition as scheduler/update-stats. No list of trades
        // or identities passes through this endpoint.
        `select (select count(*)::int from contracts
       where created_time >= $1 and created_time < $2) as markets,
      (select count(*)::int from contract_bets
       where created_time >= $1 and created_time < $2 and is_redemption=false
       and not (coalesce(is_api,false) and amount=0)) as trades`,
        [start, end]
      )
    )
)

export const getWelcomeActivity: APIHandler<
  'get-welcome-activity'
> = async () => {
  const totals = await activity()
  if (!totals) throw new APIError(503, 'Site activity temporarily unavailable')
  return totals
}
