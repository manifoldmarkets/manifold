import { isEsportsLeague } from 'common/bdl/esports-tournaments'
import type { AutomationLeague } from 'common/bdl/league-automation'
import type {
  BdlCreationResult,
  BdlCreationRow,
} from 'common/bdl/major-creation-selection'
import {
  isCapHold,
  isMoneylineLeague,
  MAX_CREATION_GAME_KEYS,
  MAX_SPORTS_BASE_ANTE,
} from 'common/bdl/major-leagues'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { countBy } from 'lodash'
import {
  createSupabaseDirectClient,
  type SupabaseDirectClient,
} from '../supabase/init'
import { runMajorCreation } from './create-major-markets'
import { runEsportsLeague } from './create-esports-markets'
import type { EntrantRunOptions } from './entrant-markets'
import { isParticipantLeague } from './entrant-readers'
import { runParticipantLeague } from './entrant-scheduler'
import { readLeagueAutomation } from './league-automation'

export type ManualCreationRequest = {
  league: AutomationLeague
  /** Check, write nothing. Works while the league is off. */
  dryRun: boolean
  /** A real run creates just these, whether or not the league is on. */
  keys?: readonly string[]
  /**
   * Required with keys on a real run: the most ante per market, as the
   * preview showed it. A market whose ante has risen since is held.
   */
  maxAnte?: number
  /** The provider budget: 'api' on prod, 'dev' elsewhere. */
  role: 'api' | 'dev'
}

/** "Create now" asks for the league's own automatic run, which needs it on. */
export class LeagueSwitchedOffError extends Error {
  constructor(readonly league: AutomationLeague) {
    super(league + ' is switched off')
  }
}

/**
 * Sports Admin's preview, "Create selected" and "Create now" for one league.
 * Each goes through the league's own creation path (the code the hourly job
 * runs), so the ante, caps, opening line, duplicate checks and lead window
 * are the job's.
 *
 * - Preview (dryRun): every check, nothing written, while on or off.
 * - Selected (keys): creates just those events, while on or off, each at
 *   no more than maxAnte.
 * - Create now (neither): the job's run for this league, only while it is
 *   on, and it stops if the league is switched off mid-run, as the job does.
 */
export async function runManualCreation(
  request: ManualCreationRequest,
  deps: { pg?: SupabaseDirectClient } = {}
): Promise<BdlCreationResult> {
  const { league, dryRun, role } = request
  const keys = request.keys?.length ? request.keys : undefined
  if (keys && keys.length > MAX_CREATION_GAME_KEYS)
    throw new Error('Select at most 200 games')
  const selected = !dryRun && !!keys
  const maxAnte = selected ? request.maxAnte : undefined
  if (
    selected &&
    (maxAnte === undefined ||
      !Number.isSafeInteger(maxAnte) ||
      maxAnte < 1 ||
      maxAnte > MAX_SPORTS_BASE_ANTE)
  )
    throw new Error('Selected creation needs the previewed maximum ante')
  if (!isSportsBdlEnabled()) throw new Error('Sports BDL disabled')
  const pg = deps.pg ?? createSupabaseDirectClient()
  const [settings] = await readLeagueAutomation(pg, [league])
  if (!settings) throw new Error('League settings unavailable')
  const createNow = !dryRun && !keys
  if (createNow && !settings.enabled) throw new LeagueSwitchedOffError(league)
  const manual = createNow ? undefined : (true as const)
  let log: BdlCreationRow[]
  if (isMoneylineLeague(league)) {
    // The job's own per-game ceiling, checked under the funding lock.
    const maxAntes =
      keys && maxAnte !== undefined
        ? Object.fromEntries(keys.map((key) => [key, maxAnte]))
        : undefined
    const result = await runMajorCreation(
      { league, dryRun, keys, manual, role, maxAntes },
      { pg }
    )
    log = result.log.map((d) => ({
      league,
      eventId: d.eventId,
      question: d.question,
      status: d.status,
      reason: d.reason,
      startTime: d.startTime,
      ante: d.ante,
      contractId: d.contractId,
      ...(dryRun && d.status === 'skipped' && isCapHold(d.reason)
        ? { capped: true }
        : {}),
    }))
  } else {
    const options: EntrantRunOptions = { manual, dryRun, keys, role, maxAnte }
    const rows = isParticipantLeague(league)
      ? await runParticipantLeague(pg, league, options)
      : isEsportsLeague(league)
      ? await runEsportsLeague(
          pg,
          league,
          settings.esportsTournaments ?? [],
          options
        )
      : undefined
    if (!rows) throw new Error('No creation path for ' + league)
    log = rows.map((row) => ({ league, ...row }))
  }
  const counts = countBy(log, (row) => row.status)
  return {
    league,
    created: counts['created'] ?? 0,
    wouldCreate: counts['dry-run'] ?? 0,
    skipped: counts['skipped'] ?? 0,
    errors: counts['error'] ?? 0,
    log,
  }
}
