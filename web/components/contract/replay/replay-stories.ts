import type { ContractMetric } from 'common/contract-metric'
import type { ChartEvent, ChartNote } from './chart-events'
import type { Book } from './leaderboard'
import type { Tape, Trade, Market } from './model'
import type { PositionEvent } from './timeline'

export const modes = {
  history: 'Market history',
  turns: 'Turning points',
  spotlight: 'Trader spotlight',
  conviction: 'Crowd conviction',
  match: 'Match commentary',
} as const
export type ReplayMode = keyof typeof modes
export type Move = { from: number; to: number }
// Largest non-overlapping moves in a rolling 48-hour window. Only compare
// executions at different times. A queue index advances at most once per fill.
export function scanMoves(
  ts: Trade[],
  visit: (from: number, to: number, magnitude: number) => void
) {
  const lows: number[] = [],
    highs: number[] = []
  let l = 0,
    h = 0
  for (const [i, e] of ts.entries()) {
    const oldest = e.time - 48 * 3600000
    while (l < lows.length && ts[lows[l]].time < oldest) l++
    while (h < highs.length && ts[highs[h]].time < oldest) h++
    for (const from of [lows[l], highs[h]]) {
      if (from != null && ts[from].time < e.time)
        visit(from, i, Math.abs(ts[from].price - e.price))
    }
    while (lows.length > l && ts[lows.at(-1)!].price > e.price) lows.pop()
    while (highs.length > h && ts[highs.at(-1)!].price < e.price) highs.pop()
    lows.push(i)
    highs.push(i)
  }
}

export function turningPoints(ts: Trade[]): Move[] {
  const moves: Move[] = []
  scanMoves(ts, (from, to, delta) => {
    if (delta >= 0.0001) moves.push({ from, to })
  })
  const magnitude = (v: Move) => Math.abs(ts[v.to].price - ts[v.from].price)
  const picked: Move[] = []
  for (const v of moves.sort((a, b) => magnitude(b) - magnitude(a))) {
    if (picked.length && magnitude(v) < 0.04) break
    if (
      picked.every(
        (m) =>
          ts[v.to].time < ts[m.from].time || ts[v.from].time > ts[m.to].time
      )
    )
      picked.push(v)
    if (picked.length === 3) break
  }
  return picked.sort((a, b) => a.from - b.from)
}
export function traderCounts(trades: Trade[]) {
  const result = new Map<string, number>()
  for (const t of trades) result.set(t.uid, (result.get(t.uid) ?? 0) + 1)
  return result
}
export function chooseTrader(
  counts: Map<string, number>,
  self?: string,
  pick?: string
) {
  if (pick && counts.has(pick)) return pick
  if (self && counts.has(self)) return self
  let most = 0,
    id: string | undefined
  for (const [uid, n] of counts)
    if (n > most) {
      most = n
      id = uid
    }
  return id
}
// Each answer is its own position. A paired redemption removes equal
// amounts of YES and NO, leaving the net exposure unchanged.
export function traderSteps(trades: Trade[], id: string, book?: Book) {
  return traderHistory(book?.positions ?? trades, id, book).steps
}

export function traderHistory(
  events: PositionEvent[],
  id: string,
  book?: Book
) {
  const net = new Map<string, number>()
  const steps: { i: number; shares: number; trade: Trade }[] = []
  const exposure: { index: number; shares: number }[] = []
  let i = -1
  let key = events.find((e) => e.uid === id && 'price' in e)?.answerId ?? ''
  for (const [index, trade] of events.entries()) {
    if ('price' in trade) i++
    if (trade.uid !== id) continue
    const answer = trade.answerId ?? ''
    net.set(answer, (net.get(answer) ?? 0) + trade.side * trade.shares)
    // A grant changes the position without changing the featured trade.
    if ('price' in trade) key = answer
    // Quote exposure in the current answer. With exactly two fixed,
    // exhaustive outcomes a YES on the other team is a NO on this one.
    const other = book?.matchup
      ? book.answers.find((a) => a.id !== key)
      : undefined
    const delta = (net.get(key) ?? 0) - (other ? net.get(other.id) ?? 0 : 0)
    const shares = Math.abs(delta) < 0.01 ? 0 : delta
    exposure.push({ index, shares })
    if ('price' in trade) steps.push({ i, shares, trade })
  }
  return { steps, exposure }
}
export type ProfitRow = Pick<
  ContractMetric,
  'userId' | 'answerId' | 'contractId' | 'profit'
>
export function marketProfit(
  rows: ProfitRow[],
  contractId: string,
  uid: string
) {
  const result = rows.find(
    (r) =>
      r.contractId === contractId && r.userId === uid && r.answerId === null
  )
  return result && Number.isFinite(result.profit) ? result.profit : undefined
}
export const shareYes = ({ yes, no }: { yes: number; no: number }) =>
  yes + no > 0 ? yes / (yes + no) : undefined

// Read the goal and VAR forms produced by sports-goal-annotations.ts.
// Scores are always in the original home/away order, regardless of rank.
export function goal(text: string) {
  const m = text
    .trim()
    .match(
      /^(⚽\uFE0F?(?:×\d+)?|↩\uFE0F?\s*VAR:)\s+(.+?)\s+(\d{1,2})[–-](\d{1,2})(?:\s*\((\d{1,3})['’]\))?$/u
    )
  if (!m) return
  return {
    score: m[3] + '–' + m[4],
    minute: m[5],
    reversed: m[1].includes('VAR'),
  }
}
export function kickoff(m: Market) {
  const time = Date.parse(m.sportsStartTimestamp ?? '')
  return Number.isFinite(time) ? time : undefined
}
export function hasMatch(m: Market, notes: ChartNote[], loaded: number) {
  return (
    m.sportsEventId?.startsWith('fd-') &&
    kickoff(m) != null &&
    (m.answers?.length === 2 || m.answers?.length === 3) &&
    notes.some(
      (n) =>
        n.contract_id === m.id &&
        n.event_time >= m.createdTime &&
        n.event_time <= loaded &&
        m.answers?.some((a) => a.id === n.answer_id) &&
        !!goal(n.text ?? '')
    )
  )
}
export function elapsedClock(now: number, start: number) {
  if (now < start) return 'Pre-match'
  const sec = Math.floor((now - start) / 1000)
  return '+' + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')
}
// Mark a goal only once its corresponding VAR correction has played.
export function goalReversals(events: ChartEvent[]) {
  const goals = new Map<string, ChartEvent>()
  const reversedAt = new Map<number, number>()
  for (const e of events) {
    const g = goal(e.caption)
    if (!g || !e.answerId) continue
    if (g.reversed) {
      const prior = goals.get(e.answerId)
      if (prior) reversedAt.set(prior.id, e.cursor)
      goals.delete(e.answerId)
    } else goals.set(e.answerId, e)
  }
  return reversedAt
}
export function compactNote(text: string) {
  const score = goal(text)
  if (score) return (score.reversed ? 'VAR ' : '⚽ ') + score.score
  const clean = text.trim().replace(/\s+/g, ' ')
  if (/https?:|www\./i.test(clean)) return ''
  const chars = Array.from(clean)
  if (chars.length <= 19) return clean
  const first = chars.slice(0, 18).join('')
  const words = (
    chars[18] === ' ' ? first : first.replace(/\s+\S*$/, '')
  ).replace(/\s+(is|on|a|the|to|of|by|in|at|for|and)$/i, '')
  return (words || first).trimEnd() + '…'
}
// Spend a larger share of the running time on the selected story without
// rearranging executions or replacing the original prices.
export function storyWeights(
  t: Tape,
  weights: number[],
  turns: Move[],
  trader?: string,
  matchStart?: number
) {
  const sum = weights.reduce((a, b) => a + b, 0)
  if (turns.length) {
    for (const { from, to } of turns) {
      const extra = (sum * 1.7) / turns.length
      for (let i = from + 1; i <= to; i++) weights[i] += extra / (to - from)
    }
  } else if (trader) {
    const n = t.trades.filter((e) => e.uid === trader).length
    t.trades.forEach((e, i) => {
      if (e.uid === trader && i + 1 < weights.length)
        weights[i + 1] += (sum * 0.75) / n
    })
  } else if (matchStart != null) {
    let pre = 0
    t.trades.forEach((e, i) => {
      if (e.time < matchStart) pre += weights[i]
    })
    if (pre > 0 && pre < sum)
      t.trades.forEach((e, i) => {
        if (e.time < matchStart)
          weights[i] *= Math.min(1, (0.12 * (sum - pre)) / pre)
      })
  }
}
