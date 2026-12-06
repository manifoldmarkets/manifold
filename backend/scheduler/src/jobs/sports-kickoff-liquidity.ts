// Every minute at :15 s: kickoff liquidity for @ManifoldSports game markets
// (rules in common/src/sports-kickoff-liquidity.ts, queries and execution in
// shared/sports-kickoff-liquidity.ts). Plans a withdrawal, in the live plan
// and the dry-run plan, for every game whose controls take part (a legacy
// Odds competition's auto-withdraw, a BALLDONTLIE league's "Left at
// kickoff (Ṁ)"); asks The Odds API about legacy Odds games from 30 minutes
// before kickoff (never about BALLDONTLIE games); runs what is due, live
// withdrawals first; and ends with a heartbeat line. The code caps prod at
// live, and while either liquidity code switch is off nothing is funded and
// live withdrawals are held.

import {
  KICKOFF_LOG_PREFIX,
  RUN_BUDGET_MS,
} from 'common/sports-kickoff-liquidity'
import {
  getKickoffContext,
  newKickoffProviderState,
  runKickoffLiquidity,
} from 'shared/sports-kickoff-liquidity'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getScores, hasOddsApiKey } from 'shared/the-odds-api-client'
import { log } from 'shared/utils'
import { DIGEST_TAG } from 'shared/ops-alerts'

// The provider checks' last call per sport key, for this process's life.
const providers = newKickoffProviderState()
let current: { id: number } | undefined
let nextRunId = 0

export async function runSportsKickoffLiquidity() {
  const run = { id: ++nextRunId }
  current = run
  const isCurrent = () => current === run
  const pg = createSupabaseDirectClient()
  const ctx = getKickoffContext({
    getScores: hasOddsApiKey()
      ? (sportKey) => getScores(sportKey, { retryDelaysMs: [] })
      : undefined,
  })
  const work = runKickoffLiquidity(pg, ctx, { providers, isCurrent })
  // A run abandoned at its deadline settles later; say so, without an
  // unhandled rejection. Each action is one transaction, so an abandoned
  // run leaves nothing half written.
  work.catch((err) => {
    if (!isCurrent())
      log(`${KICKOFF_LOG_PREFIX} abandoned run ${run.id} ended: ${err}`)
  })
  let timer: NodeJS.Timeout | undefined
  const overrun = new Error(
    `${KICKOFF_LOG_PREFIX} run ${run.id} exceeded ${
      RUN_BUDGET_MS / 1000
    }s and was abandoned; the next run picks up what is still due`
  )
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(overrun), RUN_BUDGET_MS)
  })
  try {
    await Promise.race([work, deadline])
  } catch (err) {
    // Logged, not thrown: a thrown error would go through the scheduler's
    // damping of job crashes. An abandoned run needs nobody by itself: the
    // next run picks it up, a withdrawal that lands late alerts, and every
    // run checks for funded withdrawals that missed their kickoff before it
    // takes the run lock, so a wedged or abandoned run can't hide one (an
    // ERROR, hourly per market). So it is in the daily digest, not an email.
    const line = `${KICKOFF_LOG_PREFIX} run failed: ${
      err instanceof Error ? err.message : String(err)
    }`
    if (err === overrun) log.warn(line, DIGEST_TAG)
    else log.error(line)
  } finally {
    clearTimeout(timer)
    if (current === run) current = undefined
  }
}
