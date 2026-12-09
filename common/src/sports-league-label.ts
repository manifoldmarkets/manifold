import { isSportsBdlEnabled } from './bdl/rollout'
import {
  BDL_LEAGUES,
  BDL_LEAGUE_KEYS,
  BdlLeagueKey,
  isBdlLeagueKey,
} from './bdl/leagues'
import type { Sports } from './contract'
import { parseBdlEventId } from './sports-ids'
import { providerOf } from './sports-provider'
import {
  leagueHref,
  sportForMarket,
  sportPath,
  SportsIndex,
} from './sports-schedule'
import { ADDITIONAL_SPORTS_FEEDS } from './sports-feeds'
import { parseF1EventId, parseF1TitleEventId } from './f1-markets'
import { parseOddsEventId } from './odds-markets'
import {
  CHAMPIONS_LEAGUE_2026,
  MANIFOLD_SPORTS_USER_IDS,
  PREMIER_LEAGUE_2526,
  WORLD_CUP_2026,
} from './sports'

// The short league label an official game market shows in front of its
// title ("NFL Seahawks at Broncos, Oct 15"), the way a perp shows its ticker.
// It replaces the "[official]" the pipeline used to put in the title.

/** By The Odds API sport key, for markets the Odds API pipeline made. */
const LABEL_BY_ODDS_KEY: Record<string, string> = {
  ...Object.fromEntries(
    ADDITIONAL_SPORTS_FEEDS.map((f) => [f.key, f.shortLabel])
  ),
  americanfootball_nfl: 'NFL',
  americanfootball_nfl_preseason: 'NFL',
  // What the /sports chip calls it.
  americanfootball_ncaaf: 'NCAAF',
  baseball_mlb: 'MLB',
  basketball_nba: 'NBA',
  basketball_wnba: 'WNBA',
  basketball_ncaab: 'NCAAB',
  icehockey_nhl: 'NHL',
  soccer_epl: 'EPL',
  soccer_usa_mls: 'MLS',
  soccer_uefa_champs_league: 'UCL',
  soccer_spain_la_liga: 'LA LIGA',
  soccer_italy_serie_a: 'SERIE A',
  soccer_germany_bundesliga: 'BUNDESLIGA',
  soccer_france_ligue_one: 'LIGUE 1',
}

/**
 * By `sportsLeague`, for the older football-data markets. That pipeline only
 * ran the 2026 World Cup; a later one comes through the Odds API keys above.
 */
const LABEL_BY_LEAGUE: Record<string, string> = {
  [WORLD_CUP_2026.sportsLeague]: 'WC26',
}

/** Exported for the test that keeps it in step with the calendar. */
export const LEAGUE_LABEL_ODDS_KEYS = Object.keys(LABEL_BY_ODDS_KEY)

type SportsTitle = { creatorId: string } & Partial<
  Pick<
    Sports,
    | 'sportsEventId'
    | 'sportsLeague'
    | 'sportsProvider'
    | 'sportsLeagueKey'
    | 'sportsFixture'
  >
>

/** Identity for a public-facing league badge, including markets predating the explicit key. */
export function officialBdlLeagueKey(market: SportsTitle) {
  if (
    market.sportsFixture ||
    !MANIFOLD_SPORTS_USER_IDS.includes(market.creatorId) ||
    providerOf(market) !== 'bdl'
  )
    return undefined
  const event = parseBdlEventId(market.sportsEventId)
  if (
    !event ||
    (market.sportsLeagueKey && event.league !== market.sportsLeagueKey)
  )
    return undefined
  return event.league
}

export function officialBdlLeague(market: SportsTitle) {
  const key = officialBdlLeagueKey(market)
  return key ? BDL_LEAGUES[key] : undefined
}

const leagueByLabel = new Map<string, BdlLeagueKey>()
for (const key of BDL_LEAGUE_KEYS) {
  const { label, shortLabel } = BDL_LEAGUES[key]
  for (const name of [key, label, shortLabel])
    leagueByLabel.set(name.toLowerCase(), key)
}
leagueByLabel.set('wncaab', 'ncaaw')

// Names people and older links use for a league that aren't its key or label.
const LEAGUE_ALIASES = new Map<string, BdlLeagueKey>([
  ['ufc', 'mma'],
  ['cs2', 'cs'],
  ['csgo', 'cs'],
  ['counter-strike', 'cs'],
  ['dota2', 'dota'],
  ['league-of-legends', 'lol'],
  ['formula-1', 'f1'],
  ['formula1', 'f1'],
  ['premier-league', 'epl'],
  ['pl', 'epl'],
  ['champions-league', 'ucl'],
  ['cl', 'ucl'],
  ['la-liga', 'laliga'],
  ['serie-a', 'seriea'],
  ['ligue-1', 'ligue1'],
  ['world-cup', 'fifa/worldcup'],
  ['worldcup', 'fifa/worldcup'],
])

/**
 * The league a `?league=` value names: its key, a label or short label (any
 * case), or an alias (ufc is MMA, cs2 is CS). Undefined for anything else.
 */
export function leagueForParam(value: string): BdlLeagueKey | undefined {
  const name = value.trim().toLowerCase()
  if (isBdlLeagueKey(name)) return name
  return LEAGUE_ALIASES.get(name) ?? leagueByLabel.get(name)
}

export const sportsLeagueForSlug = (slug?: string) =>
  slug === 'college-baseball'
    ? 'cbb'
    : slug && isBdlLeagueKey(slug)
    ? slug
    : undefined

/** Only public topics in the Sports index can identify an older exhibition market. */
export function sportsLeagueTopics(index: SportsIndex) {
  const topics = new Map<string, BdlLeagueKey>()
  for (const sport of index.sports) {
    const key = sportsLeagueForSlug(sport.slug)
    if (key) for (const id of sport.groupIds) topics.set(id, key)
  }
  for (const topic of index.topics) {
    const key = sportsLeagueForSlug(topic.slug)
    if (key) topics.set(topic.id, key)
  }
  return topics
}

const footballDataLeagues = new Map<string, BdlLeagueKey>([
  [CHAMPIONS_LEAGUE_2026.sportsLeague, 'ucl'],
  [PREMIER_LEAGUE_2526.sportsLeague, 'epl'],
  [WORLD_CUP_2026.sportsLeague, 'fifa/worldcup'],
])

/** Identify an official market's league without treating an Odds game as a BDL game. */
export function sportsNavigationLeague(
  market: SportsTitle,
  topicKeys?: readonly (BdlLeagueKey | undefined)[]
): BdlLeagueKey | undefined {
  if (
    !MANIFOLD_SPORTS_USER_IDS.includes(market.creatorId) ||
    market.sportsFixture
  )
    return
  const id = market.sportsEventId
  if (!id) return
  const provider = providerOf(market)
  let key: BdlLeagueKey | undefined
  if (provider === 'odds') {
    const odds = parseOddsEventId(id)
    const label = odds && LABEL_BY_ODDS_KEY[odds.sportKey]
    if (label) key = leagueByLabel.get(label.toLowerCase())
  } else if (provider === 'bdl') {
    key =
      parseF1EventId(id) || parseF1TitleEventId(id)
        ? 'f1'
        : officialBdlLeagueKey(market)
  } else if (
    (provider === 'football-data' && /^fd-[1-9]\d*$/.test(id)) ||
    ((provider === 'legacy' || provider === 'football-data') &&
      /^[1-9]\d*$/.test(id) &&
      market.sportsLeague === WORLD_CUP_2026.sportsLeague)
  ) {
    key = footballDataLeagues.get(market.sportsLeague ?? '')
  } else if (provider === 'legacy' && topicKeys && market.sportsLeagueKey) {
    const distinct = new Set(topicKeys.filter((k) => k !== undefined))
    const label = leagueByLabel.get(
      market.sportsLeague?.trim().toLowerCase() ?? ''
    )
    if (
      distinct.size === 1 &&
      label === market.sportsLeagueKey &&
      distinct.has(label)
    )
      key = label
  }
  return market.sportsLeagueKey && market.sportsLeagueKey !== key
    ? undefined
    : key
}

/**
 * The league label for an official game market, or undefined for anything
 * else. Only markets @ManifoldSports created count: anyone can set the sports
 * fields on a market they make, and the label vouches for the market.
 */
export function getSportsLeagueLabel(
  contract: SportsTitle
): string | undefined {
  if (!MANIFOLD_SPORTS_USER_IDS.includes(contract.creatorId)) return undefined
  const { sportsEventId, sportsLeague } = contract
  if (!sportsEventId) return undefined
  if (!isSportsBdlEnabled()) {
    const odds = parseOddsEventId(sportsEventId)
    if (odds) return LABEL_BY_ODDS_KEY[odds.sportKey]
    // BALLDONTLIE's F1 pipeline: session markets and the season's titles.
    if (parseF1EventId(sportsEventId) || parseF1TitleEventId(sportsEventId))
      return 'F1'
    return sportsLeague ? LABEL_BY_LEAGUE[sportsLeague] : undefined
  }
  if (contract.sportsFixture) return undefined
  const provider = providerOf(contract)
  if (provider === 'bdl') {
    if (parseF1EventId(sportsEventId) || parseF1TitleEventId(sportsEventId))
      return 'F1'
    return officialBdlLeague(contract)?.shortLabel
  }
  if (provider === 'odds') {
    const odds = parseOddsEventId(sportsEventId)
    return odds ? LABEL_BY_ODDS_KEY[odds.sportKey] : undefined
  }
  return provider !== 'fixture' && sportsLeague
    ? LABEL_BY_LEAGUE[sportsLeague]
    : undefined
}

export function sportsLeagueHref(contract: SportsTitle): string {
  if (!isSportsBdlEnabled()) {
    const odds = parseOddsEventId(contract.sportsEventId)
    if (!odds && contract.sportsLeague === WORLD_CUP_2026.sportsLeague)
      return WORLD_CUP_2026.dashboardPath
    const sport = sportForMarket({
      sportsLeague: odds?.sportKey ?? contract.sportsLeague,
    })
    return sport === 'other' ? '/sports' : sportPath(sport)
  }
  const provider = providerOf(contract)
  if (
    (provider === 'football-data' || provider === 'legacy') &&
    contract.sportsLeague === WORLD_CUP_2026.sportsLeague
  )
    return WORLD_CUP_2026.dashboardPath
  // The league's own page or its sport's filtered to it, as the league rows
  // link it.
  const league = sportsNavigationLeague(contract)
  if (league) return leagueHref(league)
  const odds =
    provider === 'odds' ? parseOddsEventId(contract.sportsEventId) : null
  const sport = sportForMarket({
    sportsLeague: odds?.sportKey ?? contract.sportsLeague,
  })
  return sport === 'other' ? '/sports' : sportPath(sport)
}

/** What the old pipeline appended to every game market's title. */
export const LEGACY_OFFICIAL_SUFFIX = ' [official]'
