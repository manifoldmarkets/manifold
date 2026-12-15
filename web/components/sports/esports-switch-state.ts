import { uniq } from 'lodash'
import { BDL_LEAGUES, isBdlLeagueKey } from 'common/bdl/leagues'
import {
  ScheduleGame,
  SportInfo,
  SportsSubtopic,
  UpcomingMarketRef,
} from 'common/sports-schedule'
import { HidesBlocked } from './blocked-topics-state'

/** The sport esports matches and markets file under. */
export const ESPORTS_SPORT = 'esports'

/** Whether a league is an esports one (CS2, Dota 2, LoL, Valorant). */
export const isEsportsLeague = (league: string | undefined) =>
  !!league &&
  isBdlLeagueKey(league) &&
  BDL_LEAGUES[league].adapter === 'esports'

/**
 * Esports' own topics: Esports, and one per game. A market can be in a
 * game's topic without being in Esports, and the sports index doesn't file
 * the games' topics under it.
 */
export const ESPORTS_TOPIC_SLUGS: readonly string[] = [
  ESPORTS_SPORT,
  'cs2',
  'dota-2',
  'league-of-legends',
  'valorant',
]

// A game's topic that sits straight under Sports is a sport of its own in the
// index, keyed by its slug: still esports.
const ESPORTS_SPORT_KEYS = new Set(ESPORTS_TOPIC_SLUGS)
const isEsportsSport = (sport: string | undefined) =>
  !!sport && ESPORTS_SPORT_KEYS.has(sport)

type Filed = Pick<UpcomingMarketRef, 'sport' | 'sportsLeagueKey'> &
  Pick<Partial<ScheduleGame>, 'navigationLeagueKey'>

/** Whether a game, or a market on the week's list, is esports. */
export const isEsports = (item: Filed) =>
  isEsportsSport(item.sport) ||
  isEsportsLeague(item.sportsLeagueKey) ||
  isEsportsLeague(item.navigationLeagueKey)

/**
 * The topics esports markets are in: its own (ESPORTS_TOPIC_SLUGS), and any
 * the sports index files under it once that loads.
 */
export function esportsTopicSlugs(
  index:
    | {
        sports: readonly Pick<SportInfo, 'key' | 'slug'>[]
        topics: readonly Pick<SportsSubtopic, 'slug' | 'sport'>[]
      }
    | undefined
): string[] {
  return uniq([
    ...ESPORTS_TOPIC_SLUGS,
    ...(index?.sports ?? [])
      .filter((s) => isEsportsSport(s.key))
      .flatMap((s) => (s.slug ? [s.slug] : [])),
    ...(index?.topics ?? [])
      .filter((t) => isEsportsSport(t.sport))
      .map((t) => t.slug),
  ])
}

/** A page's filter that leaves out esports topics' markets as well. */
export function alsoHidesEsports(
  hides: HidesBlocked,
  slugs: readonly string[]
): HidesBlocked {
  const esports = new Set(slugs)
  return (groupSlugs) =>
    hides(groupSlugs) || !!groupSlugs?.some((s) => esports.has(s))
}

/** A list without its esports games or markets. */
export const withoutEsports = <T extends Filed>(items: readonly T[]) =>
  items.filter((item) => !isEsports(item))
