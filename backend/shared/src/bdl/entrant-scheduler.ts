import { isSportsBdlEnabled } from 'common/bdl/rollout'
import type { User } from 'common/user'
import { sportsCreator } from '../odds-markets'
import {
  createSupabaseDirectClient,
  type SupabaseDirectClient,
} from '../supabase/init'
import { log } from '../utils'
import {
  missingSelections,
  type EntrantOffer,
  type EntrantRunOptions,
  type EntrantRunRow,
} from './entrant-markets'
import {
  ENTRANT_READERS,
  participantLeagues,
  entrantClient,
  type ParticipantLeague,
} from './entrant-readers'
import { fundEntrantOffer } from './fund-entrant-offer'
import { readLeagueAutomation } from './league-automation'

export async function createScheduledEntrantMarkets(pg?: SupabaseDirectClient) {
  const counts = { created: 0, skipped: 0, errors: 0 }
  if (!isSportsBdlEnabled() || process.env.BDL_FIXTURE_DIR) return counts
  pg ??= createSupabaseDirectClient()
  const rows = await readLeagueAutomation(pg, [...participantLeagues])
  let creator: User | undefined
  const owner = async () => (creator ??= await sportsCreator())
  for (const league of participantLeagues) {
    if (!rows.find((r) => r.scope === league)?.enabled || !isSportsBdlEnabled())
      continue
    for (const row of await runParticipantLeague(pg, league, {}, owner)) {
      if (row.status === 'created') counts.created++
      else if (row.status === 'skipped') counts.skipped++
      else if (row.status === 'error') counts.errors++
    }
  }
  return counts
}

/**
 * One UFC, ATP or PGA run: the hourly job's for a league that is on, and
 * Sports Admin's preview, selected creation or "create now", through the
 * same reader and the same funding.
 */
export async function runParticipantLeague(
  pg: SupabaseDirectClient,
  league: ParticipantLeague,
  options: EntrantRunOptions = {},
  owner: () => Promise<User> = sportsCreator
): Promise<EntrantRunRow[]> {
  if (options.manual && !options.dryRun && !options.keys?.length)
    throw new Error('A manual run creates only selected events')
  const results: EntrantRunRow[] = []
  const selected = options.keys && new Set(options.keys)
  const client = entrantClient(
    league,
    options.manual
      ? async () => true
      : async () =>
          Boolean((await readLeagueAutomation(pg, [league]))[0]?.enabled),
    options.role
  )
  let offers: EntrantOffer[]
  try {
    offers = await ENTRANT_READERS[league].offers(client, Date.now())
  } catch {
    log.error(
      '[sports-bdl-create] participant schedule or opening lines unavailable',
      { league }
    )
    return [
      {
        eventId: null,
        question: null,
        status: 'error',
        reason: 'schedule or opening lines unavailable',
      },
    ]
  }
  if (selected) results.push(...missingSelections(options.keys, offers))
  let planned = 0
  for (const offer of offers) {
    if (selected && !selected.has(offer.eventId)) continue
    if (!isSportsBdlEnabled()) break
    const row: EntrantRunRow = {
      eventId: offer.eventId,
      question: offer.question,
      status: 'error',
      reason: null,
      startTime: offer.start,
    }
    try {
      const decision = await fundEntrantOffer(
        pg,
        offer,
        await owner(),
        Date.now,
        undefined,
        {
          manual: options.manual,
          preview: options.dryRun ? { plannedAnte: planned } : undefined,
        }
      )
      row.status = decision.status
      if (decision.status === 'skipped') row.reason = decision.reason
      else {
        row.ante = decision.ante
        if (decision.status === 'dry-run') planned += decision.ante
        else row.contractId = decision.contractId
      }
    } catch {
      row.reason = 'creation failed'
      log.error('[sports-bdl-create] participant market failed', {
        league,
        eventId: offer.eventId,
      })
    }
    results.push(row)
  }
  return results
}
