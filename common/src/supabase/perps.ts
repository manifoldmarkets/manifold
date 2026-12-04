import { SupabaseClient, run } from 'common/supabase/utils'

export async function getPerpPositionCount(
  contractId: string,
  db: SupabaseClient
) {
  const { count } = await run(
    db
      .from('contract_perp_positions')
      .select('*', { head: true, count: 'exact' })
      .eq('contract_id', contractId)
  )
  return count
}

// Matches the get-perp-events WHERE clause for a public tape (funding,
// null-user summary rows and partial ADL trims are never displayed), so the
// tab title count equals the rows the Trades tab can actually show.
export async function getPerpTradeCount(
  contractId: string,
  db: SupabaseClient
) {
  const { count } = await run(
    db
      .from('contract_perp_events')
      .select('*', { head: true, count: 'exact' })
      .eq('contract_id', contractId)
      .neq('event_type', 'funding')
      .not('user_id', 'is', null)
      // A partial ADL trim is an 'adl' row without a payout; full ADL closes
      // carry one and are counted.
      .or('event_type.neq.adl,data->>payout.not.is.null')
  )
  return count
}
