import { calculatePayoutFromShares } from 'common/calculate-metrics'
import { answerTrails } from './leaderboard'
import { lerp, upper, valid, type Adjustment, type Plan } from './model'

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
type Mark = { at: number; profit?: number; peak: number }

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
  trails?: ReturnType<typeof answerTrails>
) {
  const { tape, moments } = p
  const { book, trades } = tape
  const changes: Change[] = []
  const held = new Set<string>()
  const addFill = (at: number, fill: Adjustment) => {
    const id = book && fill.answerId ? fill.answerId : ''
    held.add(id)
    changes.push({ at, id, fill })
  }
  for (const [i, trade] of trades.entries()) {
    const at = moments[i]
    if (trade.uid === uid) addFill(at, trade)
    if (!book) changes.push({ at, id: '', price: trade.price })
  }
  if (book) {
    const times = trades.map((t) => t.time)
    const cursor = (time: number) => {
      const j = upper(times, time) - 1
      if (j < 0) return p.start
      if (j + 1 === times.length) return moments[j]
      return lerp(
        moments[j],
        moments[j + 1],
        (time - times[j]) / (times[j + 1] - times[j])
      )
    }
    for (const a of tape.adjustments ?? []) {
      if (a.uid === uid && a.time <= times[times.length - 1])
        addFill(cursor(a.time), a)
    }
    const paths =
      trails ?? answerTrails(book, trades, moments, p.start, p.end, true)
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
        resolutionTime >= times[times.length - 1]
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
    peak = 1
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
    if (profit != null) peak = Math.max(peak, Math.abs(profit))
    marks.push({ at, profit, peak })
    timestamps.push(at)
  }
  // Keep the full history for the figure and bounded samples for the small
  // trend line. Scaling uses only prices observed by the current frame.
  const points: Mark[] = []
  let bucket = -1
  for (const mark of marks) {
    const ix = Math.floor((240 * (mark.at - p.start)) / (p.end - p.start))
    if (ix === bucket) points.pop()
    points.push(mark)
    bucket = ix
  }
  return {
    points,
    at: (time: number): Mark | undefined => marks[upper(timestamps, time) - 1],
  }
}
