import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { sportsCreator } from '../odds-markets'
import {
  createSupabaseDirectClient,
  type SupabaseDirectClient,
} from '../supabase/init'
import { log } from '../utils'
import {
  ENTRANT_READERS,
  participantLeagues,
  entrantClient,
} from './entrant-readers'
import { fundEntrantOffer } from './fund-entrant-offer'
import { readLeagueAutomation } from './league-automation'

export async function createScheduledEntrantMarkets(pg?: SupabaseDirectClient) {
  const counts = { created: 0, skipped: 0, errors: 0 }
  if (!isSportsBdlEnabled() || process.env.BDL_FIXTURE_DIR) return counts
  pg ??= createSupabaseDirectClient()
  const rows = await readLeagueAutomation(pg, [...participantLeagues])
  let creator: Awaited<ReturnType<typeof sportsCreator>> | undefined
  for (const league of participantLeagues) {
    if (!rows.find((r) => r.scope === league)?.enabled || !isSportsBdlEnabled())
      continue
    const db = pg
    const client = entrantClient(league, async () =>
      Boolean((await readLeagueAutomation(db, [league]))[0]?.enabled)
    )
    try {
      const offers = await ENTRANT_READERS[league].offers(client, Date.now())
      for (const offer of offers) {
        if (!isSportsBdlEnabled()) return counts
        try {
          creator ??= await sportsCreator()
          const decision = await fundEntrantOffer(db, offer, creator)
          counts[decision.status]++
        } catch {
          counts.errors++
          log.error('[sports-bdl-create] participant market failed', {
            league,
            eventId: offer.eventId,
          })
        }
      }
    } catch {
      counts.errors++
      log.error(
        '[sports-bdl-create] participant schedule or opening lines unavailable',
        { league }
      )
    }
  }
  return counts
}
