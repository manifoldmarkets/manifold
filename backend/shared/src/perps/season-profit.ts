// League-season PERP profit and loss. A season scores what each position made
// inside the season window, with the same replay as the portfolio's
// day/week/month numbers (common/perps/metric-periods.ts):
//
//   season P&L = current value + payouts - value at season start - new margin
//
// So a position carried into a season counts only for how its value moved
// after the boundary, and no mana is counted in two seasons.

import { PerpContract } from 'common/contract'
import { calculatePerpProfitSince } from 'common/perps/metric-periods'
import { PerpEvent, PerpPosition } from 'common/perps/position'
import { Row } from 'common/supabase/utils'
import { chunk, keyBy, uniq } from 'lodash'
import {
  READ_ONLY_REPEATABLE_MODE,
  createSupabaseDirectClient,
  SupabaseDirectClientTimeout,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { PerpEventRow, rowToPerpEvent, rowToPosition } from './queries'

export type PerpSeasonProfit = {
  userId: string
  contractId: string
  profit: number
}

export type PerpSeasonProfitFailure = {
  userId: string
  contractId: string
  reasons: string[]
}

const pairKey = (userId: string, contractId: string) =>
  `${userId}\u0000${contractId}`

// Event application and oracle publication are stamped at statement start.
// An older transaction can still commit either one. Check before opening the
// scoring snapshot, including transactions that have yet to write a row.
export const isPerpLeagueCutoffSettled = async (
  pg: SupabaseDirectClientTimeout,
  cutoff: number
) => {
  const { settled } = await pg.one<{ settled: boolean }>(
    `select statement_timestamp() > $1::timestamptz
        and not exists (
          select 1 from pg_stat_activity
           where datname = current_database() and pid <> pg_backend_pid()
             and coalesce(backend_type, 'client backend') = 'client backend'
             and (xact_start <= $1 or state is null or state = 'disabled')
        ) as settled`,
    [new Date(cutoff)]
  )
  return settled
}

// Trading P&L is limited to public, ranked mana perps.
const loadLeagueContracts = (tx: SupabaseTransaction) =>
  tx.map(
    `select data
       from contracts
      where mechanism = 'perp'
        and token = 'MANA'
        and visibility = 'public'
        and coalesce((data->'isRanked')::boolean, true) = true`,
    [],
    (row: { data: PerpContract }) => row.data
  )

const loadPositions = (
  tx: SupabaseTransaction,
  contractIds: string[],
  userIds: string[]
) =>
  tx.map(
    `select *
       from contract_perp_positions
      where contract_id = any($1)
        and user_id = any($2)`,
    [contractIds, userIds],
    (row: Row<'contract_perp_positions'>) => rowToPosition(row)
  )

// Hourly funding is most of a season's events: every open position gets one
// row an hour. Funding scales a position's size and cost basis by one common
// factor and never touches its entry price, so a run of funding rows with no
// other event of that user on that contract between them replays exactly as
// one row carrying their summed deltas. Collapse each run in SQL rather than
// ship ~720 rows per position per season to Node on every 15-minute run; the
// window carries no jsonb, which is fetched only for the rows returned.
//
// The sums are same-signed in exact arithmetic; if rounding ever leaves a
// net-zero run with opposite signs, that run falls back to its individual
// rows, so the replay's own funding checks see exactly what they always did.
const loadSeasonEvents = (
  tx: SupabaseTransaction,
  contractIds: string[],
  userIds: string[],
  seasonStart: number,
  seasonEnd: number
) =>
  tx.map(
    `with windowed as (
       select e.id, e.contract_id, e.user_id, e.event_type, e.applied_ts,
              e.ts, e.oracle_price, e.size_delta, e.cost_basis_delta,
              (e.applied_ts >= $4) as after_end,
              e.original_cost_basis_delta, e.direction, e.leverage,
              count(*) filter (where e.event_type <> 'funding') over (
                partition by e.user_id, e.contract_id
                order by e.id desc
              ) as later_actions
         from contract_perp_events e
        where e.contract_id = any($1)
          and e.user_id = any($2)
          and e.applied_ts >= $3
          and e.user_id is not null
     ),
     runs as (
       select user_id, contract_id, direction, later_actions, after_end,
              max(id) as id,
              sum(size_delta) as size_delta,
              sum(cost_basis_delta) as cost_basis_delta,
              sum(original_cost_basis_delta) as original_cost_basis_delta
         from windowed
        where event_type = 'funding'
        group by user_id, contract_id, direction, later_actions, after_end
     )
     select w.id, w.contract_id, w.user_id, w.event_type, w.applied_ts, w.ts,
            w.oracle_price, w.size_delta, w.cost_basis_delta,
            w.original_cost_basis_delta, w.direction, w.leverage,
            (select x.data from contract_perp_events x where x.id = w.id)
              as data
       from windowed w
      where w.event_type <> 'funding'
     union all
     select w.id, w.contract_id, w.user_id, w.event_type, w.applied_ts, w.ts,
            w.oracle_price, r.size_delta, r.cost_basis_delta,
            r.original_cost_basis_delta, w.direction, w.leverage, null
       from runs r
       join windowed w on w.id = r.id
      where sign(r.size_delta) = sign(r.cost_basis_delta)
     union all
     select w.id, w.contract_id, w.user_id, w.event_type, w.applied_ts, w.ts,
            w.oracle_price, w.size_delta, w.cost_basis_delta,
            w.original_cost_basis_delta, w.direction, w.leverage, null
       from runs r
       join windowed w
         on w.user_id = r.user_id
        and w.contract_id = r.contract_id
        and w.later_actions = r.later_actions
        and w.after_end = r.after_end
        and w.direction is not distinct from r.direction
      where w.event_type = 'funding'
        and sign(r.size_delta) <> sign(r.cost_basis_delta)`,
    [
      contractIds,
      userIds,
      new Date(seasonStart).toISOString(),
      new Date(seasonEnd).toISOString(),
    ],
    (row: PerpEventRow) => rowToPerpEvent(row)
  )

// Boundary valuation uses the newest feed-effective point Manifold had
// published by the season start — the same index-mark convention as the
// rolling periods. An already published tick may have a feed timestamp ahead
// of the cutoff. Publication determines availability and feed time orders it.
const loadBoundaryPrices = async (
  tx: SupabaseTransaction,
  feedIds: string[],
  seasonStart: number
) => {
  const cutoff = new Date(seasonStart).toISOString()
  const rows = await tx.manyOrNone<{
    feed_id: string
    price: number | string | null
  }>(
    `select feeds.feed_id, latest.price
       from unnest($1::text[]) as feeds(feed_id)
       left join lateral (
         select price
           from oracle_prices
          where feed_id = feeds.feed_id
            and published_at <= $2
          order by ts desc
          limit 1
       ) latest on true`,
    [feedIds, cutoff]
  )
  const pricesByFeed: Record<string, number> = Object.create(null)
  for (const row of rows) {
    const price = Number(row.price)
    if (row.price != null && Number.isFinite(price) && price > 0)
      pricesByFeed[row.feed_id] = price
  }
  return pricesByFeed
}

const calculateSnapshot = async (
  tx: SupabaseTransaction,
  userIds: string[],
  seasonStart: number,
  seasonEnd: number,
  openingMarks?: Record<string, number>
) => {
  const snapshot = await tx.one<{ ended: boolean }>(
    'select statement_timestamp() >= $1::timestamptz as ended',
    [new Date(seasonEnd).toISOString()]
  )
  const contractsById = keyBy(await loadLeagueContracts(tx), 'id')
  const contractIds = Object.keys(contractsById)
  if (!contractIds.length) return { profits: [], failures: [] }
  const feedIds = uniq(Object.values(contractsById).map((c) => c.oracleFeedId))
  // Always reread both boundaries for payout. Live runs reuse immutable
  // opening marks and still look up newly eligible feeds and missing prices.
  const startPrices: Record<string, number> =
    (!snapshot.ended && openingMarks) || Object.create(null)
  const missingFeeds = feedIds.filter((id) => startPrices[id] === undefined)
  if (missingFeeds.length)
    Object.assign(
      startPrices,
      await loadBoundaryPrices(tx, missingFeeds, seasonStart)
    )
  const endPrices = snapshot.ended
    ? await loadBoundaryPrices(tx, feedIds, seasonEnd)
    : undefined
  const profits: PerpSeasonProfit[] = []
  const failures: PerpSeasonProfitFailure[] = []

  // Bound the position and event rows retained by a single scoring pass.
  for (const members of chunk(userIds, 200)) {
    const [positions, events] = await Promise.all([
      loadPositions(tx, contractIds, members),
      loadSeasonEvents(tx, contractIds, members, seasonStart, seasonEnd),
    ])

    // A pair with neither an open position nor an event since the boundary
    // held nothing during the season.
    const targets: Record<string, { userId: string; contractId: string }> = {}
    const positionsByPair: Record<string, PerpPosition[]> = {}
    const eventsByPair: Record<string, PerpEvent[]> = {}
    for (const position of positions) {
      const key = pairKey(position.userId, position.contractId)
      targets[key] = {
        userId: position.userId,
        contractId: position.contractId,
      }
      if (!positionsByPair[key]) positionsByPair[key] = []
      positionsByPair[key].push(position)
    }
    for (const event of events) {
      if (event.userId === null) continue
      const key = pairKey(event.userId, event.contractId)
      targets[key] = { userId: event.userId, contractId: event.contractId }
      if (!eventsByPair[key]) eventsByPair[key] = []
      eventsByPair[key].push(event)
    }

    for (const [key, { userId, contractId }] of Object.entries(targets)) {
      const contract = contractsById[contractId]
      const reasons: string[] = []
      const result = calculatePerpProfitSince({
        currentPositions: positionsByPair[key] ?? [],
        events: eventsByPair[key] ?? [],
        currentPrice: contract.oraclePrice,
        since: {
          cutoff: seasonStart,
          price: startPrices[contract.oracleFeedId],
        },
        until: endPrices
          ? { cutoff: seasonEnd, price: endPrices[contract.oracleFeedId] }
          : undefined,
        failures: reasons,
      })
      if (result) profits.push({ userId, contractId, profit: result.profit })
      else failures.push({ userId, contractId, reasons })
    }
  }
  return { profits, failures }
}

// A month-old exact mark can require traversing a month of newer feed ticks.
// Keep at most one opening boundary per database client. Only cache after all
// transactions that could still publish by that boundary have finished.
const settledOpeningMarks = new WeakMap<
  SupabaseDirectClientTimeout,
  { cutoff: number; prices: Record<string, number> }
>()

/**
 * PERP profit and loss since `seasonStart` for each (user, league-eligible
 * PERP) pair the users held during the season, from one repeatable snapshot.
 * A pair whose history cannot be replayed is returned in `failures` rather
 * than guessed at.
 */
export const calculatePerpSeasonProfits = async (
  args: { userIds: string[]; seasonStart: number; seasonEnd: number },
  pg: SupabaseDirectClientTimeout = createSupabaseDirectClient()
): Promise<{
  profits: PerpSeasonProfit[]
  failures: PerpSeasonProfitFailure[]
}> => {
  const { userIds, seasonStart, seasonEnd } = args
  if (!userIds.length) return { profits: [], failures: [] }
  let opening = settledOpeningMarks.get(pg)
  if (opening?.cutoff !== seasonStart) {
    opening = undefined
    if (
      seasonEnd > Date.now() &&
      (await isPerpLeagueCutoffSettled(pg, seasonStart))
    ) {
      opening = { cutoff: seasonStart, prices: Object.create(null) }
      settledOpeningMarks.set(pg, opening)
    }
  }
  // Use a dedicated repeatable read even when the caller is writing league
  // rows in the rollover transaction. Membership is supplied by the caller.
  return pg.tx({ mode: READ_ONLY_REPEATABLE_MODE }, (tx) =>
    calculateSnapshot(tx, userIds, seasonStart, seasonEnd, opening?.prices)
  )
}
