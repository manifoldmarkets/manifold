// Every 10 seconds: for every Odds API game market whose game has started and
// is not resolved, ask for its sport's scores when /admin/sports says one is
// due (live scores per sport or game, finals once a game is due to end), write
// live scores onto the markets, and resolve when the provider marks a game
// completed. The same tick also refreshes opted-in US major league scores from BDL.
// BDL payout reads committed finals independently of either provider.

import { MINUTE_MS } from 'common/util/time'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { refreshScheduledEntrantResults } from 'shared/bdl/scheduled-entrant-results'
import { MajorPollAttempts, pollMajorScores } from 'shared/bdl/nba-scores'
import { settlePendingMajorGames } from 'shared/bdl/settle-nba-game'
import { log } from 'shared/utils'
import { createFailureTracker } from 'shared/ops-alerts'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { hasOddsApiKey } from 'shared/the-odds-api-client'
import {
  newScorePollState,
  pollOddsScoresAndResolve,
} from 'shared/odds-markets'

// When each sport was last polled, for this process's lifetime.
const state = newScorePollState()
let warnedNoKey = false
const majorLastAttempts: MajorPollAttempts = new Map()
let majorWork: Promise<void> | undefined
let settlingMajors = false
let nextSettlementScan = 0
let afterSettlementId = ''
// A score poll over its deadline emails on the third in a row.
const majorPollOverruns = createFailureTracker({
  label: '[sports-bdl-major]',
  afterFailures: 3,
})

// A run still going after this long is abandoned: the cron's promise settles
// with an error (the job-crash alert fires if the next run crashes too, see
// ./helpers.ts), the next 10-second tick starts
// a fresh run, and the abandoned one is told through isCurrent to stop at its
// next checkpoint without starting another side effect. An already-issued
// write/publish/resolution retains its market's reservation until it settles;
// the shared state lets fresh ticks skip that market and process the rest.
// Rejected helpers release reservations for later guarded/transactional retries.
// A normal run is a few seconds: one scores
// call per sport in play and a handful of row updates. On 2026-10-17 four runs
// instead sat for exactly the 60-minute client query_timeout on a dead
// database connection while `protect` skipped every tick, so Everton-Chelsea
// resolved ~50 minutes late and the 14:00 kickoffs ~30 minutes late, trading
// past the final whistle. Three minutes still leaves room for a slow
// resolution write on a busy morning.
const RUN_DEADLINE_MS = 3 * MINUTE_MS
let current: { id: string } | undefined
let nextRunId = 0

export async function resolveOddsSportsMarkets() {
  refreshScheduledEntrantResults()
  // The existing tick drives both sources. Waiting for a BDL quota slot must
  // neither delay Odds resolution nor start a second BDL read on the next tick.
  if (
    isSportsBdlEnabled() &&
    (process.env.BALLDONTLIE_API_KEY || process.env.BDL_FIXTURE_DIR) &&
    !majorWork
  ) {
    const controller = new AbortController()
    let timer: NodeJS.Timeout
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        majorPollOverruns.fail(
          'score poll',
          '[sports-bdl-major] score poll exceeded its three-minute deadline'
        )
        resolve()
      }, RUN_DEADLINE_MS)
    })
    const work = pollMajorScores(
      createSupabaseDirectClient(),
      majorLastAttempts,
      controller.signal
    )
    // Finishing in time ends a run of overruns.
    void work.then(
      () => {
        if (!controller.signal.aborted) majorPollOverruns.succeed('score poll')
      },
      () => undefined
    )
    majorWork = Promise.race([work, deadline])
      .catch((error) =>
        log.error(`[sports-bdl-major] score poll failed: ${error}`)
      )
      .finally(() => {
        clearTimeout(timer)
        majorWork = undefined
      })
  }
  // Native post-commit notifications may take time. They never hold the score poll.
  if (
    isSportsBdlEnabled() &&
    !settlingMajors &&
    Date.now() >= nextSettlementScan
  ) {
    settlingMajors = true
    nextSettlementScan = Date.now() + MINUTE_MS
    void Promise.resolve(majorWork)
      .then(() =>
        settlePendingMajorGames(createSupabaseDirectClient(), afterSettlementId)
      )
      .then((next) => {
        afterSettlementId = next
      })
      .catch((error) =>
        log.error('[sports-bdl-major] settlement scan failed: ' + error)
      )
      .finally(() => {
        settlingMajors = false
      })
  }
  if (!hasOddsApiKey()) {
    if (!warnedNoKey) {
      log('[sports-odds-resolve] THE_ODDS_API_KEY not set — skipping')
      warnedNoKey = true
    }
    return majorWork
  }
  const run = { id: `${Date.now()}-${++nextRunId}` }
  current = run
  const isCurrent = () => current === run
  const pg = createSupabaseDirectClient()
  const work = pollOddsScoresAndResolve(pg, state, isCurrent, run.id)
  // An abandoned run settles eventually, at the latest when its connection
  // times out; keep that from becoming an unhandled rejection and say so.
  work.catch((err) => {
    if (!isCurrent())
      log(`[sports-odds-resolve] abandoned run ended: run=${run.id} ${err}`)
  })
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Include older reservations too, without alerting on every skipped
      // tick. Pending is not an unknown outcome or evidence of cancellation.
      const reservations = Array.from(state.inFlight, (id) => ({
        id,
        ...state.inFlightDetails.get(id),
      }))
      reject(
        new Error(
          `[sports-odds-resolve] run exceeded ${
            RUN_DEADLINE_MS / 1000
          }s and was abandoned; run=${run.id}; reservations=${JSON.stringify(
            reservations
          )}. Pending work may still finish; the deadline does not cancel database work. Inspect these markets and their original database work before recovery. The next tick polls unreserved markets.`
        )
      )
    }, RUN_DEADLINE_MS)
  })
  try {
    const r = await Promise.race([work, deadline])
    if (r.polled > 0) {
      log(
        `[sports-odds-resolve] polled=${r.polled} live=${r.live} resolved=${r.resolved} pending=${r.pending} errors=${r.errors}`
      )
    }
  } finally {
    clearTimeout(timer)
    if (current === run) current = undefined
  }
}
