import { uniq } from 'lodash'
import { BDL_LEAGUES, BdlLeagueKey, isBdlLeagueKey } from 'common/bdl/leagues'
import { sportsFamily } from 'common/sports-navigation-family'
import {
  AnySportKey,
  sportForMarket,
  SportsIndex,
} from 'common/sports-schedule'

// Leaderboards for the sports pages. A full pass over every sports market's
// positions takes too long to run per request, so the scheduler rebuilds them
// (backend/shared/src/supabase/sports-leaderboards.ts) and the API serves the
// stored boards: one per sport ('all' for every sport), one per family of
// sports the navigation groups (Basketball, Racing: see sportsFamily), and
// one per other topic under Sports (topicBoardKey).

export const SPORTS_LEADERBOARD_KINDS = ['profit', 'creator'] as const
export type SportsLeaderboardKind = (typeof SPORTS_LEADERBOARD_KINDS)[number]

/** Entries kept per sport and kind. */
export const SPORTS_LEADERBOARD_SIZE = 50

export interface SportsLeaderboardEntry {
  userId: string
  /** Profit in mana, or for creators the traders on their markets. */
  score: number
}

/** Where one user stands on a board. */
export interface SportsLeaderboardPosition {
  /** 1 is the top. Everyone with a score is ranked, losses included. */
  rank: number
  score: number
  /** How many are ranked on the board. */
  of: number
}

export type SportsLeaderboards = Record<
  SportsLeaderboardKind,
  SportsLeaderboardEntry[]
> & {
  /** When the boards were last rebuilt; null before the first run. */
  updatedTime: number | null
  /**
   * With a userId, that user's place on each kind: null where they have no
   * score (no positions, or no markets of their own).
   */
  you?: Record<SportsLeaderboardKind, SportsLeaderboardPosition | null>
}

type LeaderboardMarket = {
  sportsLeague?: string | null
  /** The pipeline's league (common/bdl/leagues), when it has one. */
  sportsLeagueKey?: string | null
  groupIds: readonly string[]
}

const leagueOf = (market: LeaderboardMarket): BdlLeagueKey | undefined =>
  market.sportsLeagueKey && isBdlLeagueKey(market.sportsLeagueKey)
    ? market.sportsLeagueKey
    : undefined

// The sport a market's games show under: with the sports navigation on, its
// pipeline league's (College Baseball's is Other), as on the game cards; else
// what sportForMarket makes of its league name and topics, as the older
// schedule does.
function nativeSport(
  market: LeaderboardMarket,
  index: SportsIndex,
  navigation: boolean
) {
  const league = navigation ? leagueOf(market) : undefined
  return league ? BDL_LEAGUES[league].sportKey : sportForMarket(market, index)
}

/**
 * The sport whose boards a market counts toward, besides All: the one its
 * games and markets show under (its pipeline league's, else see
 * sportForMarket). Markets that sit under Sports without a sport of their own
 * count toward All only.
 */
export function leaderboardSportForMarket(
  market: LeaderboardMarket,
  index: SportsIndex,
  navigation = true
): AnySportKey | undefined {
  const sport = nativeSport(market, index, navigation)
  return sport === 'other' ? undefined : sport
}

/** Where a topic's boards are stored. Sport keys never hold a colon. */
export const topicBoardKey = (topicId: string) => `topic:${topicId}`

/** Topic id → the boards of the topics whose pages cover it. */
export function topicBoardsByGroupId(
  index: Pick<SportsIndex, 'topics'>
): Map<string, string[]> {
  const boards = new Map<string, string[]>()
  for (const t of index.topics) {
    for (const id of t.groupIds) {
      boards.set(id, [...(boards.get(id) ?? []), topicBoardKey(t.id)])
    }
  }
  return boards
}

/**
 * The family board a market counts toward, when its sport is in a family the
 * navigation groups: an NBA market's is Basketball, and a College Baseball
 * game's (sport Other, league cbb) is Baseball. It is the sport's own key for
 * a sport in no family, and undefined for a market with no sport.
 */
export function leaderboardFamilyForMarket(
  market: LeaderboardMarket,
  index: SportsIndex
): string | undefined {
  const family = sportsFamily(
    nativeSport(market, index, true),
    leagueOf(market)
  )
  return family === 'other' ? undefined : family
}

/**
 * Every board a market counts toward: All, its sport's, its sport's family's
 * (the same board when the family is the sport), and the board of each other
 * topic under Sports whose page covers it (the topic and the ones under it).
 * So a Premier League market counts toward Premier League, Soccer and All, and
 * an NBA market toward NBA, Basketball and All.
 *
 * Pass `navigation: false` while the sports navigation is off: its pages are
 * the sports themselves, so there are no family boards (/sports/football is
 * the generic Football sport again and its board must not hold the NFL's),
 * and markets are filed as the older schedule files them.
 */
export function leaderboardBoardsForMarket(
  market: LeaderboardMarket,
  index: SportsIndex,
  byGroupId = topicBoardsByGroupId(index),
  opts: { navigation?: boolean } = {}
): string[] {
  const navigation = opts.navigation !== false
  const sport = leaderboardSportForMarket(market, index, navigation)
  const family = navigation
    ? leaderboardFamilyForMarket(market, index)
    : undefined
  return uniq([
    'all',
    ...(sport ? [sport] : []),
    ...(family ? [family] : []),
    ...market.groupIds.flatMap((id) => byGroupId.get(id) ?? []),
  ])
}
