import { sum } from 'lodash'

import { average } from 'common/util/math'
import { formatLargeNumber, formatWithCommas } from 'common/util/format'
import { DAY_MS } from 'common/util/time'
import { StatsPageRow } from 'web/lib/supabase/stats'

// The columns /stats loads (web/lib/supabase/stats.ts).
export type DailyStatsRow = StatsPageRow

// One day of a chart series; x is YYYY-MM-DD.
export type Point = { x: string; y: number }

// daily_stats columns that hold a number.
export type NumericStatsColumn = {
  [K in keyof DailyStatsRow]-?: DailyStatsRow[K] extends number | null
    ? K
    : never
}[keyof DailyStatsRow]

export const dataForStats =
  (stats: DailyStatsRow[]) =>
  (key: NumericStatsColumn): Point[] =>
    stats
      .map((row) => ({ x: row.start_date, y: row[key] }))
      .filter((p): p is Point => p.y != null && Number.isFinite(p.y))

// num / den for each day both are present and den is positive.
export const ratioSeries = (
  stats: DailyStatsRow[],
  num: NumericStatsColumn,
  den: NumericStatsColumn
): Point[] =>
  stats
    .filter((row) => row[num] != null && (row[den] ?? 0) > 0)
    .map((row) => ({ x: row.start_date, y: row[num]! / row[den]! }))
    .filter((p) => Number.isFinite(p.y))

export const rollingAvg = (arr: Point[], period: number) =>
  arr.map(({ x }, i) => {
    const start = Math.max(0, i - period + 1)
    const end = i + 1
    const values = arr.slice(start, end).map((d) => d.y ?? 0)
    return { x, y: values.length ? average(values) : 0 }
  })

// rollingAvg for a series that can skip days: a point only where the last
// `period` points are consecutive days, so no average spans a gap or covers
// fewer days than it says. Date-only strings parse as UTC midnight, so the
// day difference is exact.
export const rollingAvgOfDays = (arr: Point[], period: number) =>
  arr.flatMap(({ x }, i) => {
    if (i < period - 1) return []
    const window = arr.slice(i - period + 1, i + 1)
    const days = (Date.parse(x) - Date.parse(window[0].x)) / DAY_MS
    return days === period - 1
      ? [{ x, y: average(window.map((d) => d.y)) }]
      : []
  })

// rollingAvg for a series that can skip days: the average of the points in
// the `period` calendar days to each point, so a gap never pulls older days
// in. Fewer points than `period` average over what there is.
export const rollingAvgWithinDays = (arr: Point[], period: number) =>
  arr.map(({ x }, i) => {
    const from = Date.parse(x) - (period - 1) * DAY_MS
    const window = arr
      .slice(Math.max(0, i - period + 1), i + 1)
      .filter((p) => Date.parse(p.x) >= from)
    return { x, y: average(window.map((p) => p.y)) }
  })

export const rollingSum = (arr: Point[], period: number) =>
  arr.map(({ x }, i) => {
    const start = Math.max(0, i - period + 1)
    const end = i + 1
    const values = arr.slice(start, end).map((d) => d.y ?? 0)
    const total = sum(values)
    // scale to make up for holes or missing data at the start
    const adjusted =
      values.length == period ? total : (total * period) / values.length
    return { x, y: adjusted }
  })

// Sum of numerators over sum of denominators across a trailing window, for
// rates whose daily values are too small to average. A day with a null
// numerator is left out of both sums.
export const rollingRatio = (
  days: { x: string; num: number | null; den: number }[],
  period: number
): Point[] =>
  days.flatMap(({ x }, i) => {
    // The `period` calendar days to this one: a day with no row at all must
    // not pull an older day into the window.
    const from = Date.parse(x) - (period - 1) * DAY_MS
    const window = days
      .slice(Math.max(0, i - period + 1), i + 1)
      .filter((d) => d.num != null && Date.parse(d.x) >= from)
    const den = sum(window.map((d) => d.den))
    if (window.length === 0 || den <= 0) return []
    const y = sum(window.map((d) => d.num!)) / den
    return Number.isFinite(y) ? [{ x, y }] : []
  })

// Counts on tiles, tooltips and tables: "77k", "1,819", "99", "1.9". A decimal
// only matters below 10 (bets per new user); above, it's just noise.
export const formatCount = (y: number) =>
  Math.abs(y) >= 10_000
    ? formatLargeNumber(y)
    : Math.abs(y) >= 10
    ? formatWithCommas(Math.round(y))
    : String(Math.round(y * 10) / 10)

export const round = (point: Point) => ({
  x: point.x,
  y: Math.round(point.y),
})
