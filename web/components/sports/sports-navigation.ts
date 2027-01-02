import { sortBy, uniq } from 'lodash'
import {
  BDL_LEAGUE_KEYS,
  BdlLeagueKey,
  isBdlLeagueKey,
} from 'common/bdl/leagues'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import type { RaceWeekend } from 'common/race-weekends'
import { leagueForParam } from 'common/sports-league-label'
import {
  familyLeagues,
  leagueFamily,
  leaguePageSport,
  sportLeague,
  sportsFamily,
} from 'common/sports-navigation-family'
import {
  leagueHref,
  ScheduleGame,
  sportForSegment,
  sportPath,
  SportSelection,
} from 'common/sports-schedule'

export { leagueHref }

/** All live fixtures are on the first page. Count only those left after
 * the visitor's topic blocks and esports preference, just like the Live tab. */
export function liveByLeague(
  games: readonly Pick<
    ScheduleGame,
    'status' | 'navigationLeagueKey' | 'sportsLeagueKey'
  >[],
  weekends: readonly Pick<RaceWeekend, 'sessions'>[]
) {
  const live: Partial<Record<BdlLeagueKey, number>> = {}
  for (const game of games) {
    const key = game.navigationLeagueKey ?? game.sportsLeagueKey
    if (key && game.status === 'live') live[key] = (live[key] ?? 0) + 1
  }
  for (const weekend of weekends)
    for (const session of weekend.sessions)
      if (session.status === 'live') live.f1 = (live.f1 ?? 0) + 1
  return live
}

export const SPORTS_VIEWS = [
  ['schedule', 'Schedule'],
  ['live', 'Live'],
  ['results', 'Results'],
  ['futures', 'Futures'],
  ['picks', 'My picks'],
] as const

type QueryValue = string | string[] | undefined

export function sportsView(tab: QueryValue, legacySport?: QueryValue) {
  if (tab === 'topic' || tab === 'leaderboards') return tab
  if (!tab && legacySport === 'live') return 'live'
  // "All markets" was renamed Futures: old links keep working.
  if (tab === 'markets') return 'futures'
  return SPORTS_VIEWS.find(([key]) => key === tab)?.[0] ?? 'schedule'
}

/**
 * The league a URL picks: undefined for none (or All leagues), the league for
 * its key, a label or an alias (ufc is MMA), and null for anything else, so an
 * unknown league never silently shows every league.
 */
export function sportsLeague(value: QueryValue) {
  if (value === undefined || value === 'all') return undefined
  return (typeof value === 'string' && leagueForParam(value)) || null
}

export function sportsViewHref(
  sport: SportSelection,
  view: ReturnType<typeof sportsView>,
  league?: QueryValue
) {
  const query = new URLSearchParams()
  if (view !== 'schedule') query.set('tab', view)
  if (Array.isArray(league)) {
    for (const value of league) query.append('league', value)
  } else if (league !== undefined && league !== 'all') {
    query.set('league', league)
  }
  const search = query.toString()
  return sportPath(sport) + (search ? '?' + search : '')
}

/**
 * The leagues a page's league row offers, in one fixed order:
 * - `leagues`: what the API lists for this page;
 * - `lastSeen`: the family's list from an earlier read, shown while a league
 *   loads, and on a single-league page until the API lists the family there;
 * - else `seed`, every sport's leagues with games on (the rail's), so a sport
 *   opened for the first time has its row before its own response;
 * - the page's own league and the one picked, so neither drops off.
 * A single-league page with neither list falls back to the family's leagues
 * that have their own page (Basketball's NBA, WNBA, NCAAB and NCAAW).
 * `hide` takes leagues off the finished row (esports, with All sports'
 * switch off): the lists are read whole, so a hidden league's place isn't
 * filled from an earlier read.
 */
export function leagueRailChoices(
  sport: SportSelection,
  leagues: readonly BdlLeagueKey[],
  active: BdlLeagueKey | null | undefined,
  lastSeen: readonly BdlLeagueKey[] = [],
  /** Every sport's leagues with games on (railLeagues), until the page's own. */
  seed: readonly BdlLeagueKey[] = [],
  hide?: (league: BdlLeagueKey) => boolean
) {
  const family = sportsFamily(sport)
  const own = sportLeague(sport)
  const inScope = (league: BdlLeagueKey) =>
    sport === 'all' || leagueFamily(league) === family
  const listed = leagues.filter(isBdlLeagueKey)
  const seeded = seed.filter((l) => isBdlLeagueKey(l) && inScope(l))
  const fallback =
    lastSeen.length > 0
      ? lastSeen
      : seeded.length > 0
      ? seeded
      : own
      ? familyLeagues(family).filter((l) => leaguePageSport(l))
      : []
  const choices = uniq([
    ...listed,
    // A single-league page whose API lists only its own league (an API
    // from before family lists) shows the family's.
    ...(listed.length === 0 || (own && listed.every((l) => l === own))
      ? fallback
      : []),
    ...(own ? [own] : []),
    ...(active ? [active] : []),
  ]).filter(
    (league) => isBdlLeagueKey(league) && inScope(league) && !hide?.(league)
  )
  return sortBy(choices, (league) => BDL_LEAGUE_KEYS.indexOf(league))
}

/**
 * Whether a page's league list is its family's whole list, worth keeping for
 * the family's other pages: a family's page, All sports, or a single-league
 * page whose API lists more than its own league.
 */
export function isFamilyLeagueList(
  sport: SportSelection,
  leagues: readonly BdlLeagueKey[]
) {
  const own = sportLeague(sport)
  return leagues.length > 0 && (!own || leagues.some((l) => l !== own))
}

/**
 * The sports rail's chips, which never reorder within a visit:
 * - `active`: the sports with official games on, then those with community
 *   markets closing soon, each in the sports list's order;
 * - `shown`: the chips this visit has shown so far. A sport that turns
 *   active later is added after them, never between them.
 * The open sport gets a chip at the end when it has none. `more` is every
 * sport: the rail's, then the rest, in the sports list's order.
 */
export function sportsRailOrder(props: {
  sports: readonly string[]
  active: readonly string[]
  shown: readonly string[] | undefined
  selected: SportSelection
}) {
  const { sports, active, selected } = props
  const before = props.shown ?? []
  const shown = [...before, ...active.filter((key) => !before.includes(key))]
  const rail = shown.filter((key) => sports.includes(key))
  if (
    selected !== 'all' &&
    sports.includes(selected) &&
    !rail.includes(selected)
  )
    rail.push(selected)
  return {
    shown,
    rail,
    more: [...rail, ...sports.filter((key) => !rail.includes(key))],
  }
}

export function matchesGameLeague(
  game: Pick<ScheduleGame, 'sportsLeagueKey' | 'navigationLeagueKey'>,
  league: BdlLeagueKey | null | undefined
) {
  return (
    league === undefined ||
    (league !== null &&
      (game.navigationLeagueKey ?? game.sportsLeagueKey) === league)
  )
}

export function hasSportsResult(
  game: Pick<ScheduleGame, 'isCanceled' | 'isResolved' | 'reportedFinal'>
) {
  return !game.isCanceled && (game.isResolved || game.reportedFinal === true)
}

// /sports?tab=nfl picked a sport before sports had pages; these are the old
// tab values, each a league now.
const LEGACY_TAB_LEAGUES: readonly BdlLeagueKey[] = [
  'nfl',
  'nba',
  'epl',
  'nhl',
  'mlb',
]
// Without the new navigation they open the plain sport.
const LEGACY_TAB_SPORTS = new Map<string, SportSelection>([
  ['nfl', 'nfl'],
  ['nba', 'nba'],
  ['epl', 'soccer'],
  ['nhl', 'nhl'],
  ['mlb', 'mlb'],
])

/**
 * Where a sports URL belongs, or undefined when it's already there. One URL
 * per page and per league:
 * - a family member with no page of its own opens its family's, a sport's
 *   topic slug its key (/sports/formula-1 is /sports/f1), and the path is
 *   lower case;
 * - a league opens its own page (/sports/basketball?league=nba is
 *   /sports/nba) or its family's filtered to it, from All sports too; a
 *   league from another sport, or one that isn't a league, is dropped;
 * - on /sports, the old ?sport= and ?tab=<league> pickers open their page.
 * Every other query value (a referrer, campaign tags, the tab) and the anchor
 * carry over. `segment` is the path's /sports/<segment>, undefined on /sports.
 */
export function sportsRedirect(
  segment: string | undefined,
  asPath: string
): string | undefined {
  const nav = isSportsBdlEnabled()
  const hashAt = asPath.indexOf('#')
  const hash = hashAt < 0 ? '' : asPath.slice(hashAt)
  const current = new URL(
    hashAt < 0 ? asPath : asPath.slice(0, hashAt),
    'http://localhost'
  )
  const params = current.searchParams
  let sport = segment === undefined ? 'all' : sportForSegment(segment)
  if (sport === undefined) return undefined
  const drop = new Set<string>()
  const add: [string, string][] = []

  // The old pickers on /sports: ?sport=nba, ?sport=live and ?tab=nba.
  let pickedLeague: BdlLeagueKey | undefined
  if (segment === undefined) {
    const legacy = params.get('sport')?.toLowerCase()
    if (legacy === 'live') {
      if (nav) {
        drop.add('sport')
        if (!params.has('tab')) add.push(['tab', 'live'])
      }
    } else if (legacy !== undefined) {
      drop.add('sport')
      sport = (legacy !== 'all' && sportForSegment(legacy)) || sport
    }
    const tab = params.get('tab')?.toLowerCase()
    const tabSport = tab === undefined ? undefined : LEGACY_TAB_SPORTS.get(tab)
    if (sport === 'all' && tab && tabSport) {
      drop.add('tab')
      if (nav) pickedLeague = LEGACY_TAB_LEAGUES.find((l) => l === tab)
      else sport = tabSport
    }
  } else if (sport === 'all' && params.has('sport')) {
    // /sports/all?sport=x: /sports/all has already said which.
    drop.add('sport')
  }

  // With the new navigation, a league opens its page (leagueHref's).
  if (nav) {
    const values = params.getAll('league')
    const value = values.length === 0 ? pickedLeague : values[0]
    const parsed =
      values.length > 1 || value === undefined
        ? undefined
        : leagueForParam(value)
    let league: BdlLeagueKey | undefined
    if (
      parsed &&
      (sport === 'all' || leagueFamily(parsed) === sportsFamily(sport))
    ) {
      const own = leaguePageSport(parsed)
      sport = own ?? leagueFamily(parsed)
      league = own ? undefined : parsed
    }
    if (values.length > 0 && !(values.length === 1 && values[0] === league))
      drop.add('league')
    if (league && (values.length === 0 || drop.has('league')))
      add.push(['league', league])
  }

  const target = new URLSearchParams()
  params.forEach((value, name) => {
    if (!drop.has(name)) target.append(name, value)
  })
  for (const [name, value] of add) target.append(name, value)
  const path = sportPath(sport)
  if (add.length === 0 && drop.size === 0 && path === current.pathname)
    return undefined
  const search = target.toString()
  return path + (search ? '?' + search : '') + hash
}
