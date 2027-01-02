import { calculatePayoutFromShares } from 'common/calculate-metrics'
import { answerTrails } from './leaderboard'
import { upper, valid, type Adjustment, type Plan } from './model'
import { marketClock, marketRange } from './timeline'

type Holding = {
  YES: number
  NO: number
  spent: number
  price?: number
  settled?: boolean
  canceled?: boolean
}
type Change = {
  at: number
  id: string
  fill?: Adjustment
  price?: number
  resolution?: number | 'CANCEL'
}
type Mark = {
  at: number
  profit?: number
  peak: number
  high: number
  low: number
}

// Four equal intervals, with at least one on either side of break-even.
// Only the running extremes are used, so a later windfall cannot flatten
// the early part of the story or leak the result on a backwards seek.
export function profitAxis({ high, low }: Pick<Mark, 'high' | 'low'>) {
  const gains = high > -2 * low ? 3 : -low > 2 * high ? 1 : 2
  const need = Math.max(0.5, high / gains, -low / (4 - gains))
  const unit = 10 ** Math.floor(Math.log10(need))
  const step =
    ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((n) => n * unit >= need) ?? 10) *
    unit
  return { top: gains * step, bottom: (gains - 4) * step, step }
}

// Preserve a spike and its recovery even if both are inside one output
// pixel. Keep gaps explicit rather than connecting across missing quotes.
function chartPoints(marks: Mark[], start: number, end: number) {
  const points: Mark[] = []
  let bucket = -1,
    first = 0,
    lo = 0,
    hi = 0
  const flush = (last: number) => {
    if (bucket < 0) return
    points.push(marks[first])
    for (const i of [Math.min(lo, hi), Math.max(lo, hi)]) {
      if (i > first && i < last && points.at(-1) !== marks[i])
        points.push(marks[i])
    }
    if (last > first) points.push(marks[last])
  }
  for (const [i, mark] of marks.entries()) {
    const ix = Math.floor((834 * (mark.at - start)) / (end - start))
    if (mark.profit == null) {
      flush(i - 1)
      points.push(mark)
      bucket = -1
    } else if (ix !== bucket) {
      flush(i - 1)
      bucket = ix
      first = lo = hi = i
    } else {
      if (mark.profit < marks[lo].profit!) lo = i
      if (mark.profit > marks[hi].profit!) hi = i
    }
  }
  flush(marks.length - 1)
  return points
}

function value(h: Holding) {
  if (h.canceled) return 0
  if (!valid(h.YES) || !valid(h.NO) || !valid(h.spent)) return
  // A flat position is worth its realized proceeds even without a quote.
  if (h.YES === h.NO) return h.YES - h.spent
  if (!valid(h.price) || h.price < 0 || h.price > 1) return
  return calculatePayoutFromShares({ YES: h.YES, NO: h.NO }, h.price) - h.spent
}

// Mark the whole account on this market, including answers no longer on
// screen. Apply each partial fill at its own execution, then revalue whenever
// anyone changes a held price. A sale has negative shares AND negative cost.
// Paired redemptions are neutral: each YES/NO pair is always worth M1.
// Loans are financing, not P&L. The closing card uses the API's actual result.
export function spotlightProfit(
  p: Plan,
  uid: string,
  trails?: ReturnType<typeof answerTrails>,
  large = false
) {
  const { tape, moments } = p
  const { book, trades, positions: entries } = tape
  const changes: Change[] = []
  const held = new Set<string>()
  const addFill = (at: number, fill: Adjustment) => {
    const id = book && fill.answerId ? fill.answerId : ''
    held.add(id)
    changes.push({ at, id, fill })
  }
  const end = p.marketEnd ?? p.end
  const cursor = marketClock(trades, moments, p.start, end, marketRange(tape))
  for (const [i, entry] of entries.entries()) {
    if (entry.uid === uid)
      addFill(
        book || entries !== trades ? cursor(entry.time) : moments[i],
        entry
      )
    if (!book && 'price' in entry)
      changes.push({
        at: entries === trades ? moments[i] : cursor(entry.time),
        id: '',
        price: entry.price,
      })
  }
  // A single answer can receive shares and a quote before its first sale.
  if (!book && entries !== trades)
    for (const q of tape.quotes ?? [])
      changes.push({ at: cursor(q.t), id: '', price: q.p })
  for (const q of p.quoteFrames ?? [])
    changes.push({ at: q.at, id: '', price: q.price ?? NaN })
  if (book) {
    const paths =
      trails ?? answerTrails(book, trades, moments, p.start, end, true)
    for (const a of book.answers) {
      const { id, resolutionTime, resolution } = a
      if (!held.has(id)) continue
      for (const [at, price] of paths.get(id) ?? [])
        changes.push({ at, id, price })
      // An independent answer can settle while other answers still trade.
      // Never substitute a final resolution for an earlier historical quote.
      if (
        !valid(resolutionTime) ||
        resolutionTime <= 0 ||
        tape.market.shouldAnswersSumToOne ||
        resolutionTime < (a.createdTime ?? tape.market.createdTime) ||
        resolutionTime > (book.range?.end ?? tape.loaded)
      )
        continue
      const payout =
        resolution === 'YES'
          ? 1
          : resolution === 'NO'
          ? 0
          : resolution === 'CANCEL'
          ? 'CANCEL'
          : resolution === 'MKT'
          ? a.resolutionProbability
          : undefined
      if (payout != null)
        changes.push({ at: cursor(resolutionTime), id, resolution: payout })
    }
  }
  changes.sort((a, b) => a.at - b.at)
  const positions = new Map<string, Holding>()
  const marks: Mark[] = []
  const timestamps: number[] = []
  let total = 0,
    unpriced = 0,
    high = 0,
    low = 0
  // Only the changed answer needs repricing. Changes at the same instant
  // are atomic, so scrubbing cannot reveal half of a conversion.
  for (let i = 0; i < changes.length; ) {
    const at = changes[i].at
    while (i < changes.length && changes[i].at === at) {
      const { id, fill, price, resolution } = changes[i++]
      const h: Holding = positions.get(id) ?? { YES: 0, NO: 0, spent: 0 }
      const old = value(h)
      if (old == null) unpriced--
      else total -= old
      if (fill) {
        h[fill.side > 0 ? 'YES' : 'NO'] += fill.shares
        h.spent += fill.amount
      }
      if (price != null && !h.settled) h.price = price
      if (resolution != null) {
        h.settled = true
        if (resolution === 'CANCEL') h.canceled = true
        else h.price = resolution
      }
      const next = value(h)
      if (next == null) unpriced++
      else total += next
      positions.set(id, h)
    }
    const profit = unpriced || !valid(total) ? undefined : total
    if (marks.length && marks.at(-1)?.profit === profit) continue
    if (profit != null) {
      high = Math.max(high, profit)
      low = Math.min(low, profit)
    }
    marks.push({ at, profit, high, low, peak: Math.max(1, high, -low) })
    timestamps.push(at)
  }
  // Keep the full history for the figure and bounded samples for the small
  // trend line. Scaling uses only prices observed by the current frame.
  const points: Mark[] = []
  let bucket = -1
  if (!large)
    for (const mark of marks) {
      const ix = Math.floor((240 * (mark.at - p.start)) / (p.end - p.start))
      if (ix === bucket) points.pop()
      points.push(mark)
      bucket = ix
    }
  return {
    points: large ? chartPoints(marks, p.start, p.end) : points,
    at: (time: number): Mark | undefined => marks[upper(timestamps, time) - 1],
  }
}
