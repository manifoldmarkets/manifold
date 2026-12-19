import type { Contract } from 'common/contract'
import { ENV } from 'common/envs/constants'
import { raceSessionEvents } from 'common/race-weekends'
import { SPORTS_SCHEDULE_PAGE_SIZE } from 'common/sports-game-feed'
import { compareSpotlight, selectSpotlight } from 'common/sports-spotlight'
import { WELCOME_FLOW_TOPICS } from 'common/topics'
import { welcomeSlate } from 'common/welcome-picks'
import { api } from 'web/lib/api/api'
import {
  NATIONAL_2028,
  OFFICIAL_PRESIDENT_2028,
} from 'web/lib/politics/elections-2028-config'

const dev = ENV === 'DEV'
export const minimumTraders = dev ? 1 : 10

// Dev has no national winner market or regular sports schedule.
// Its examples pass the same price, visibility and close checks.
const presidents = dev
  ? ['tnRuLRCZ5s', 'ZPCpuUlsOz']
  : [OFFICIAL_PRESIDENT_2028, NATIONAL_2028.president, NATIONAL_2028.party]
const devSports = ['nbAGd27xQm'] // 2027 NBA Finals, Eastern vs Western
const devTechnology = ['Nul50EnC6L', 'LstlQtglCc', '2gSQLzqhyz']

async function sportsIds(signal: AbortSignal) {
  const schedule = await api(
    'sports-schedule',
    { sport: 'all', limit: SPORTS_SCHEDULE_PAGE_SIZE, includeRelated: false },
    { signal }
  )
  const games = schedule.games.filter(
    (game) => game.status === 'upcoming' || game.status === 'live'
  )
  const items = [...games, ...raceSessionEvents(schedule.raceWeekends ?? [])]
  const ranked = [...selectSpotlight(items), ...items.sort(compareSpotlight)]
  const ids = ranked.flatMap((item) =>
    'session' in item ? item.session.markets.map((m) => m.id) : [item.id]
  )
  return Array.from(new Set(ids)).slice(0, 8)
}

// Bound the optional sources independently. A thin or unavailable sports
// feed, an unavailable AI group or a resolved election cannot block signup.
async function fetchSlate(userKey: string) {
  const search = (gids?: string) =>
    api(
      'search-markets-full',
      {
        term: '',
        filter: 'open',
        sort: 'score',
        contractType: 'BINARY',
        token: 'MANA',
        limit: gids ? 16 : 32,
        ...(gids && { gids }),
      },
      { signal: AbortSignal.timeout(4000) }
    ).catch(() => [])
  const groupId = dev
    ? 'a88aa165-a517-4f8a-8e04-c9ca71581943'
    : WELCOME_FLOW_TOPICS.find((t) => t.name === 'AI')?.groupId
  const popularRequest = search()
  const aiRequest = groupId ? search(groupId) : []
  const featured = await sportsIds(AbortSignal.timeout(2200)).catch(() => [])
  const sports = dev ? [...featured, ...devSports] : featured
  const technology = dev ? devTechnology : []
  const [popular, ai, contracts] = await Promise.all([
    popularRequest,
    aiRequest,
    api(
      'markets-by-ids',
      { ids: [...sports, ...presidents, ...technology] },
      { signal: AbortSignal.timeout(3200) }
    ).catch(() => []),
  ])
  const byId = new Map(contracts.map((c) => [c.id, c]))
  const ordered = (ids: string[]): Contract[] =>
    ids.flatMap((id) => byId.get(id) ?? [])
  return welcomeSlate(
    {
      sports: ordered(sports),
      election: ordered(presidents),
      ai: [...ai, ...ordered(technology)],
      popular,
    },
    Date.now(),
    minimumTraders,
    userKey
  )
}

// Practice prefetch and an immediate Next click can overlap. Share the
// request, never cache the result across sessions or for a different user.
const pending = new Map<string, ReturnType<typeof fetchSlate>>()
export function loadWelcomeSlate(userKey: string) {
  const request = pending.get(userKey)
  if (request) return request
  const load = fetchSlate(userKey).finally(() => pending.delete(userKey))
  pending.set(userKey, load)
  return load
}
