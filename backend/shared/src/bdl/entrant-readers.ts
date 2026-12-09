import type { EntrantLeague } from './entrant-markets'
import { bdlClock, createBdlClient } from '../balldontlie-client'
import { isProd } from '../utils'
import { readAtpOffers, readAtpResults } from './atp-winners'
import { readPgaOffers, readPgaResults } from './pga-winners'
import { readUfcOffers, readUfcResults } from './ufc-winners'

export const ENTRANT_READERS = {
  atp: { offers: readAtpOffers, results: readAtpResults },
  pga: { offers: readPgaOffers, results: readPgaResults },
  mma: { offers: readUfcOffers, results: readUfcResults },
}
export type ParticipantLeague = keyof typeof ENTRANT_READERS
export const participantLeagues = ['atp', 'pga', 'mma'] as const
export const isParticipantLeague = (key: string): key is ParticipantLeague =>
  participantLeagues.some((league) => league === key)
export function entrantClient(
  league: EntrantLeague,
  active: () => Promise<boolean>,
  role?: 'api' | 'scheduler' | 'dev'
) {
  return createBdlClient({
    role: role ?? (isProd() ? 'scheduler' : 'dev'),
    key: process.env.BALLDONTLIE_API_KEY,
    clock: bdlClock(),
    enabledLeagues: new Set([league]),
    isLeagueEnabled: async (key) => key === league && (await active()),
  })
}
