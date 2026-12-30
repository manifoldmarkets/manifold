import dayjs from 'dayjs'
import {
  compareGameStartTime as byStart,
  GameOrder,
  getGameDisplayTeams as getDisplayTeams,
  scheduleFeedTime,
} from 'common/sports-game-feed'
import { ScheduleGame } from 'common/sports-schedule'

type FeedTime = Parameters<typeof scheduleFeedTime>[0]
type DaySection<T> = { key: string; label: string; items: T[] }

/** On a league with no closing markets to put beside the lead game, move
 * the next live or scheduled games up from the board, in schedule order. */
export function leagueHighlights<T extends GameOrder>(
  lead: T,
  active: readonly T[],
  columns: number
): T[] {
  if (columns <= 1) return [lead]
  const next = active
    .filter((game) => game.id !== lead.id && game.status !== 'finished')
    .sort(
      (a, b) =>
        Number(b.status === 'live') - Number(a.status === 'live') ||
        byStart(a, b)
    )
  return [lead, ...next.slice(0, columns - 1)]
}

export const scheduleDayKey = (item: FeedTime) =>
  dayjs(scheduleFeedTime(item)).format('YYYY-MM-DD')

function dayLabel(ms: number, now = Date.now()): string {
  const d = dayjs(ms)
  const today = dayjs(now)
  if (d.isSame(today, 'day')) return 'Today'
  if (d.isSame(today.add(1, 'day'), 'day')) return 'Tomorrow'
  return d.format('dddd')
}

/** Group items by the local calendar day of `time(item)`, keeping their order. */
export function groupByDay<T>(
  items: readonly T[],
  time: (item: T) => number,
  now = Date.now()
): DaySection<T>[] {
  const map = new Map<string, DaySection<T>>()
  for (const item of items) {
    const ms = time(item)
    const key = dayjs(ms).format('YYYY-MM-DD')
    const section = map.get(key)
    if (section) section.items.push(item)
    else map.set(key, { key, label: dayLabel(ms, now), items: [item] })
  }
  return [...map.values()]
}

export function groupScheduleDays<T extends FeedTime>(
  items: readonly T[],
  now = Date.now()
) {
  return groupByDay(items, scheduleFeedTime, now).sort((a, b) =>
    a.key.localeCompare(b.key)
  )
}

// Shared by the interactive feed and its server-rendered social preview.
export {
  compareGameStartTime,
  compareGameVolume,
  selectFeaturedGame,
} from 'common/sports-game-feed'

/** Typed for the feed, so `ReturnType` keeps the full ScheduleTeam. */
export const getGameDisplayTeams = (
  game: Pick<ScheduleGame, 'home' | 'away' | 'draw'>
) => getDisplayTeams(game)
