import type { EntrantLeague } from './entrant-markets'
import { bdlClock, createBdlClient } from '../balldontlie-client'
import { isProd } from '../utils'
import { readAtpOffers, readAtpResults } from './atp-winners'

export const ENTRANT_READERS = {
  atp: { offers: readAtpOffers, results: readAtpResults },
}
export type ParticipantLeague = keyof typeof ENTRANT_READERS
export const participantLeagues = ['atp'] as const
export function entrantClient(
  league: EntrantLeague,
  active: () => Promise<boolean>
) {
  return createBdlClient({
    role: isProd() ? 'scheduler' : 'dev',
    key: process.env.BALLDONTLIE_API_KEY,
    clock: bdlClock(),
    enabledLeagues: new Set([league]),
    isLeagueEnabled: async (key) => key === league && (await active()),
  })
}
