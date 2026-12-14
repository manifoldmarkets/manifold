import { uniq } from 'lodash'
import type { BdlLeagueKey } from './bdl/leagues'
import { isSportsBdlEnabled } from './bdl/rollout'
import {
  leagueFamily,
  leaguePageSport,
  sportsFamily,
  sportsFamilyForTopic,
  sportsPageKey,
} from './sports-navigation-family'
import type {
  ScheduleScoreFields,
  SportsFinalQualifier,
  SportsGameState,
  SportsScoreboard,
} from './sports-scoreboard'
import { ENV } from 'common/envs/constants'
import { MarketLinkRelation } from 'common/market-links'
import type { RaceChampionship, RaceWeekend } from 'common/race-weekends'
import { DAY_MS, HOUR_MS } from 'common/util/time'

// ─── Sport categories ─────────────────────────────────────────────────────────
//
// The /sports page is organised by sport. The curated sports below map to the
// topics whose markets belong under them and to the `sportsLeague` values that
// the automated Manifold Sports pipelines stamp on game markets. Every other
// subtopic of the Sports topic becomes a sport of its own (see
// buildSportsIndex), so a sport a mod files under Sports shows up on the page
// without a code change.

export type SportKey =
  | 'nfl'
  | 'nba'
  | 'wnba'
  | 'mlb'
  | 'nhl'
  | 'soccer'
  | 'ncaaf'
  | 'ncaab'
  | 'tennis'
  | 'f1'
  | 'mma'
  | 'golf'
  | 'cricket'
  | 'other'
  | 'football'
  | 'basketball'
  | 'wncaab'
  | 'hockey'
  | 'afl'
  | 'nrl'
  | 'handball'
  | 'esports'

/**
 * A sport on the /sports page: a curated `SportKey`, or the slug of a Sports
 * subtopic that has no curated entry ('road-bicycle-racing', 'esports'…).
 */
export type AnySportKey = SportKey | (string & {})

/** What a sports page shows: every sport ('all'), or one. */
export type SportSelection = AnySportKey | 'all'

// A navigation family whose URL isn't its key: Motorsport keeps the key the
// API knows it by ('racing'), and its pages are /sports/motorsport.
const SPORT_SLUGS = new Map<string, string>([['racing', 'motorsport']])

/**
 * The URL segment for a sport: the page it opens (sportsPageKey), so a family
 * member with no page of its own (Motorsports) gets its family's.
 */
export const sportSlug = (sport: SportSelection) => {
  const page = sportsPageKey(sport)
  return SPORT_SLUGS.get(page) ?? page
}

/** The sport a URL segment names: the reverse of `sportSlug`. */
export const sportFromSlug = (slug: string): AnySportKey =>
  Array.from(SPORT_SLUGS).find(([, s]) => s === slug)?.[0] ?? slug

export const sportPath = (sport: SportSelection) =>
  sport === 'all' ? '/sports' : `/sports/${sportSlug(sport)}`

/** A topic's page in the sports pages: under its sport, or under All. */
export const sportTopicPath = (sport: SportSelection, slug: string) =>
  sport === 'f1' && slug === 'f1'
    ? sportPath('f1')
    : `/sports/${sportSlug(sport)}/${slug}`

/**
 * The page a league's links open, on a view (`tab`, Schedule when absent): a
 * single-league sport's own page (/sports/nba), or its family's page filtered
 * to it (/sports/soccer?league=epl).
 */
export function leagueHref(league: BdlLeagueKey, tab?: string) {
  const own = leaguePageSport(league)
  const query = new URLSearchParams()
  if (tab && tab !== 'schedule') query.set('tab', tab)
  if (!own) query.set('league', league)
  const search = query.toString()
  return sportPath(own ?? leagueFamily(league)) + (search ? '?' + search : '')
}

export interface SportCategory {
  key: SportKey
  label: string
  /** Longer label used in headings ("NFL football"). */
  longLabel: string
  emoji: string
  /** Prod topic ids that put a market under this sport, and that new markets get tagged with. */
  groupIds: string[]
  /** Old season topics: still read, so their markets show up, but never tagged onto new ones. */
  archivedGroupIds?: string[]
  /** Topics new markets are also tagged with that don't put a market under this sport. */
  extraTagGroupIds?: string[]
  /** Slug of the main topic, for "see all" links into /browse. Also claims that topic where ids differ (dev). */
  slug?: string
  /** `sportsLeague` values (from the automated pipelines) that map here. */
  leagues: string[]
  /** Whether a game can end in a draw (adds a third "Draw" price chip). */
  hasDraw?: boolean
}

// Prod topic ids. Dev has a single catch-all sports topic (see SPORTS_DEFAULT_GROUP_ID).
export const NBA_TOPIC_ID = 'i0v3cXwuxmO9fpcInVYb'
export const WNBA_TOPIC_ID = 'e5117cba-382d-4eb0-87a9-16e16bad081b'
/** "🏀 Basketball": the parent of the NBA topic, and holds WNBA markets too. */
const BASKETBALL_TOPIC_ID = 'NjkFkdkvRvBHoeMDQ5NB'

export const SPORTS_DEFAULT_GROUP_ID =
  ENV === 'PROD' ? '2hGlgVhIyvVaFyQAREPi' : 'IOffGO7C9c0dfDura9Yn'

/** "⚽ 🏈 Football": the parent of both Soccer and the NFL. */
const FOOTBALL_UMBRELLA_TOPIC_ID = 'Vcf6CYTTSXAiStbKSqQq'

/** "Sports" (slug `sports`): a second, generic Sports topic under the real one. */
const GENERIC_SPORTS_TOPIC_ID = 'd489c4e4-ec93-4473-845d-12537350cfee'

/**
 * Subtopics of Sports that group sports or markets rather than being a sport.
 * Their markets still show under All, and the sports inside them get chips.
 */
const NOT_A_SPORT_TOPIC_IDS = [
  FOOTBALL_UMBRELLA_TOPIC_ID,
  'b3ll9Ch9rdbcrTRAbjUf', // sports-betting
  GENERIC_SPORTS_TOPIC_ID,
]

export const SPORT_CATEGORIES: SportCategory[] = [
  {
    key: 'nfl',
    label: 'NFL',
    longLabel: 'NFL',
    emoji: '🏈',
    groupIds: ['TNQwmbE5p6dnKx2e6Qlp'], // nfl
    // "⚽ 🏈 Football" holds soccer as well, so it can't file a market as NFL.
    extraTagGroupIds: [FOOTBALL_UMBRELLA_TOPIC_ID],
    slug: 'nfl',
    leagues: ['NFL'],
  },
  {
    key: 'nba',
    label: 'NBA',
    longLabel: 'NBA',
    emoji: '🏀',
    groupIds: [NBA_TOPIC_ID, BASKETBALL_TOPIC_ID],
    archivedGroupIds: ['0ac78428-c1bc-4549-aa30-416fa1df36e2'], // nba-20242025-season
    slug: 'nba',
    leagues: ['NBA'],
  },
  {
    // Its own sport: WNBA and NBA cities share team names (Atlanta, Golden
    // State…), so the two can't share a chip.
    key: 'wnba',
    label: 'WNBA',
    longLabel: 'WNBA',
    emoji: '🏀',
    groupIds: [WNBA_TOPIC_ID],
    // Basketball would file a market as NBA, so it's tagged but doesn't claim.
    extraTagGroupIds: [BASKETBALL_TOPIC_ID],
    slug: 'wnba',
    leagues: ['WNBA'],
  },
  {
    key: 'mlb',
    label: 'MLB',
    longLabel: 'MLB',
    emoji: '⚾',
    groupIds: [
      'RFwfANk54JSXOwj4qwsW', // mlb
      '786nRQzgVyUnuUtaLTGW', // baseball
    ],
    slug: 'mlb',
    leagues: ['MLB'],
  },
  {
    key: 'nhl',
    label: 'NHL',
    longLabel: 'NHL',
    emoji: '🏒',
    groupIds: [
      'lccgApXa1l7O5ZH3XfhH', // nhl
      'tYP9jmPPjoX29KfzE4l5', // hockey
    ],
    slug: 'nhl',
    leagues: ['NHL'],
  },
  {
    key: 'soccer',
    label: 'Soccer',
    longLabel: 'Soccer',
    emoji: '⚽',
    groupIds: [
      'ypd6vR44ZzJyN9xykx6e', // soccer
      '5gsW3dPR3ySBRZCodrgm', // premier league
    ],
    archivedGroupIds: ['307ecfd7-be33-485c-884b-75c61d1f51d4'], // premier-league-20242025
    slug: 'soccer',
    leagues: [
      'Soccer',
      'English Premier League',
      'Premier League',
      'FIFA World Cup',
      'UEFA Champions League',
      'La Liga',
      'Bundesliga',
      'Serie A',
      'Ligue 1',
      'MLS',
    ],
    hasDraw: true,
  },
  {
    key: 'ncaaf',
    label: 'NCAAF',
    longLabel: 'College football',
    emoji: '🎓',
    groupIds: ['ky1VPTuxrLXMnHyajZFp'], // college football
    slug: 'college-football',
    leagues: ['NCAAF', 'NCAA Football', 'College Football'],
  },
  {
    key: 'ncaab',
    label: 'NCAAB',
    longLabel: 'College basketball',
    emoji: '🏫',
    groupIds: ['beeb69e0-b36f-451a-80e1-e059df456bb1'], // college basketball
    slug: 'college-basketball',
    leagues: ['NCAAB', 'NCAA Basketball'],
  },
  {
    key: 'tennis',
    label: 'Tennis',
    longLabel: 'Tennis',
    emoji: '🎾',
    groupIds: ['1mvN9vIVIopcWiAsXhzp'],
    slug: 'tennis',
    leagues: ['ATP', 'WTA', 'Tennis'],
  },
  {
    key: 'f1',
    label: 'F1',
    longLabel: 'Formula 1',
    emoji: '🏎️',
    groupIds: ['OyHBKJOz9YaGkDctpwuY'],
    slug: 'formula-1',
    leagues: ['Formula 1', 'F1'],
  },
  {
    // Boxing, sumo and the rest of Combat Sports get a chip from that topic.
    key: 'mma',
    label: 'MMA',
    longLabel: 'MMA',
    emoji: '🥊',
    groupIds: [
      'VAI9srd7zaNEvJ1iYLO1', // mma
      'oQEmR7LpGHSDsM2Ua87u', // ufc
    ],
    slug: 'mma',
    leagues: ['UFC', 'MMA'],
  },
  {
    key: 'golf',
    label: 'Golf',
    longLabel: 'Golf',
    emoji: '⛳',
    groupIds: ['NxkKZhLxyZglOcGxX6zn'],
    slug: 'golf',
    leagues: ['PGA', 'Golf'],
  },
  {
    key: 'cricket',
    label: 'Cricket',
    longLabel: 'Cricket',
    emoji: '🏏',
    groupIds: ['LcPYoqxSRdeQMms4lR3g'],
    slug: 'cricket',
    leagues: ['Cricket', 'IPL'],
  },
  {
    key: 'football',
    label: 'Football',
    longLabel: 'Football',
    emoji: '🏈',
    groupIds: ['ce506ff3-38db-4709-83ce-b40797d884e4'],
    slug: 'american-football',
    leagues: ['Football'],
  },
  {
    // Basketball's community topic remains owned by NBA. This category
    // covers other provider leagues and appears when it has games.
    key: 'basketball',
    label: 'Basketball',
    longLabel: 'Basketball',
    emoji: '🏀',
    groupIds: [],
    extraTagGroupIds: [BASKETBALL_TOPIC_ID],
    leagues: ['Basketball'],
  },
  {
    key: 'wncaab',
    label: 'WNCAAB',
    longLabel: 'WNCAAB',
    emoji: '🏀',
    groupIds: ['23ac7b3c-a185-4340-8ba9-d9399e4929f0'],
    slug: 'womens-ncaa-basketball',
    leagues: ['WNCAAB'],
  },
  {
    key: 'hockey',
    label: 'Ice Hockey',
    longLabel: 'Ice Hockey',
    emoji: '🏒',
    groupIds: ['68ee6874-3058-4c8f-ae72-5b8a764c8741'],
    slug: 'ice-hockey',
    leagues: ['Ice Hockey'],
  },
  {
    key: 'afl',
    label: 'AFL',
    longLabel: 'AFL',
    emoji: '🏉',
    groupIds: ['0afc8d1a-871b-40da-a4e2-8acb2dbd25bd'],
    slug: 'afl',
    leagues: ['AFL'],
  },
  {
    key: 'nrl',
    label: 'NRL',
    longLabel: 'NRL',
    emoji: '🏉',
    groupIds: ['ab71806e-a3c9-456d-884a-929ae13f109e'],
    slug: 'nrl',
    leagues: ['NRL'],
  },
  {
    key: 'handball',
    label: 'Handball',
    longLabel: 'Handball',
    emoji: '🤾',
    groupIds: ['8R4AyMGqOTrSAN4n4rNL'],
    slug: 'handball',
    leagues: ['Handball'],
  },
]

export const SPORT_BY_KEY: Record<string, SportCategory> = Object.fromEntries(
  SPORT_CATEGORIES.map((s) => [s.key, s])
)

const LEAGUE_TO_SPORT: Record<string, SportKey> = Object.fromEntries(
  SPORT_CATEGORIES.flatMap((s) =>
    s.leagues.map((l) => [l.toLowerCase(), s.key] as const)
  )
)

// The college and WNBA topics sit next to the generic "basketball" /
// "football" topics that the NBA and NFL claim, so a market tagged with both
// has to resolve to the narrower sport whatever order its topic ids come back in.
const NARROW_SPORTS: SportKey[] = ['ncaaf', 'ncaab', 'wnba']
const SPORT_LOOKUP_ORDER: SportKey[] = [
  ...NARROW_SPORTS,
  ...SPORT_CATEGORIES.map((s) => s.key).filter(
    (k) => !NARROW_SPORTS.includes(k)
  ),
]

/** Every topic id that puts a market on the sports page. */
const readGroupIds = (s: SportCategory) => [
  ...s.groupIds,
  ...(s.archivedGroupIds ?? []),
]

const ALL_SPORTS_GROUP_IDS = [
  SPORTS_DEFAULT_GROUP_ID,
  ...SPORT_CATEGORIES.flatMap(readGroupIds),
]

// The Odds API names leagues `<sport>_<league>` (americanfootball_nfl,
// soccer_epl, basketball_ncaab). A pipeline can store that key as
// `sportsLeague` as is; the first matching prefix wins.
const ODDS_API_KEY_PREFIXES: [string, SportKey][] = [
  ['americanfootball_nfl', 'nfl'],
  ['americanfootball_ncaaf', 'ncaaf'],
  ['basketball_ncaab', 'ncaab'],
  ['basketball_wncaab', 'wncaab'],
  ['basketball_nba', 'nba'],
  ['basketball_wnba', 'wnba'],
  ['basketball_', 'basketball'],
  ['americanfootball_', 'football'],
  ['aussierules_', 'afl'],
  ['rugbyleague_', 'nrl'],
  ['handball_', 'handball'],
  ['baseball_', 'mlb'],
  ['icehockey_nhl', 'nhl'],
  ['icehockey_', 'hockey'],
  ['soccer_', 'soccer'],
  ['tennis_', 'tennis'],
  ['mma_', 'mma'],
  ['golf_', 'golf'],
  ['cricket_', 'cricket'],
]

/**
 * Map a market's `sportsLeague` / topic ids to a sport. With an index (from
 * buildSportsIndex) any topic under Sports counts; without one, only the
 * curated sports' own topics do.
 */
export function sportForMarket(
  props: {
    sportsLeague?: string | null
    groupIds?: readonly string[] | null
  },
  index?: SportsIndex
): AnySportKey {
  const { sportsLeague, groupIds } = props
  if (sportsLeague) {
    const league = sportsLeague.toLowerCase()
    const direct = LEAGUE_TO_SPORT[league]
    if (direct) return direct
    const prefixed = ODDS_API_KEY_PREFIXES.find(([p]) => league.startsWith(p))
    if (prefixed) return prefixed[1]
  }
  if (index) {
    // A market can sit in several sports' topics; the curated ones win (in
    // lookup order, so college beats pro), then the bigger topic.
    let best: AnySportKey = 'other'
    let bestRank = Infinity
    for (const id of groupIds ?? []) {
      const sport = index.sportByTopicId[id]
      const rank =
        sport === undefined ? Infinity : index.rank[sport] ?? Infinity
      if (rank < bestRank) {
        best = sport
        bestRank = rank
      }
    }
    return best
  }
  const ids = new Set(groupIds ?? [])
  if (ids.size > 0) {
    for (const key of SPORT_LOOKUP_ORDER) {
      const cat = SPORT_BY_KEY[key]
      if (cat && readGroupIds(cat).some((g) => ids.has(g))) return key
    }
  }
  return 'other'
}

/** Topic ids to search for a sport (or all sports). Falls back to the dev catch-all topic. */
export function sportGroupIds(sport: SportKey | 'all'): string[] {
  if (sport !== 'all' && SPORT_BY_KEY[sport]?.groupIds.length === 0) return []
  if (ENV !== 'PROD') return [SPORTS_DEFAULT_GROUP_ID]
  if (sport === 'all') return ALL_SPORTS_GROUP_IDS
  const cat = SPORT_BY_KEY[sport]
  const ids = cat ? readGroupIds(cat) : []
  return ids.length > 0 ? ids : [SPORTS_DEFAULT_GROUP_ID]
}

/** Topic ids to put on a market a pipeline creates for a sport: the current topics only, plus Sports. */
export function sportTagIds(sport: SportKey): string[] {
  if (ENV !== 'PROD') return [SPORTS_DEFAULT_GROUP_ID]
  const cat = SPORT_BY_KEY[sport]
  return [
    SPORTS_DEFAULT_GROUP_ID,
    ...(cat?.groupIds ?? []),
    ...(cat?.extraTagGroupIds ?? []),
  ]
}

// ─── Sports from the topic tree ───────────────────────────────────────────────

/** A public topic somewhere under Sports. */
export interface SportsTopic {
  id: string
  slug: string
  name: string
  totalMembers: number
}

export interface SportsTopicLink {
  parentId: string
  childId: string
}

/** What the page needs to show a sport and search for its markets. */
export interface SportInfo {
  key: AnySportKey
  label: string
  longLabel: string
  emoji: string
  /** Topics to search for the sport's markets (the search adds their direct subtopics). */
  groupIds: string[]
  /** Main topic, for "see all" links into /browse. */
  slug?: string
}

/**
 * A topic under Sports that isn't a sport's main topic: a league, a season,
 * a side topic (Super Bowl, NFL Draft), or a topic that groups sports
 * (Basketball, Sports Betting). It has a page in the sports pages too.
 */
export interface SportsSubtopic {
  id: string
  slug: string
  /** The name without its leading emoji. */
  label: string
  /** The name's leading emoji, when it has one. */
  emoji?: string
  /**
   * The sport it opens under: the one its markets file under, or 'all' for a
   * topic that groups sports (one that holds a sport's main topic, or one of
   * the Football / Sports Betting kind).
   */
  sport: SportSelection
  /** It and every topic under it: what its page and leaderboard cover. */
  groupIds: string[]
  totalMembers: number
}

export interface SportsIndex {
  /** Every sport: the curated ones, then one per other Sports subtopic, biggest first. */
  sports: SportInfo[]
  /** Every other topic under Sports, biggest first. */
  topics: SportsSubtopic[]
  /** Topic id → the sport whose markets it holds. */
  sportByTopicId: Record<string, AnySportKey>
  /** When a market sits in several sports' topics, the lowest rank wins. */
  rank: Record<string, number>
  /** Every topic that puts a market on the sports page. */
  allGroupIds: string[]
}

// Most topic names start with an emoji; these don't.
const TOPIC_SPORT_EMOJI: Record<string, string> = {
  esports: '🎮',
  motorsports: '🏁',
  'combat-sports': '🥊',
  volleyball: '🏐',
  athletics: '🏃',
  rugby: '🏉',
  afl: '🏉',
  'horse-racing': '🏇',
  swimming: '🏊',
  fencing: '🤺',
  pickleball: '🏓',
  'rock-climbing': '🧗',
  'ice-hockey': '🏒',
}
const DEFAULT_SPORT_EMOJI = '🏅'
const LEADING_EMOJI_RE =
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\u200d|\ufe0f|\s)+/u

/** "🚲  Cycling" → 🚲 and "Cycling"; "pickleball" → "Pickleball". */
export function splitTopicName(
  name: string,
  slug: string
): { emoji: string; label: string } {
  const lead = name.match(LEADING_EMOJI_RE)?.[0] ?? ''
  const label = name.slice(lead.length).trim() || name.trim()
  return {
    emoji:
      lead.replace(/\s+/g, '') ||
      TOPIC_SPORT_EMOJI[slug] ||
      DEFAULT_SPORT_EMOJI,
    label: label.charAt(0).toUpperCase() + label.slice(1),
  }
}

const curatedInfo = (cat: SportCategory, groupIds: string[]): SportInfo => ({
  key: cat.key,
  label: cat.label,
  longLabel: cat.longLabel,
  emoji: cat.emoji,
  groupIds,
  slug: cat.slug,
})

/** The curated sports alone, for before the full list has loaded. */
export const CURATED_SPORTS: SportInfo[] = SPORT_CATEGORIES.map((cat) =>
  curatedInfo(cat, sportGroupIds(cat.key))
)

/** What a sport key (or 'all' / 'live') looks like in a URL or request. */
export const SPORT_KEY_RE = /^[a-z0-9_-]{1,100}$/

// A topic sport's key is its slug, unless that is already taken, including
// by a family with its own URL: its key ('racing') and URL ('motorsport').
const RESERVED_SPORT_KEYS = new Set<string>([
  'all',
  'live',
  'other',
  ...SPORT_CATEGORIES.map((s) => s.key),
  ...Array.from(SPORT_SLUGS.keys()),
  ...Array.from(SPORT_SLUGS.values()),
])

/**
 * Every sport on the page and the topics that file markets under each: the
 * curated sports claim their own topics, every other subtopic of Sports is a
 * sport of its own, and each topic further down belongs to the nearest sport
 * above it.
 */
export function buildSportsIndex(
  topics: readonly SportsTopic[],
  links: readonly SportsTopicLink[],
  rootId = SPORTS_DEFAULT_GROUP_ID
): SportsIndex {
  const topicById = new Map(topics.map((t) => [t.id, t]))
  const children = new Map<string, string[]>()
  for (const { parentId, childId } of links) {
    const list = children.get(parentId)
    if (list) list.push(childId)
    else children.set(parentId, [childId])
  }
  const notASport = new Set(NOT_A_SPORT_TOPIC_IDS)
  const sportByTopicId: Record<string, AnySportKey> = {}
  const rootIds = new Map<AnySportKey, string[]>()
  const addRoot = (sport: AnySportKey, id: string) => {
    sportByTopicId[id] = sport
    rootIds.set(sport, [...(rootIds.get(sport) ?? []), id])
  }

  // Curated sports claim their topics by id or, where ids differ (dev), by
  // the main topic's slug.
  for (const key of SPORT_LOOKUP_ORDER) {
    for (const id of readGroupIds(SPORT_BY_KEY[key])) {
      if (!(id in sportByTopicId)) addRoot(key, id)
    }
  }
  for (const t of topics) {
    const cat = SPORT_CATEGORIES.find((c) => c.slug === t.slug)
    if (cat && !(t.id in sportByTopicId)) addRoot(cat.key, t.id)
  }

  // The other sports are the subtopics of Sports, looking through the topics
  // that group sports rather than being one.
  const candidates: SportsTopic[] = []
  const seen = new Set([rootId])
  const collect = (id: string) => {
    for (const child of children.get(id) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      const topic = topicById.get(child)
      if (notASport.has(child)) collect(child)
      else if (topic) candidates.push(topic)
    }
  }
  collect(rootId)

  // A subtopic that also sits inside another sport (Women's Cycling in
  // Cycling, Sumo in Combat Sports) belongs to that sport instead.
  const inASport = new Set<string>()
  const markSubtree = (id: string) => {
    const stack = [...(children.get(id) ?? [])]
    while (stack.length > 0) {
      const next = stack.pop() as string
      if (inASport.has(next) || next === rootId) continue
      inASport.add(next)
      stack.push(...(children.get(next) ?? []))
    }
  }
  for (const id of Object.keys(sportByTopicId)) markSubtree(id)
  const topicSports: { key: string; topic: SportsTopic }[] = []
  for (const topic of [...candidates].sort(
    (a, b) => b.totalMembers - a.totalMembers
  )) {
    if (topic.id in sportByTopicId || inASport.has(topic.id)) continue
    const slug = topic.slug.toLowerCase()
    const key =
      SPORT_KEY_RE.test(slug) && !RESERVED_SPORT_KEYS.has(slug)
        ? slug
        : `topic-${topic.id.toLowerCase()}`
    addRoot(key, topic.id)
    topicSports.push({ key, topic })
    markSubtree(topic.id)
  }

  // Each topic further down files its markets under the nearest sport above.
  const queue = [...rootIds.values()].flat()
  for (let i = 0; i < queue.length; i++) {
    const sport = sportByTopicId[queue[i]]
    for (const child of children.get(queue[i]) ?? []) {
      if (child in sportByTopicId || notASport.has(child)) continue
      sportByTopicId[child] = sport
      queue.push(child)
    }
  }

  const rank: Record<string, number> = {}
  SPORT_LOOKUP_ORDER.forEach((key, i) => (rank[key] = i))
  topicSports.forEach(
    ({ key }, i) => (rank[key] = SPORT_LOOKUP_ORDER.length + i)
  )

  const sports: SportInfo[] = [
    ...SPORT_CATEGORIES.map((cat) => {
      // Prod ids are real topics even before they're linked under Sports.
      const ids = (rootIds.get(cat.key) ?? []).filter(
        (id) => ENV === 'PROD' || topicById.has(id)
      )
      return curatedInfo(
        cat,
        ids.length > 0 || cat.groupIds.length === 0
          ? ids
          : [SPORTS_DEFAULT_GROUP_ID]
      )
    }),
    ...topicSports.map(({ key, topic }) => {
      const { emoji, label } = splitTopicName(topic.name, topic.slug)
      return {
        key,
        label,
        longLabel: label,
        emoji,
        groupIds: [topic.id],
        slug: topic.slug,
      }
    }),
  ]

  // Every other topic opens under the sport it files markets under, or under
  // All when it groups sports: it holds a sport's main topic (Basketball holds
  // the NBA's), or it's one the sports are looked for through (Football).
  const mainSlugs = new Set(sports.flatMap((s) => (s.slug ? [s.slug] : [])))
  const mainIds = new Set(
    topics.filter((t) => mainSlugs.has(t.slug)).map((t) => t.id)
  )
  const subtree = (id: string) => {
    const ids = [id]
    const inTree = new Set(ids)
    for (let i = 0; i < ids.length; i++) {
      for (const child of children.get(ids[i]) ?? []) {
        if (inTree.has(child) || child === rootId) continue
        inTree.add(child)
        ids.push(child)
      }
    }
    return ids
  }
  const subtopics = topics
    .filter(
      (t) =>
        !mainIds.has(t.id) &&
        t.id !== rootId &&
        t.id !== GENERIC_SPORTS_TOPIC_ID
    )
    .sort(
      (a, b) => b.totalMembers - a.totalMembers || a.slug.localeCompare(b.slug)
    )
    .map((t): SportsSubtopic => {
      const groupIds = subtree(t.id)
      const groupsSports =
        notASport.has(t.id) || groupIds.some((id) => mainIds.has(id))
      const emoji = t.name.match(LEADING_EMOJI_RE)?.[0].replace(/\s+/g, '')
      return {
        id: t.id,
        slug: t.slug,
        label: splitTopicName(t.name, t.slug).label,
        ...(emoji ? { emoji } : {}),
        sport: groupsSports ? 'all' : sportByTopicId[t.id] ?? 'all',
        groupIds,
        totalMembers: t.totalMembers,
      }
    })

  return {
    sports,
    topics: subtopics,
    sportByTopicId,
    rank,
    allGroupIds: uniq([
      rootId,
      ...ALL_SPORTS_GROUP_IDS,
      ...topics.map((t) => t.id),
    ]),
  }
}

/**
 * Where a topic opens on the sports pages: /sports for Sports itself (and its
 * generic duplicate), a sport's page for that sport's main topic, and its own
 * page under its sport for every other topic under Sports. Undefined for a
 * topic that isn't under Sports, which keeps its topic page.
 */
export function sportsPathForTopic(
  topic: { id: string; slug: string },
  index: {
    sports: readonly (Pick<SportInfo, 'key' | 'slug'> &
      Partial<Pick<SportInfo, 'groupIds'>>)[]
    /** Absent from an API that predates it: only sports' topics move then. */
    topics?: readonly Pick<SportsSubtopic, 'id' | 'sport'>[]
  }
): string | undefined {
  if (
    topic.id === SPORTS_DEFAULT_GROUP_ID ||
    topic.id === GENERIC_SPORTS_TOPIC_ID
  )
    return sportPath('all')
  // A family's own topic (Basketball) opens the family's page.
  const family = sportsFamilyForTopic(topic.slug)
  if (family) return sportPath(family)
  const sport = index.sports.find(
    (s) => s.key !== 'other' && s.slug === topic.slug
  )
  if (sport) return sportPath(sport.key)
  const sub = index.topics?.find((t) => t.id === topic.id)
  if (!sub) return undefined
  // A topic that groups sports opens under All, unless the sports whose
  // markets it holds are all one family's (Hockey holds the NHL's): then that
  // family's page, which lists its markets.
  if (sub.sport === 'all' && isSportsBdlEnabled()) {
    const families = uniq(
      index.sports
        .filter((s) => s.key !== 'other' && s.groupIds?.includes(topic.id))
        .map((s) => sportsFamily(s.key))
    )
    if (families.length === 1) return sportPath(families[0])
  }
  return sportTopicPath(sub.sport, topic.slug)
}

/**
 * The sport a /sports/<segment> URL names, before redirecting it to its page:
 * a family's URL ('motorsport' is 'racing'), or a sport's main topic slug
 * ('formula-1' is F1's), or the key itself. With the new navigation off, a
 * family key no plain sport has is its main member (sportsPageKey). Undefined
 * for a segment no sport key could be.
 */
export function sportForSegment(segment: string): SportSelection | undefined {
  const slug = segment.toLowerCase()
  if (!SPORT_KEY_RE.test(slug)) return undefined
  const key =
    SPORT_CATEGORIES.find((c) => c.slug === slug && c.key !== slug)?.key ??
    sportFromSlug(slug)
  return isSportsBdlEnabled() ? key : sportsPageKey(key)
}

// ─── Kickoff time ─────────────────────────────────────────────────────────────

/**
 * `sportsStartTimestamp` is written by two pipelines with different formats:
 * football-data.org gives a full ISO string with a Z suffix, TheSportsDB gives
 * a naive UTC timestamp with no suffix. Both are UTC.
 */
export function parseSportsStart(ts: string | null | undefined): number | null {
  if (!ts) return null
  const trimmed = ts.trim()
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
  const ms = Date.parse(hasZone ? trimmed : `${trimmed}Z`)
  return Number.isFinite(ms) ? ms : null
}

// ─── Team names ───────────────────────────────────────────────────────────────

const REGIONAL_INDICATOR_MIN = 0x1f1e6
const REGIONAL_INDICATOR_MAX = 0x1f1ff

/** Split "🇧🇷 Brazil" into its flag emoji and plain name. */
export function splitFlag(text: string): { flag: string; name: string } {
  const chars = [...text.trim()]
  const isRI = (c?: string) => {
    const cp = c?.codePointAt(0)
    return (
      cp !== undefined &&
      cp >= REGIONAL_INDICATOR_MIN &&
      cp <= REGIONAL_INDICATOR_MAX
    )
  }
  if (isRI(chars[0]) && isRI(chars[1])) {
    const flag = chars[0] + chars[1]
    return { flag, name: chars.slice(2).join('').trim() }
  }
  return { flag: '', name: text.trim() }
}

// Trailing words that are too generic to identify a team on their own
// ("Manchester United" → "united" would match "Newcastle United").
const GENERIC_TEAM_WORDS = new Set([
  'united',
  'city',
  'fc',
  'cf',
  'sc',
  'afc',
  'town',
  'athletic',
  'atletico',
  'atlético',
  'wanderers',
  'rovers',
  'albion',
  'state',
  'county',
  'real',
  'inter',
  'club',
  'de',
  'del',
  'la',
  'los',
  'las',
  'el',
  'the',
  'team',
  'hotspur',
  'madrid',
  'milan',
  'milano',
  'münchen',
  'munich',
  'fútbol',
  'futbol',
  'bulls',
  'tide',
  'korea',
  'ireland',
  'guinea',
  'congo',
  'sudan',
  'villa',
  'palace',
  'forest',
  'park',
  'sporting',
  'dynamo',
  'olympic',
  'olympique',
  'sd',
  'ac',
  'as',
  'ss',
  'us',
])

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A short form of a team name for narrow layouts: "Kansas City Chiefs" →
 * "Chiefs", but "Manchester United" stays (its last word is generic).
 */
export function teamDisplayName(name: string, maxLength = 14): string {
  const plain = splitFlag(name).name.trim()
  if (plain.length <= maxLength) return plain
  // "Bosnia and Herzegovina", "Republic of Ireland": the last word misleads.
  if (/\s(and|of|&|de|del|di|da|do|e)\s/i.test(plain)) return plain
  const words = plain.split(/\s+/)
  if (words.length >= 2) {
    const last = words[words.length - 1]
    if (!GENERIC_TEAM_WORDS.has(last.toLowerCase()) && last.length >= 4) {
      return last
    }
  }
  return plain
}

// Dates carry the signs and slashes of a handicap: "[2026-09-13]" is not "-9".
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g
const stripDates = (s: string) => s.replace(DATE_RE, ' ')

const GAME_LINE_RE =
  /\b(spread|handicap|cover|total|over\/under|o\/u|first half|1st half|second half|2nd half|half[- ]time|halftime|both teams to score|btts|margin|exact score|correct score|overtime|extra time|go to ot)\b|(?:^|[\s(])[+-]\d+(\.5)?\b/i
const PLAYER_STAT_RE =
  /\b(yards|yds|rebounds|assists|strikeouts|receptions|completions|passing|rushing|receiving|three-pointers|threes|3-pointers|saves|tackles|sacks|double-double|triple-double)\b/i
const PROP_RE =
  /\b(yards|yds|points|pts|rebounds|assists|touchdown|touchdowns|td|tds|goal|goals|score first|first (basket|goal|touchdown|to score)|anytime|hits|strikeouts|home run|hr|shots|saves|corners|cards|clean sheet|hat[- ]trick|mvp|player of the match|man of the match|interception|sack|three-pointers|threes|3-pointers|double-double|triple-double)\b/i

// ─── Draw answers ─────────────────────────────────────────────────────────────

const stripEmoji = (s: string) =>
  s.replace(/\p{Extended_Pictographic}|\p{Regional_Indicator}|️/gu, '').trim()

const DRAW_ANSWERS = new Set(['draw', 'tie', 'draw/tie', 'tie/draw'])

export function isDrawAnswer(text: string): boolean {
  return DRAW_ANSWERS.has(stripEmoji(text).toLowerCase())
}

/**
 * Names under which a team is likely to be mentioned in a user-written
 * question: the full name, the nickname (last word: "Chiefs"), the city/first
 * words ("Kansas City") and the abbreviation ("KC"). Each alias is matched as a
 * whole word; short abbreviations must appear in upper case in the question.
 */
export function teamAliases(
  name: string,
  shortText?: string | null
): { alias: string; caseSensitive: boolean }[] {
  const plain = splitFlag(name).name.replace(/\s+/g, ' ').trim()
  const out: { alias: string; caseSensitive: boolean }[] = []
  const push = (alias: string, caseSensitive = false) => {
    const a = alias.trim()
    if (!a) return
    if (out.some((o) => o.alias.toLowerCase() === a.toLowerCase())) return
    out.push({ alias: a, caseSensitive })
  }
  push(plain)
  const words = plain.split(' ')
  if (words.length >= 2) {
    const last = words[words.length - 1]
    const lastOk =
      !GENERIC_TEAM_WORDS.has(last.toLowerCase()) && last.length >= 4
    if (lastOk) push(last)
    // Two-word nicknames when the last word alone is too short or generic:
    // "Boston Red Sox" → "Red Sox", "Chicago White Sox" → "White Sox".
    if (words.length >= 3) {
      const lastTwo = words.slice(-2).join(' ')
      const penult = words[words.length - 2]
      if (
        !lastOk &&
        !GENERIC_TEAM_WORDS.has(penult.toLowerCase()) &&
        lastTwo.length >= 6
      ) {
        push(lastTwo)
      }
    }
    // No bare city alias: "Los Angeles" or "New York" alone would tie a
    // market to every team in town.
  }
  if (shortText) {
    const short = splitFlag(shortText).name.trim()
    // Two-letter codes (LA, NO, NE, SF…) are everyday words in capitals too,
    // so only three- and four-letter codes count as aliases, unless the code
    // is literally the team's name (a community market whose answer is "LA").
    if (short.length >= 3 && short.length <= 4 && /^[A-Z]+$/.test(short)) {
      push(short, true)
    } else if (short.length === 2 && short === plain) {
      push(short, true)
    } else if (short.length >= 4) {
      push(short)
    }
  }
  return out
}

/** Whole-word matchers for one team's aliases, compiled once and reused. */
export interface TeamMatcher {
  /** Lower-cased aliases for a cheap substring pre-check. */
  needles: string[]
  regexes: RegExp[]
}

function compileTeamMatcher(
  aliases: { alias: string; caseSensitive: boolean }[]
): TeamMatcher {
  return {
    needles: aliases.map((a) => a.alias.toLowerCase()),
    regexes: aliases.map(
      ({ alias, caseSensitive }) =>
        new RegExp(
          // A ticker-style prefix ($KC, #LA, @NE) is not a team mention.
          `(^|[^\\p{L}\\p{N}#$@])${escapeRegex(alias)}(?=$|[^\\p{L}\\p{N}])`,
          caseSensitive ? 'u' : 'iu'
        )
    ),
  }
}

function matcherMentions(
  question: string,
  matcher: TeamMatcher,
  questionLower = question.toLowerCase()
): boolean {
  if (!matcher.needles.some((n) => questionLower.includes(n))) return false
  return matcher.regexes.some((re) => re.test(question))
}

export function mentionsTeam(
  question: string,
  aliases: { alias: string; caseSensitive: boolean }[]
): boolean {
  return matcherMentions(question, compileTeamMatcher(aliases))
}

// ─── Related-market grouping ──────────────────────────────────────────────────
//
// A "game" is a market created by one of the automated pipelines (it carries a
// sportsEventId). Its related markets — props, totals, spreads, "will X score",
// community side-bets — are found by:
//   1. sharing the sportsEventId (an official prop from the pipeline), or
//   2. mentioning both teams, closing within a couple of weeks of kickoff, or
//   3. mentioning one team, closing within ~a day of kickoff.

export interface GameForMatching {
  id: string
  sport: AnySportKey
  sportsEventId: string
  startTime: number
  home: { name: string; shortText?: string | null }
  away: { name: string; shortText?: string | null }
}

export interface RelatedCandidate {
  id: string
  question: string
  /** Lower-cased question, precomputed by the caller when matching many games. */
  questionLower?: string
  closeTime: number | null
  sportsEventId?: string | null
  /** `sportsMarketType` stamped by a pipeline: moneyline, spread, total, prop. */
  marketType?: string | null
  /** Sport inferred from the candidate's topics; 'other' when unknown. */
  sport: AnySportKey
  importanceScore: number
}

// 'linked': the market's creator linked it to the game (common/market-links).
// 'event': it names an F1 session's Grand Prix (common/race-weekends).
export type RelatedMatchKind =
  | 'linked'
  | 'official'
  | 'both-teams'
  | 'one-team'
  | 'event'

/**
 * How a related market is shown under its game:
 *  - game-lines: spreads, totals, halves — the sportsbook "main lines"
 *  - props: player / team / event props ("first to score", "300+ yards")
 *  - community: anything else people made about the matchup
 */
export type RelatedGroup = 'game-lines' | 'props' | 'community'

export interface RelatedMatch {
  id: string
  kind: RelatedMatchKind
  group: RelatedGroup
  score: number
}

const GROUP_BY_MARKET_TYPE: Record<string, RelatedGroup> = {
  moneyline: 'game-lines',
  spread: 'game-lines',
  total: 'game-lines',
  prop: 'props',
  // A field event's main markets: the session winner and the podium.
  winner: 'game-lines',
  podium: 'game-lines',
}

export function relatedGroupFor(props: {
  question: string
  kind: RelatedMatchKind
  marketType?: string | null
}): RelatedGroup {
  const { question, kind, marketType } = props
  // A pipeline that stamps the type is exact; the regexes below are the guess.
  const stamped = marketType && GROUP_BY_MARKET_TYPE[marketType.toLowerCase()]
  if (stamped) return stamped
  // A player stat with a number ("300+ yards", "27.5 points") is a prop even
  // though it carries a line; team/game numbers are lines.
  const q = stripDates(question)
  if (PLAYER_STAT_RE.test(q)) return 'props'
  if (GAME_LINE_RE.test(q)) return 'game-lines'
  if (PROP_RE.test(q)) return 'props'
  // An official market we can't classify is still a prop from the pipeline.
  return kind === 'official' ? 'props' : 'community'
}

const GROUP_BY_LINK_RELATION: Record<MarketLinkRelation, RelatedGroup> = {
  line: 'game-lines',
  prop: 'props',
  related: 'community',
}

/** Where a market linked to a game goes: its creator said what it is. */
export const relatedGroupForLink = (relation: MarketLinkRelation) =>
  GROUP_BY_LINK_RELATION[relation]

/** Compact reference shipped with the schedule; the contract is fetched on expand. */
export interface RelatedRef {
  id: string
  group: RelatedGroup
  kind: RelatedMatchKind
}

const BOTH_TEAMS_BEFORE_MS = 21 * DAY_MS
const BOTH_TEAMS_AFTER_MS = 3 * DAY_MS
const ONE_TEAM_BEFORE_MS = 12 * HOUR_MS
const ONE_TEAM_AFTER_MS = 36 * HOUR_MS

export interface GameMatchers {
  home: TeamMatcher
  away: TeamMatcher
}

function compileGameMatchers(game: GameForMatching): GameMatchers {
  return {
    home: compileTeamMatcher(teamAliases(game.home.name, game.home.shortText)),
    away: compileTeamMatcher(teamAliases(game.away.name, game.away.shortText)),
  }
}

export function matchRelatedMarket(
  game: GameForMatching,
  candidate: RelatedCandidate,
  matchers: GameMatchers = compileGameMatchers(game)
): RelatedMatch | null {
  if (candidate.id === game.id) return null
  const withGroup = (kind: RelatedMatchKind, score: number): RelatedMatch => ({
    id: candidate.id,
    kind,
    group: relatedGroupFor({
      question: candidate.question,
      kind,
      marketType: candidate.marketType,
    }),
    score,
  })
  if (candidate.sportsEventId) {
    return game.sportsEventId && candidate.sportsEventId === game.sportsEventId
      ? withGroup('official', 3)
      : null
  }
  // Nicknames are shared across sports (Giants, Jets, Rangers, Cardinals…), so
  // a candidate that clearly belongs to a different sport never matches.
  if (candidate.sport !== 'other' && candidate.sport !== game.sport) return null

  const closeTime = candidate.closeTime ?? Infinity
  const delta = closeTime - game.startTime
  const questionLower =
    candidate.questionLower ?? candidate.question.toLowerCase()
  const homeHit = matcherMentions(
    candidate.question,
    matchers.home,
    questionLower
  )
  const awayHit = matcherMentions(
    candidate.question,
    matchers.away,
    questionLower
  )
  if (homeHit && awayHit) {
    if (delta >= -BOTH_TEAMS_BEFORE_MS && delta <= BOTH_TEAMS_AFTER_MS) {
      return withGroup('both-teams', 2)
    }
    return null
  }
  if (homeHit || awayHit) {
    if (delta >= -ONE_TEAM_BEFORE_MS && delta <= ONE_TEAM_AFTER_MS) {
      return withGroup('one-team', 1)
    }
  }
  return null
}

/** Related markets for a game, best matches first. */
export function findRelatedMarkets(
  game: GameForMatching,
  candidates: readonly RelatedCandidate[],
  limit = 25
): RelatedMatch[] {
  const matchers = compileGameMatchers(game)
  const matches: (RelatedMatch & { importance: number })[] = []
  for (const c of candidates) {
    const m = matchRelatedMarket(game, c, matchers)
    if (m) matches.push({ ...m, importance: c.importanceScore })
  }
  matches.sort((a, b) => b.score - a.score || b.importance - a.importance)
  return matches.slice(0, limit).map(({ id, kind, group, score }) => ({
    id,
    kind,
    group,
    score,
  }))
}

// ─── API types ────────────────────────────────────────────────────────────────

export type GameStatus = 'live' | 'upcoming' | 'finished'

export interface SportsLiveScore {
  sportsHomeScore: number | null
  sportsAwayScore: number | null
  sportsLiveStatus: string
  sportsLiveMinute: string | null
  sportsLiveUpdatedTime: number
  /** Provider observation time; null when unavailable. */
  sportsScoreUpdatedTime?: number | null
  sportsLivePeriod?: number | string | null
  sportsLiveClock?: string | null
  sportsLiveDetail?: SportsScoreboard | null
  sportsResumptionTime?: number | null
  sportsFinalQualifier?: SportsFinalQualifier | null
}

export interface ScheduleTeam {
  /** Provider team id scoped to this game's league. */
  entrantId?: string
  answerId: string
  name: string
  shortName: string
  flag: string
  imageUrl: string | null
  /** The answer's colour, when the market set one (team colours). */
  color: string | null
  prob: number
}

export interface ScheduleGame extends ScheduleScoreFields {
  sportsLeagueKey?: BdlLeagueKey
  /** League for browsing, including older official markets from other feeds. */
  navigationLeagueKey?: BdlLeagueKey
  /** The provider reported a final. A market merely past close does not qualify. */
  reportedFinal?: true
  id: string
  slug: string
  creatorUsername: string
  question: string
  sport: AnySportKey
  league: string
  sportsEventId: string
  /** Kickoff when known; otherwise the market's close time. */
  startTime: number
  kickoffKnown: boolean
  closeTime: number
  status: GameStatus
  isResolved: boolean
  /** The contract was actually voided, independently of its provider's status. */
  isCanceled?: true
  /** Answer id that resolved YES, if resolved. */
  winnerAnswerId: string | null
  resolutionTime: number | null
  home: ScheduleTeam
  away: ScheduleTeam
  /** The third outcome. `label` names it where it isn't a plain draw (UFC: "Draw/NC"). */
  draw: { answerId: string; prob: number; label?: string } | null
  volume: number
  uniqueBettorCount: number
  liveScore: {
    home: number | null
    away: number | null
    minute: string | null
    period?: number | string
    clock?: string
    status: string
  } | null
  finalScore: { home: number; away: number } | null
  /** Provider observation time, separate from our receipt/order timestamp. */
  scoreUpdatedTime?: number | null
  /** Persisted receipt time, including terminal scores. */
  liveUpdatedTime?: number | null
  /** Related markets, best matches first. */
  related: RelatedRef[]
  relatedCount: number
  /**
   * The market's topic slugs, so a page can leave out topics the visitor
   * blocked. Absent from an API that predates it.
   */
  groupSlugs?: string[]
}

/**
 * A market in the sports topics closing within the week that is not a game
 * row and not attached to one. The page loads the contract by id.
 */
export interface UpcomingMarketRef {
  id: string
  closeTime: number
  sport: AnySportKey
  sportsLeagueKey?: BdlLeagueKey
}

export interface SportsScheduleResponse {
  /** Server time before snapshot reads; survives HTTP and client caching. */
  snapshotTime?: number
  /**
   * One page of the feed: on the first page every live game, then upcoming
   * games by kickoff. Finished games are never included.
   */
  games: ScheduleGame[]
  /**
   * Reported finals and settled games from about the last week, newest
   * settlement first. Each has its kickoff (`startTime`, `kickoffKnown`) and
   * `resolutionTime` (null until it settles) for grouping by day.
   */
  results?: ScheduleGame[]
  /**
   * F1 sessions that finished in about the last week, by weekend: each
   * weekend carries only those sessions, each with its `resolutionTime`.
   * Scoped like `raceWeekends`. Absent from an API that predates it.
   */
  raceResults?: RaceWeekend[]
  /**
   * Public leagues represented in this scope, before league filtering and
   * paging. On one sport of a family (/sports/nba), the whole family's
   * (Basketball's), which can each be picked there with `league`.
   */
  availableLeagues?: BdlLeagueKey[]
  /** Pass as `cursor` for the next page of upcoming games; null at the end. */
  nextCursor: string | null
  /**
   * This week's unattached markets for the requested sport, soonest first.
   * First page only.
   */
  upcoming: UpcomingMarketRef[]
  /**
   * F1 race weekends with a session live or coming up, for 'all' and 'f1'.
   * The page lists each session like a game. First page only. Absent from an
   * API that predates them.
   */
  raceWeekends?: RaceWeekend[]
  /**
   * The season's drivers' and constructors' title markets, for 'f1'. First
   * page only. The page loads the contracts by id.
   */
  raceChampionships?: RaceChampionship[]
  /** Live and upcoming games per sport, for the rail badges. */
  counts: Partial<Record<AnySportKey, number>>
  /**
   * The leagues with live or upcoming official games, across every sport (the
   * rail's scope, not the page's): a sport's league row shows its own from
   * these until its response, with its `availableLeagues`, arrives. Absent
   * from an API that predates it.
   */
  railLeagues?: BdlLeagueKey[]
  liveCount: number
  /** Every sport on the page, curated first; see buildSportsIndex. */
  sports: SportInfo[]
}

// football-data live statuses that mean a match is in play (there is no
// HALF_TIME status; the break is PAUSED).
export const LIVE_STATUSES = new Set(['IN_PLAY', 'PAUSED'])
export const TERMINAL_STATUSES = new Set(['FINISHED', 'AWARDED'])
export const LIVE_STALE_MS = 10 * 60 * 1000

export function gameStatus(props: {
  startTime: number
  closeTime: number
  isResolved: boolean
  liveStatus?: string | null
  gameState?: SportsGameState
  kickoffKnown?: boolean
  liveUpdatedTime?: number | null
  now?: number
}): GameStatus {
  const { startTime, closeTime, isResolved, liveStatus, liveUpdatedTime } =
    props
  const now = props.now ?? Date.now()
  if (isResolved) return 'finished'
  switch (props.gameState) {
    case 'final':
    case 'canceled':
      return 'finished'
    case 'live':
      return 'live'
    case 'scheduled':
    case 'delayed':
    case 'postponed':
    case 'suspended':
    case 'settling':
    case 'unavailable':
      return 'upcoming'
  }
  if (liveStatus && TERMINAL_STATUSES.has(liveStatus)) return 'finished'
  const freshLive =
    !!liveStatus &&
    LIVE_STATUSES.has(liveStatus) &&
    liveUpdatedTime != null &&
    now - liveUpdatedTime < LIVE_STALE_MS
  if (freshLive) return 'live'
  if (now >= closeTime) return 'finished'
  if (props.kickoffKnown !== false && now >= startTime) return 'live'
  return 'upcoming'
}
