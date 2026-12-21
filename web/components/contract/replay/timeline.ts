import type { Adjustment, Trade, Tape } from './model'

export function upper(xs: number[], v: number) {
  let a = 0,
    b = xs.length
  while (a < b) {
    const mid = (a + b) >>> 1
    if (xs[mid] <= v) a = mid + 1
    else b = mid
  }
  return a
}

export type PositionEvent = Trade | Adjustment
export type TimeRange = { start: number; end: number }

export function marketRange({ market, answer, loaded }: Tape): TimeRange {
  return {
    start: Math.max(answer?.createdTime ?? 0, market.createdTime),
    end: Math.min(
      loaded,
      answer?.resolutionTime ?? market.resolutionTime ?? loaded
    ),
  }
}

// Share the same clock for prices, conversions and valuations. All legs
// of one execution have the same timestamp. Value the order at its first
// frame, while the feed retains a distinct slot for each real fill.
export function marketClock(
  trades: Trade[],
  moments: number[],
  start: number,
  end: number,
  range?: TimeRange
) {
  return (time: number) => {
    let lo = 0,
      hi = trades.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (trades[mid].time < time) lo = mid + 1
      else hi = mid
    }
    if (trades[lo]?.time === time) return moments[lo]
    const i = lo - 1
    const from = trades[i]?.time ?? range?.start ?? time
    const to = trades[lo]?.time ?? range?.end ?? time
    const fraction = Math.max(
      0,
      Math.min(1, (time - from) / Math.max(1, to - from))
    )
    const left = moments[i] ?? start
    return left + ((moments[i + 1] ?? end - 0.15) - left) * fraction
  }
}
