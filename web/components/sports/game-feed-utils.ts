import dayjs from 'dayjs'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { gameScoreLabel } from 'common/sports-scoreboard'
import {
  getGameDisplayTeams as getDisplayTeams,
  scheduleFeedTime,
} from 'common/sports-game-feed'
import { ScheduleGame } from 'common/sports-schedule'

type FeedTime = Parameters<typeof scheduleFeedTime>[0]
type DaySection<T> = { key: string; label: string; items: T[] }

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

/** The live or final score, once both sides have one. */
export function gameScore(
  game: Pick<ScheduleGame, 'finalScore' | 'liveScore'>
) {
  return (
    game.finalScore ??
    (game.liveScore &&
    game.liveScore.home != null &&
    game.liveScore.away != null
      ? { home: game.liveScore.home, away: game.liveScore.away }
      : null)
  )
}

/** Use the same observed status and clock on the scoreboard and its previews. */
export const observedGameLabel = (game: ScheduleGame) =>
  isSportsBdlEnabled() &&
  (game.gameState ||
    game.period != null ||
    game.clock ||
    game.liveScore?.minute)
    ? gameScoreLabel(game, (at) => dayjs(at).format('MMM D'))
    : null

/** Keep terminal flags authoritative if a preview still has an old live state. */
export function previewGameState(
  game: Pick<
    ScheduleGame,
    'gameState' | 'isCanceled' | 'isResolved' | 'reportedFinal'
  >
): ScheduleGame['gameState'] {
  if (game.gameState && game.gameState !== 'live') return game.gameState
  if (game.isCanceled) return 'canceled'
  if (game.isResolved) return 'final'
  if (game.reportedFinal) return 'settling'
  return game.gameState
}
