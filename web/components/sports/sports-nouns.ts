import { uniq } from 'lodash'

/**
 * What one event on the board is called: a game, a fight, an F1 session (a
 * race) or a tennis match. Several kinds together are events.
 */
export type EventNoun = 'game' | 'fight' | 'race' | 'match' | 'event'

const FIGHT_SPORTS = new Set(['mma', 'ufc', 'boxing', 'combat-sports'])
const RACE_SPORTS = new Set(['f1', 'racing', 'motorsport', 'motorsports'])
const MATCH_SPORTS = new Set(['tennis'])

/** A sport's events: fights for MMA, races for F1, games for most. */
export function sportNoun(sport: string): EventNoun {
  if (sport === 'all') return 'event'
  if (FIGHT_SPORTS.has(sport)) return 'fight'
  if (RACE_SPORTS.has(sport)) return 'race'
  if (MATCH_SPORTS.has(sport)) return 'match'
  return 'game'
}

/**
 * What a list of games and F1 sessions is made of: one kind names it,
 * several make it events. An empty list takes `fallback`.
 */
export function itemsNoun(
  items: readonly { sport: string }[],
  fallback: EventNoun = 'game'
): EventNoun {
  const kinds = uniq(items.map((item) => sportNoun(item.sport)))
  return kinds.length === 0 ? fallback : kinds.length === 1 ? kinds[0] : 'event'
}

export const pluralNoun = (noun: EventNoun) =>
  noun === 'match' ? 'matches' : `${noun}s`

/** What a search box for these events looks through. */
export const searchPlaceholder = (noun: EventNoun) =>
  noun === 'fight'
    ? 'Search fighters'
    : noun === 'race'
    ? 'Search races or drivers'
    : noun === 'match'
    ? 'Search players'
    : noun === 'event'
    ? 'Search teams or players'
    : 'Search teams'

/** "1 game", "3 fights", "2 matches". */
export const countNoun = (count: number, noun: EventNoun) =>
  `${count} ${count === 1 ? noun : pluralNoun(noun)}`
