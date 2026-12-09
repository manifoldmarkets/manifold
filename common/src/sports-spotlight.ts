import { groupBy } from 'lodash'
import { raceDisplayName, RaceSessionEvent } from './race-weekends'
import {
  compareGameStartTime,
  GameOrder,
  getGameDisplayTeams,
  safeVolume,
} from './sports-game-feed'
import { sportsFamily } from './sports-navigation-family'
import {
  ScheduleGame,
  ScheduleTeam,
  SPORT_BY_KEY,
  teamDisplayName,
} from './sports-schedule'

// The All sports page's spotlight: the most traded live or upcoming event of
// each of the three busiest sports, one in the spotlight at a time. A sport is
// a family as the navigation groups them (NBA and WNBA are Basketball, F1 is
// Racing), so the three are always from different sports.

/** How many sports the spotlight rotates between. */
export const SPOTLIGHT_SIZE = 3

/**
 * How far ahead of a sport already shown another must pull to take its place:
 * volume only grows, so two close sports would otherwise swap back and forth
 * as each trades.
 */
export const SPOTLIGHT_SWAP_MARGIN = 0.1

/** A game or an F1 session, as the feed ranks them. */
export type SpotlightCandidate = GameOrder &
  Pick<ScheduleGame, 'sport' | 'sportsLeagueKey' | 'navigationLeagueKey'>

/** The sport an item counts under: its navigation family. */
export const spotlightFamily = (
  item: Pick<
    SpotlightCandidate,
    'sport' | 'sportsLeagueKey' | 'navigationLeagueKey'
  >
) => sportsFamily(item.sport, item.navigationLeagueKey ?? item.sportsLeagueKey)

const isLive = (item: Pick<GameOrder, 'status'>) => item.status === 'live'
const isOn = (item: Pick<GameOrder, 'status'>) =>
  item.status === 'live' || item.status === 'upcoming'

/** Most traded first; on a tie, a live one, then the one that starts first. */
export const compareSpotlight = (a: GameOrder, b: GameOrder) =>
  safeVolume(b) - safeVolume(a) ||
  Number(isLive(b)) - Number(isLive(a)) ||
  compareGameStartTime(a, b)

const clearlyAhead = (challenger: GameOrder, incumbent: GameOrder) =>
  safeVolume(challenger) > safeVolume(incumbent) * (1 + SPOTLIGHT_SWAP_MARGIN)

/**
 * Each sport's most traded live or upcoming item, for the `size` sports whose
 * item is most traded, in that order. With fewer sports on, fewer items.
 *
 * `currentIds` (the last pick, in display order) keeps the pick stable across
 * refreshes: an item stays in its place until it's no longer live or upcoming,
 * or another sport's best clearly outranks the weakest sport shown (by
 * SPOTLIGHT_SWAP_MARGIN), which then takes that place. A busier item in a
 * sport already shown doesn't replace it.
 */
export function selectSpotlight<T extends SpotlightCandidate>(
  items: readonly T[],
  currentIds: readonly string[] = [],
  size = SPOTLIGHT_SIZE
): T[] {
  const on = items.filter(isOn)
  const leaders = Object.values(groupBy(on, spotlightFamily))
    .map((group) => [...group].sort(compareSpotlight)[0])
    .sort(compareSpotlight)
  const leaderOf = new Map(leaders.map((l) => [spotlightFamily(l), l]))
  const byId = new Map(on.map((item) => [item.id, item]))

  // The current pick, minus what's over; one per sport.
  const slots: (T | undefined)[] = []
  for (const id of currentIds.slice(0, size)) {
    const item = byId.get(id)
    const taken =
      item &&
      slots.some((s) => s && spotlightFamily(s) === spotlightFamily(item))
    slots.push(item && !taken ? item : undefined)
  }
  const shown = (family: string) =>
    slots.some((s) => s && spotlightFamily(s) === family)
  const strength = (item: T) => leaderOf.get(spotlightFamily(item)) ?? item
  const place = (item: T) => {
    const free = slots.findIndex((s) => !s)
    if (free >= 0) slots[free] = item
    else slots.push(item)
  }

  for (const challenger of leaders.slice(0, size)) {
    if (shown(spotlightFamily(challenger))) continue
    if (slots.some((s) => !s) || slots.length < size) {
      place(challenger)
      continue
    }
    // Full: it takes the weakest sport's place, if clearly busier.
    const weakest = slots.reduce<number>((w, s, i) => {
      const current = slots[w]
      return s &&
        current &&
        compareSpotlight(strength(s), strength(current)) > 0
        ? i
        : w
    }, 0)
    const incumbent = slots[weakest]
    if (incumbent && clearlyAhead(challenger, strength(incumbent)))
      slots[weakest] = challenger
  }
  // A place left open that no top sport took: the next sports down.
  for (const next of leaders) {
    if (slots.filter(Boolean).length >= size) break
    if (!shown(spotlightFamily(next))) place(next)
  }
  return slots.filter((s): s is T => !!s)
}

// Fighters and players go by surname; teams by their code or short name.
const INDIVIDUAL_FAMILIES = new Set(['mma', 'tennis', 'boxing'])

function shortEntrant(team: ScheduleTeam, individual: boolean) {
  if (team.shortName && team.shortName !== team.name) return team.shortName
  return teamDisplayName(team.name, individual ? 0 : undefined)
}

export interface SpotlightLabel {
  /** The navigation family, for its icon. */
  family: string
  /** "NBA", "EPL", "F1" */
  league: string
  /** "CLE v IND", "Oliveira v Lopes", "Abu Dhabi qualifying" */
  title: string
  live: boolean
}

/** How the spotlight's selector names an item, compactly. */
export function spotlightLabel(
  item: ScheduleGame | RaceSessionEvent
): SpotlightLabel {
  const family = spotlightFamily(item)
  const live = isLive(item)
  if ('session' in item) {
    const place = raceDisplayName(item.weekend.name).replace(
      /\s+Grand Prix$/i,
      ''
    )
    return {
      family,
      league: 'F1',
      title: `${place} ${item.session.label.toLowerCase()}`,
      live,
    }
  }
  const individual = INDIVIDUAL_FAMILIES.has(family)
  const [first, second] = getGameDisplayTeams(item).map(({ team }) =>
    shortEntrant(team, individual)
  )
  const sport = Object.prototype.hasOwnProperty.call(SPORT_BY_KEY, item.sport)
    ? SPORT_BY_KEY[item.sport].label
    : ''
  return {
    family,
    league: item.league || sport,
    title: `${first} v ${second}`,
    live,
  }
}
