import type { EsportsGame } from 'common/esports/types'
import {
  DEFAULT_ESPORTS_TOURNAMENTS,
  admitsEsportsTournament,
  isEsportsLeague,
} from 'common/bdl/esports-tournaments'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { createBdlClient } from '../balldontlie-client'
import { sportsCreator } from '../odds-markets'
import { createSupabaseDirectClient } from '../supabase/init'
import { isProd, log } from '../utils'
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
    try {
      const client = createBdlClient({
        key: process.env.BALLDONTLIE_API_KEY,
        role: isProd() ? 'scheduler' : 'dev',
        enabledLeagues: new Set([game]),
        isLeagueEnabled: async () =>
          !!(await readLeagueAutomation(pg, [game]))[0]?.enabled,
      })
      const series = await readEsportsSlate(
        client,
        game,
        row.esportsTournaments,
        Date.now()
      )
      if (!series.length) continue
      const creator = await sportsCreator()
      for (const match of series) {
        const offer = esportsOffer(
          match,
          row.esportsTournaments,
          match.observedAtMs!
        )
        if (!offer) continue
        try {
          await fundEntrantOffer(pg, offer, creator, Date.now, async (tx) => {
            const [current] = await readLeagueAutomation(tx, [game])
            return (
              !!current?.enabled &&
              !!current.esportsTournaments &&
              admitsEsportsTournament(match, current.esportsTournaments)
            )
          })
        } catch (error) {
          failures.push(offer.eventId)
          log.error(
            '[sports-bdl-esports] ' + offer.eventId + ' funding failed',
            { error: String(error) }
          )
        }
      }
    } catch (error) {
      failures.push(game)
      log.error('[sports-bdl-esports] ' + game + ' schedule failed', {
        error: String(error),
      })
    }
  }
  if (failures.length)
    throw new Error('Esports creation failed for ' + failures.join(', '))
}
