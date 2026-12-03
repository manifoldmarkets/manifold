import { BDL_LEAGUE_KEYS, BDL_LEAGUES, BdlLeagueKey } from './bdl/leagues'
import { isSportsBdlEnabled } from './bdl/rollout'
import type { AnySportKey, SportInfo, SportSelection } from './sports-schedule'

// Schedule rows retain their native sport (including the older league-specific
// URLs). Only the navigation and the family page's read group these together.
type Family = {
  label: string
  /**
   * Its main topic: what Create prefills, "See all" opens and the Topic tab
   * edits. Without one, the member whose key is the family's lends its own.
   */
  slug?: string
  /** With the new navigation off, the plain sport its URL opens. */
  rollback?: AnySportKey
  members: readonly AnySportKey[]
}

// A Map, so a URL segment like "constructor" never finds an Object method.
const FAMILIES = new Map<string, Family>([
  [
    'basketball',
    {
      label: 'Basketball',
      slug: 'basketball',
      members: ['basketball', 'nba', 'wnba', 'ncaab', 'wncaab'],
    },
  ],
  ['football', { label: 'Football', members: ['football', 'nfl', 'ncaaf'] }],
  [
    'baseball',
    {
      label: 'Baseball',
      slug: 'baseball',
      rollback: 'mlb',
      members: ['baseball', 'mlb', 'college-baseball'],
    },
  ],
  ['hockey', { label: 'Hockey', members: ['hockey', 'nhl'] }],
  // Its pages are /sports/motorsport (sportSlug); the key is the API's. The
  // prod topic Motorsports (NASCAR, MotoGP) is a member with no page of its
  // own: its URL opens the family's.
  [
    'racing',
    {
      label: 'Motorsport',
      slug: 'motorsports',
      rollback: 'f1',
      members: ['racing', 'f1', 'motorsports'],
    },
  ],
  // The curated MMA sport (topics MMA and UFC) and the prod topic Combat
  // Sports (boxing, sumo…).
  ['mma', { label: 'MMA', members: ['mma', 'combat-sports'] }],
])

const familyByKey = new Map(
  Array.from(FAMILIES).flatMap(([key, family]) =>
    family.members.map((member) => [member, key] as const)
  )
)

export const sportsFamily = (key: AnySportKey, league?: BdlLeagueKey) =>
  key === 'other' && league === 'cbb' ? 'baseball' : familyByKey.get(key) ?? key

/** Whether a key is a navigation family's (Basketball, Motorsport…). */
export const isSportsFamily = (key: string) => FAMILIES.has(key)

/** A family's name, for a page that has only its key. */
export const sportsFamilyLabel = (key: string) => FAMILIES.get(key)?.label

/** The sports a family groups, its own key among them where it's one. */
export const sportsFamilyMembers = (key: string): readonly AnySportKey[] =>
  FAMILIES.get(key)?.members ?? []

/** The family whose main topic this is, under the new navigation. */
export const sportsFamilyForTopic = (slug: string) =>
  isSportsBdlEnabled()
    ? Array.from(FAMILIES).find(([, f]) => f.slug === slug)?.[0]
    : undefined

/** The league a BALLDONTLIE league's games list under: its sport's family. */
export const leagueFamily = (league: BdlLeagueKey) =>
  sportsFamily(BDL_LEAGUES[league].sportKey, league)

// The single-league sports in a family keep a page of their own, which is
// that league's URL: /sports/nba, /sports/wncaab (NCAAW), /sports/f1. Every
// other league is its family's page filtered to it (/sports/soccer?league=epl).
const LEAGUE_PAGES = new Map<AnySportKey, BdlLeagueKey>(
  BDL_LEAGUE_KEYS.flatMap((league) => {
    const sport = BDL_LEAGUES[league].sportKey
    const family = familyByKey.get(sport)
    return family && family !== sport ? [[sport, league] as const] : []
  })
)
const PAGE_BY_LEAGUE = new Map(
  Array.from(LEAGUE_PAGES).map(([sport, league]) => [league, sport] as const)
)

/** The league a single-league sport's page shows (nba → NBA), if it is one. */
export const sportLeague = (sport: SportSelection) => LEAGUE_PAGES.get(sport)

/** The sport whose own page is this league's (NBA → nba), if it has one. */
export const leaguePageSport = (league: BdlLeagueKey) =>
  PAGE_BY_LEAGUE.get(league)

/** Every league that lists under a family, in BALLDONTLIE's order. */
export const familyLeagues = (family: SportSelection) =>
  BDL_LEAGUE_KEYS.filter((league) => leagueFamily(league) === family)

/**
 * The sport whose page a sport's URL opens. With the new navigation, a family
 * member with no page of its own (Motorsports, Combat Sports) opens its
 * family's; every other sport keeps its own. Without it, a family key that no
 * plain sport has opens its main member (Baseball → MLB, Motorsport → F1).
 */
export function sportsPageKey(sport: SportSelection): SportSelection {
  const nav = isSportsBdlEnabled()
  if (!nav) return FAMILIES.get(sport)?.rollback ?? sport
  const family = familyByKey.get(sport)
  return family && family !== sport && !LEAGUE_PAGES.has(sport) ? family : sport
}

export function sportsFamilies(sports: SportInfo[]) {
  const grouped = new Map<string, SportInfo>()
  for (const sport of sports) {
    const key = sportsFamily(sport.key)
    const family = FAMILIES.get(key)
    const group = grouped.get(key)
    if (group) {
      group.groupIds = Array.from(
        new Set([...group.groupIds, ...sport.groupIds])
      )
      if (sport.key === key && !family?.slug) group.slug = sport.slug
    } else {
      grouped.set(
        key,
        family
          ? {
              key,
              label: family.label,
              longLabel: family.label,
              emoji: sport.emoji,
              groupIds: [...sport.groupIds],
              slug: family.slug ?? (sport.key === key ? sport.slug : undefined),
            }
          : { ...sport, groupIds: [...sport.groupIds] }
      )
    }
  }
  return Array.from(grouped.values())
}
