import type { EsportsGame } from 'common/esports/types'
import {
  DEFAULT_ESPORTS_TOURNAMENTS,
  admitsEsportsTournament,
  isEsportsLeague,
} from 'common/bdl/esports-tournaments'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import type { User } from 'common/user'
import { createBdlClient } from '../balldontlie-client'
import { sportsCreator } from '../odds-markets'
import {
  createSupabaseDirectClient,
  type SupabaseDirectClient,
} from '../supabase/init'
import { isProd, log } from '../utils'
import {
  missingSelections,
  type EntrantRunOptions,
  type EntrantRunRow,
} from './entrant-markets'
import { readLeagueAutomation } from './league-automation'
import { fundEntrantOffer } from './fund-entrant-offer'
import { esportsOffer, readEsportsSlate } from './esports-winners'

export async function createEsportsMarkets() {
  if (
    !isSportsBdlEnabled() ||
    !process.env.BALLDONTLIE_API_KEY ||
    process.env.BDL_FIXTURE_DIR
  )
    return
  const pg = createSupabaseDirectClient()
  const rows = await readLeagueAutomation(
    pg,
    Object.keys(DEFAULT_ESPORTS_TOURNAMENTS)
  )
  const failures: string[] = []
  for (const row of rows) {
    if (
      !row.enabled ||
      !row.esportsTournaments?.length ||
      !isEsportsLeague(row.scope)
    )
      continue
    const game: EsportsGame = row.scope
    for (const result of await runEsportsLeague(
      pg,
      game,
      row.esportsTournaments
    ))
      if (result.status === 'error') failures.push(result.eventId ?? game)
  }
  if (failures.length)
    throw new Error('Esports creation failed for ' + failures.join(', '))
}

/**
 * One esports title's run: the hourly job's for a title that is on, and
 * Sports Admin's preview, selected creation or "create now", through the
 * same slate reader and the same funding.
 */
export async function runEsportsLeague(
  pg: SupabaseDirectClient,
  game: EsportsGame,
  families: readonly string[],
  options: EntrantRunOptions = {},
  owner: () => Promise<User> = sportsCreator
): Promise<EntrantRunRow[]> {
  if (options.manual && !options.dryRun && !options.keys?.length)
    throw new Error('A manual run creates only selected events')
  const results: EntrantRunRow[] = []
  const selected = options.keys && new Set(options.keys)
  if (!families.length) {
    // Nothing is read: an empty list stops new match funding.
    if (options.manual)
      results.push({
        eventId: null,
        question: null,
        status: 'skipped',
        reason: 'no eligible tournament families',
      })
    return results
  }
  try {
    const client = createBdlClient({
      key: process.env.BALLDONTLIE_API_KEY,
      role: options.role ?? (isProd() ? 'scheduler' : 'dev'),
      enabledLeagues: new Set([game]),
      isLeagueEnabled: options.manual
        ? async () => true
        : async () => !!(await readLeagueAutomation(pg, [game]))[0]?.enabled,
    })
    const series = await readEsportsSlate(client, game, families, Date.now())
    const offers = series.flatMap((match) => {
      const offer = esportsOffer(match, families, match.observedAtMs!)
      return offer ? [{ match, offer }] : []
    })
    if (selected)
      results.push(
        ...missingSelections(
          options.keys,
          offers.map(({ offer }) => offer)
        )
      )
    if (!series.length) return results
    const creator = await owner()
    let planned = 0
    for (const { match, offer } of offers) {
      if (selected && !selected.has(offer.eventId)) continue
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
          creator,
          Date.now,
          async (tx) => {
            const [current] = await readLeagueAutomation(tx, [game])
            return (
              (!!options.manual || !!current?.enabled) &&
              !!current?.esportsTournaments &&
              admitsEsportsTournament(match, current.esportsTournaments)
            )
          },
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
      } catch (error) {
        row.reason = 'creation failed'
        log.error('[sports-bdl-esports] ' + offer.eventId + ' funding failed', {
          error: String(error),
        })
      }
      results.push(row)
    }
  } catch (error) {
    results.push({
      eventId: null,
      question: null,
      status: 'error',
      reason: 'schedule unavailable',
    })
    log.error('[sports-bdl-esports] ' + game + ' schedule failed', {
      error: String(error),
    })
  }
  return results
}
