import dayjs from 'dayjs'

export type ResultDay<T> = {
  /** The local date, YYYY-MM-DD. */
  key: string
  /** "Today", "Last night", "Yesterday" or "Sun, Nov 29". */
  label: string
  /** The date beside a relative label: "Dec 1". */
  sublabel?: string
  items: T[]
}

// A day's games that all started from 5pm on read as last night's.
const EVENING_HOUR = 17

/**
 * When a result happened, for its day: the kickoff, or for a game whose
 * kickoff was never known (its start is only its close) when it settled.
 * An F1 session has its start.
 */
export const resultTime = (item: {
  startTime: number
  kickoffKnown?: boolean
  resolutionTime?: number | null
}) =>
  item.kickoffKnown === false && item.resolutionTime != null
    ? item.resolutionTime
    : item.startTime

/**
 * Finished games by the local date they started, newest day first and the
 * latest game first within a day. Today and yesterday are named; older days
 * get their date.
 */
export function groupResultDays<T>(
  items: readonly T[],
  time: (item: T) => number,
  now = Date.now()
): ResultDay<T>[] {
  const byDay = new Map<string, T[]>()
  for (const item of [...items].sort((a, b) => time(b) - time(a))) {
    const key = dayjs(time(item)).format('YYYY-MM-DD')
    const day = byDay.get(key)
    if (day) day.push(item)
    else byDay.set(key, [item])
  }
  const today = dayjs(now)
  const todayKey = today.format('YYYY-MM-DD')
  const yesterdayKey = today.subtract(1, 'day').format('YYYY-MM-DD')
  return [...byDay.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([key, dayItems]) => {
      const date = dayjs(time(dayItems[0]))
      if (key === todayKey)
        return {
          key,
          label: 'Today',
          sublabel: date.format('MMM D'),
          items: dayItems,
        }
      if (key === yesterdayKey)
        return {
          key,
          label: dayItems.every(
            (item) => dayjs(time(item)).hour() >= EVENING_HOUR
          )
            ? 'Last night'
            : 'Yesterday',
          sublabel: date.format('MMM D'),
          items: dayItems,
        }
      return { key, label: date.format('ddd, MMM D'), items: dayItems }
    })
}
