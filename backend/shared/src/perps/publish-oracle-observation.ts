import { PerpContract } from 'common/contract'
import { OraclePoint } from 'common/perps/oracle'
import {
  OracleFeedHealth,
  shouldRefreshOracleHealth,
} from 'common/perps/oracle-health'
import { OracleProviderError } from '../oracle-provider'
import { getPerpQuote } from 'common/perps/quote'
import { HOUR_MS, MINUTE_MS } from 'common/util/time'
import { insertOraclePrices } from '../oracle'
import { OracleFeedDef, validateOraclePoint } from '../oracle-feeds'
import { SupabaseDirectClient } from '../supabase/init'
import { log } from '../utils'
import { createFailureTracker, isProviderAuthFailure } from '../ops-alerts'
import { applyOraclePointToLivePerps } from './apply-oracle-point'
import { advisoryLockQuery, mergeContractDataQuery } from './queries'
import { publishPerpQuote } from './publish-perp-quote'
import {
  FAST_TICK_TX_TAG,
  isOracleTickTimeout,
  oracleTickTimeoutsQuery,
  OracleUpdateBounds,
} from './oracle-tick-bounds'

class InvalidOracleObservation extends Error {}

const failures = new Map<
  string,
  {
    since?: number
    lastFailureAt: number
    warnedAt: number
    pagedAt: number
  }
>()
const RECOVERY_MS = 5 * MINUTE_MS
/** Retain warning/page budgets across recoveries. A single good tick cannot
 * reset an intermittent outage: five uninterrupted healthy minutes are needed. */
export const reportOracleObservationSuccess = (
  feedId: string,
  now = Date.now()
) => {
  const state = failures.get(feedId)
  if (state && now - state.lastFailureAt >= RECOVERY_MS) state.since = undefined
}
// `escalate`: an ERROR now (then hourly), not after five minutes: a refused
// or missing key, a corrupt or invalid observation, or a feed whose last
// point is already stale.
export const reportOracleObservationFailure = (
  feedId: string,
  reason: string,
  now = Date.now(),
  escalate = false
) => {
  const state = failures.get(feedId) ?? {
    since: undefined as number | undefined,
    lastFailureAt: now,
    warnedAt: -Infinity,
    pagedAt: -Infinity,
  }
  if (state.since == null || now - state.lastFailureAt >= RECOVERY_MS)
    state.since = now
  state.lastFailureAt = now
  failures.set(feedId, state)
  if (
    (escalate || now - state.since >= 5 * MINUTE_MS) &&
    now - state.pagedAt >= HOUR_MS
  ) {
    state.pagedAt = now
    state.warnedAt = now
    log.error(
      escalate
        ? `[oracle-feeds] ${feedId}: ${reason}`
        : `[oracle-feeds] ${feedId}: sustained or intermittent unavailability for over five minutes — ${reason}`
    )
  } else if (now - state.warnedAt >= MINUTE_MS) {
    state.warnedAt = now
    log.warn(`[oracle-feeds] ${feedId}: ${reason}`)
  }
}

// A fast feed's provider read (fetchLatest, fetchRecent) that fails WARNs
// until the feed has been failing for two minutes, then ERRORs (and emails),
// then hourly while it keeps failing. It ERRORs at once when the feed's last
// point is already past its staleAfterMs: the mark is old now, and a fetch
// failure never reaches the "is stale" check in tickOneFeed (that runs after
// a successful fetch). Only a whole tick that succeeds ends a streak, so
// failures however far apart (two minutes, say) still escalate. A refused
// or missing key (401, 403, a key not configured) ERRORs at once too.
//
// Everything else a tick does (the database clock, the writes, applying the
// point to live markets) is not a provider read, and still ERRORs at once,
// as do the observation feeds' failures that aren't OracleProviderError
// (reportOracleTickFailure). A streak under two minutes leaves the mark at
// most about two minutes old, and no fast feed's staleAfterMs is under two
// minutes (BTC's is two; the rest are five or more).
export const ORACLE_FETCH_FAILURE_ALERT_MS = 2 * MINUTE_MS
const fetchFailures = createFailureTracker({
  label: '[oracle-feeds] fetch for',
  afterMs: ORACLE_FETCH_FAILURE_ALERT_MS,
})

/** A fast feed's tick finished without throwing. */
export const reportOracleTickSuccess = (feedId: string) =>
  fetchFailures.succeed(feedId)

/** A fast feed's provider read failed; `stale`: its last point already is. */
export const reportOracleFetchFailure = (
  feedId: string,
  error: unknown,
  stale: boolean
) =>
  fetchFailures.fail(
    feedId,
    `[oracle-feeds] ${feedId}: fetch failed${
      stale ? ' and the feed is stale' : ''
    } — ${error}`,
    { escalate: stale || isProviderAuthFailure(error) }
  )

/** Only expected provider failures use the provider incident budget, and
 * not even they once the key is refused or missing (Adjacent's 401, 403 or
 * an unset ADJACENT_API_KEY) or the feed's last point is already `stale`:
 * those ERROR at once. */
export const reportOracleTickFailure = (
  feedId: string,
  error: unknown,
  bounds?: OracleUpdateBounds,
  stale = false
) => {
  if (bounds && isOracleTickTimeout(error))
    log.warn(`[oracle-feeds] ${feedId}: bounded tick skipped — ${error}`)
  else if (error instanceof OracleProviderError) {
    const auth = isProviderAuthFailure(error)
    reportOracleObservationFailure(
      feedId,
      `${error.message}${auth ? ' (the key was refused or is missing)' : ''}${
        stale ? ' (the feed is stale)' : ''
      }`,
      Date.now(),
      auth || stale
    )
  } else log.error(`[oracle-feeds] ${feedId}: tick failed — ${error}`)
}

/** Withdraw availability without touching the last executable price. Each
 * contract owns its transaction so a contended market cannot block siblings. */
export const applyOracleFeedUnavailability = async (
  pg: SupabaseDirectClient,
  feedId: string,
  health: OracleFeedHealth,
  bounds?: OracleUpdateBounds
) => {
  if (health.status !== 'unavailable')
    throw new Error('Available health requires an atomic price update')
  const rows = await pg.manyOrNone<{ id: string; health?: OracleFeedHealth }>(
    `select id, data->'oracleFeedHealth' as health from contracts where mechanism = 'perp' and resolution_time is null and data->>'oracleFeedId' = $1`,
    [feedId]
  )
  for (const { id, health: currentHealth } of rows) {
    if (!shouldRefreshOracleHealth(currentHealth, health)) continue
    try {
      const quote = await pg.tx(
        bounds ? { tag: FAST_TICK_TX_TAG } : {},
        async (tx) => {
          if (bounds)
            await tx.none(
              oracleTickTimeoutsQuery(
                bounds.lockTimeoutMs,
                bounds.statementTimeoutMs
              )
            )
          await tx.one(advisoryLockQuery(id))
          const { data: contract } = await tx.one<{ data: PerpContract }>(
            `select data from contracts where id = $1 for update`,
            [id]
          )
          if (
            contract.isResolved ||
            contract.oracleFeedId !== feedId ||
            !shouldRefreshOracleHealth(contract.oracleFeedHealth, health)
          )
            return null
          await tx.one(mergeContractDataQuery(id, { oracleFeedHealth: health }))
          return getPerpQuote({ ...contract, oracleFeedHealth: health })
        }
      )
      if (quote) publishPerpQuote(quote)
    } catch (error) {
      reportOracleTickFailure(feedId, error, bounds)
    }
  }
}

export const publishOracleObservation = async (
  pg: SupabaseDirectClient,
  feed: OracleFeedDef,
  observation: { point?: OraclePoint; health: OracleFeedHealth },
  bounds?: OracleUpdateBounds
) => {
  const { point, health } = observation
  if (health.status === 'unavailable' || !point) {
    const reason = health.reason ?? 'Missing provider point'
    // A provider's own conflict at an immutable stamp (MNX's "price
    // conflicts at an immutable timestamp") is corruption: an ERROR now.
    // Any other unavailability (a closed or quiet source) keeps the budget.
    reportOracleObservationFailure(
      feed.id,
      reason,
      Date.now(),
      /immutable/i.test(reason)
    )
    await applyOracleFeedUnavailability(
      pg,
      feed.id,
      { ...health, status: 'unavailable' },
      bounds
    )
    return false
  }
  // Fetch has already completed. Serialize decide-and-write with every other
  // publisher/backfill of this feed, using the established per-feed lock.
  const latest = await pg
    .tx(bounds ? { tag: FAST_TICK_TX_TAG } : {}, async (tx) => {
      if (bounds)
        await tx.none(
          oracleTickTimeoutsQuery(
            bounds.lockTimeoutMs,
            bounds.statementTimeoutMs
          )
        )
      await tx.one(advisoryLockQuery(`oracle-publish:${feed.id}`))
      const row = await tx.oneOrNone<{
        ts: string
        price: number | string
        source_ts: string | null
      }>(
        `select ts, price, source_ts from oracle_prices where feed_id = $1 order by ts desc limit 1`,
        [feed.id]
      )
      const previous: OraclePoint | null = row
        ? {
            ts: Date.parse(row.ts),
            price: Number(row.price),
            ...(row.source_ts ? { sourceTs: Date.parse(row.source_ts) } : {}),
          }
        : null
      // Another process may have published a more recent observation already.
      if (previous && point.ts < previous.ts) {
        if (previous.ts - point.ts > (feed.pollPeriodMs ?? 2_000))
          reportOracleObservationFailure(
            feed.id,
            `Observation trails published history by ${
              previous.ts - point.ts
            }ms; check publisher clock skew`
          )
        return null
      }
      if (previous && point.ts === previous.ts) {
        if (
          point.price !== previous.price ||
          point.sourceTs !== previous.sourceTs
        )
          throw new InvalidOracleObservation(
            'Conflicting immutable provider observation'
          )
        return previous
      }
      const rejection = validateOraclePoint(feed, previous, point)
      if (rejection) throw new InvalidOracleObservation(rejection)
      // An older provider stamp is "nothing new", not an incident. Providers
      // served from load-balanced nodes hand out observations that lag each
      // other, so a poll can retrieve a stamp older than one already
      // published (MNX, reproduced 2026-09-11: GOOGL read 21:59:12 then
      // 21:58:11 four seconds later). Keep the published point, exactly as
      // the `point.ts < previous.ts` branch above already does, rather than
      // withdrawing availability and paging on a healthy feed.
      //
      // A CONFLICT at an identical stamp is still corruption and still fails
      // closed: same immutable observation, two different prices.
      if (
        previous?.sourceTs != null &&
        point.sourceTs != null &&
        point.sourceTs < previous.sourceTs
      )
        return previous
      if (
        previous?.sourceTs != null &&
        point.sourceTs != null &&
        point.sourceTs === previous.sourceTs &&
        point.price !== previous.price
      ) {
        // A provider that legitimately re-records a stamp (see
        // OracleFeedDef.sourceRevision) keeps the published value: decided
        // here, under the lock, because a restarted or overlapping
        // publisher's own cache cannot know what is already published.
        if (feed.sourceRevision === 'keep-published') return previous
        throw new InvalidOracleObservation(
          'Provider source timestamp conflicts with published history'
        )
      }
      // Waiting orders need flat observations persisted. A provider-stamped
      // mark only advances one with a new stamp, or when re-received after
      // arriving stamped ahead of its first receipt (ineligible until now).
      const canAdvanceOrders =
        point.sourceTs == null ||
        previous?.sourceTs == null ||
        point.sourceTs !== previous.sourceTs ||
        previous.sourceTs > previous.ts
      const pending =
        canAdvanceOrders &&
        (await tx.oneOrNone(
          "select o.id from perp_orders o join contracts c on c.id=o.contract_id where c.data->>'oracleFeedId'=$1 and o.status='pending' limit 1",
          [feed.id]
        ))
      // Price changes and flat-price heartbeats follow the normal fast-tick rule.
      if (
        !pending &&
        previous &&
        point.price === previous.price &&
        point.ts - previous.ts < feed.staleAfterMs / 2
      )
        return previous
      await insertOraclePrices(tx, feed.id, [point])
      return point
    })
    .catch(async (error) => {
      if (!(error instanceof InvalidOracleObservation)) throw error
      // A conflicting immutable observation or one the bounds reject: the
      // provider is wrong, not slow, and the feed is withdrawn. An ERROR now.
      reportOracleObservationFailure(
        feed.id,
        `observation rejected: ${error.message}`,
        Date.now(),
        true
      )
      await applyOracleFeedUnavailability(
        pg,
        feed.id,
        {
          checkedAt: health.checkedAt,
          status: 'unavailable',
          reason: error.message,
        },
        bounds
      )
      return null
    })
  if (!latest) return false
  reportOracleObservationSuccess(feed.id)
  // Both fields are committed by runOracleUpdate under the contract lock.
  await applyOraclePointToLivePerps(pg, feed.id, latest, bounds, health)
  return true
}
