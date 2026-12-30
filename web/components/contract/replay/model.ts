import {
  placeCrowd,
  portraitLimit,
  type Crowd,
  type Point,
  type Snapshot,
} from './crowd'
import { scanMoves, storyWeights, type Move } from './replay-stories'
import type { ChartTimeline } from './chart-events'
import type { Bet as MarketBet } from 'common/bet'
import { holderTracks, timeCrossings, type Holders } from './holders'
import { otherSplits } from './other-splits'
import { marketClock, marketRange, upper, type PositionEvent } from './timeline'
export { upper } from './timeline'
import {
  boardFrames,
  favoriteLanes,
  type BoardFrame,
  type Book,
  type Quote,
} from './leaderboard'
export type Answer = {
  isOther?: boolean
  pool?: { YES: number; NO: number }
  p?: number
  createdTime?: number
  shortText?: string
  id: string
  text: string
  resolution?: string
  probability?: number
  resolutionProbability?: number
  resolutionTime?: number
}
export type Market = {
  lastBetTime?: number
  lastUpdatedTime?: number
  sportsStartTimestamp?: string
  sportsEventId?: string
  id: string
  uniqueBettorCount?: number
  addAnswersMode?: string
  isResolved?: boolean
  question: string
  slug: string
  creatorUsername: string
  outcomeType: string
  mechanism: string
  answers?: Answer[]
  shouldAnswersSumToOne?: boolean
  url?: string
  resolution?: string
  resolutionProbability?: number
  closeTime?: number
  resolutionTime?: number
  createdTime: number
  min?: number
  max?: number
  isLogScale?: boolean
  token?: string
}
// Public bet rows may omit flags supplied by the internal betting path.
export type Bet = Pick<
  MarketBet,
  | 'id'
  | 'contractId'
  | 'userId'
  | 'answerId'
  | 'outcome'
  | 'amount'
  | 'shares'
  | 'probBefore'
  | 'probAfter'
  | 'createdTime'
> &
  Partial<Pick<MarketBet, 'isRebalance' | 'isRedemption'>> & {
    fills?: Pick<
      NonNullable<MarketBet['fills']>[number],
      'amount' | 'shares' | 'timestamp'
    >[]
    visibility?: string
    isAutoRedemption?: boolean
    isLiquidityProvision?: boolean
    isAnte?: boolean
  }
export type Trade = {
  answerId?: string
  movement?: number
  impact?: { before: number; after: number }
  time: number
  uid: string
  side: number
  shares: number
  amount: number
  price: number
}
// Non-trading share conversions affect a trader's book but must not
// appear as orders in the trade feed.
export type Adjustment = Pick<
  Trade,
  'time' | 'uid' | 'answerId' | 'side' | 'shares' | 'amount'
>
export type Tape = {
  positions: PositionEvent[]
  indirectQuotes?: Quote[]
  market: Market
  answer?: Answer
  book?: Book
  trades: Trade[]
  // Includes linked quote updates that have no fill on the selected answer.
  quotes?: { t: number; p: number }[]
  open: number
  last: number
  count: number
  resolution?: string
  status: string
  loaded: number
}
export const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x))
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t
export const num = (n: number) =>
  n.toLocaleString('en-US', { maximumFractionDigits: 0 })
export const valid = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x)
const prob = (x: unknown): x is number => valid(x) && x >= 0 && x <= 1
export const priceLabel = (m: Market, p: number) => {
  if (m.outcomeType === 'PSEUDO_NUMERIC' && valid(m.min) && valid(m.max)) {
    const v =
      m.min +
      (m.isLogScale ? Math.pow(m.max - m.min + 1, p) - 1 : p * (m.max - m.min))
    return v.toLocaleString('en-US', { maximumFractionDigits: 2 })
  }
  if (m.outcomeType === 'STONK') {
    const x = clamp(p, 0.0001, 0.9999)
    return 'M' + num(Math.max(x, Math.log(x / (1 - x))) * 500)
  }
  return (
    (p > 0 && p < 0.005
      ? '<1'
      : p < 1 && p > 0.995
      ? '>99'
      : Math.round(100 * p)) + '%'
  )
}
export const signed = (e: Adjustment) => e.side * e.shares
// The label names the outcome traded. The color follows the effect on YES.
export const tradeRaisesYes = (e: Pick<Trade, 'side' | 'amount'>) =>
  e.side > 0 !== e.amount < 0
// Keep YES/NO as stable holder lane ids. Only the visible side names vary.
export function sideLabel(market: Pick<Market, 'outcomeType'>, yes: boolean) {
  if (market.outcomeType === 'STONK') return yes ? 'LONG' : 'SHORT'
  if (market.outcomeType === 'PSEUDO_NUMERIC') return yes ? 'HIGHER' : 'LOWER'
  return yes ? 'YES' : 'NO'
}

export const hasPercent = (m: Pick<Market, 'outcomeType'>) =>
  m.outcomeType !== 'STONK' && m.outcomeType !== 'PSEUDO_NUMERIC'
export function assertMarket(m: Market) {
  if (!m?.id || !m.question || !/^[a-zA-Z0-9_-]+$/.test(m.id))
    throw Error('No market was returned for that link.')
  if (
    ![
      'BINARY',
      'PSEUDO_NUMERIC',
      'STONK',
      'MULTIPLE_CHOICE',
      'NUMBER',
      'MULTI_NUMERIC',
      'DATE',
    ].includes(m.outcomeType)
  )
    throw Error(
      'This ' +
        m.outcomeType.toLowerCase().replaceAll('_', ' ') +
        ' has no YES/NO trade history. Try a public prediction market.'
    )
}
function printable(b: Bet) {
  return (
    (b.outcome === 'YES' || b.outcome === 'NO') &&
    !b.isAnte &&
    !b.isRedemption &&
    !b.isLiquidityProvision &&
    !b.isAutoRedemption &&
    !b.isRebalance &&
    !!b.userId &&
    valid(b.amount) &&
    valid(b.shares) &&
    Math.abs(b.amount) > 1e-8 &&
    Math.abs(b.shares) > 1e-8 &&
    valid(b.createdTime) &&
    (!b.visibility || b.visibility === 'public')
  )
}
export type Swing = { from: number; to: number; duration: string }
// Two monotone queues track the lowest and highest earlier quote within 48h.
export function turningPoint(t: Tape): Swing | undefined {
  const a = t.trades
  if (
    t.book ||
    a.length < 10 ||
    t.market.outcomeType === 'PSEUDO_NUMERIC' ||
    t.market.outcomeType === 'STONK'
  )
    return
  let best = 0.199999,
    from = -1,
    to = -1
  scanMoves(a, (lo, hi, delta) => {
    if (delta > best) {
      best = delta
      from = lo
      to = hi
    }
  })
  if (from < 0) return
  const seconds = (a[to].time - a[from].time) / 1000
  const n =
    seconds >= 3600 ? Math.ceil(seconds / 3600) : Math.ceil(seconds / 60)
  const duration =
    n === 1
      ? seconds >= 3600
        ? 'one hour'
        : 'under a minute'
      : n + (seconds >= 3600 ? ' hours' : ' minutes')
  return { from, to, duration }
}
export function totalTraders(t: Tape) {
  const n = t.market.uniqueBettorCount
  return (!t.answer || versus(t.market)) && valid(n) && n > 0 ? n : t.count
}
export function versus(m: Market) {
  return (
    m.outcomeType === 'MULTIPLE_CHOICE' &&
    m.answers?.length === 2 &&
    m.shouldAnswersSumToOne &&
    m.addAnswersMode === 'DISABLED'
  )
}
function aligned(m: Market, all: Bet[], a?: Answer) {
  if (!a || !versus(m)) return all
  return all.map((b) => {
    if (
      b.answerId === a.id ||
      !m.answers?.some((o) => o.id === b.answerId) ||
      !['YES', 'NO'].includes(b.outcome)
    )
      return b
    return {
      ...b,
      answerId: a.id,
      outcome: b.outcome === 'YES' ? 'NO' : 'YES',
      probBefore: prob(b.probBefore) ? 1 - b.probBefore : b.probBefore,
      probAfter: prob(b.probAfter) ? 1 - b.probAfter : b.probAfter,
    }
  })
}

export function choices(m: Market, bets: Bet[]) {
  const counts = new Map<string, number>()
  for (const b of bets)
    if (printable(b) && b.answerId)
      counts.set(b.answerId, (counts.get(b.answerId) || 0) + 1)
  if (versus(m))
    return m
      .answers!.map((a) => ({
        a,
        n: [...counts.values()].reduce((x, y) => x + y, 0),
      }))
      .filter((o) => o.n > 0)
  return (m.answers || [])
    .map((a) => ({ a, n: counts.get(a.id) || 0 }))
    .filter((o) => o.n > 0)
    .sort((a, b) => b.n - a.n)
}
// A limit order can fill hours after it was placed. Its stored probability
// pair belongs to the initial execution only. A later fill (or a trade
// sharing its timestamp) must never inherit that move.
function initialImpact(m: Market, b: Bet, time: number, shares: number) {
  if (
    m.outcomeType === 'PSEUDO_NUMERIC' ||
    m.outcomeType === 'STONK' ||
    b.createdTime !== time ||
    !prob(b.probBefore) ||
    !prob(b.probAfter)
  )
    return
  const delta = b.probAfter - b.probBefore
  if (
    Math.abs(delta) < 1e-10 ||
    Math.sign(delta) !== Math.sign(shares) * (b.outcome === 'YES' ? 1 : -1)
  )
    return
  return { before: b.probBefore, after: b.probAfter }
}

// Use extra digits for small moves to avoid displaying two identical odds.
export function impactOdds({ before, after }: NonNullable<Trade['impact']>) {
  const decimals = Math.abs(after - before) < 0.01 ? 2 : 1
  const fmt = (p: number) => Number((100 * p).toFixed(decimals)) + '%'
  const a = fmt(before),
    b = fmt(after)
  return a === b ? 'YES chance' : a + ' → ' + b
}
export function impactLabel({ before, after }: NonNullable<Trade['impact']>) {
  const pts = Math.abs(after - before) * 100
  const value =
    pts < 0.01 ? '<0.01' : pts.toFixed(pts < 1 ? 2 : 1).replace(/\.?0+$/, '')
  return (
    (after > before ? '↑ ' : '↓ ') + value + (value === '1' ? ' pt' : ' pts')
  )
}

export function hasBoard(m: Market) {
  return m.outcomeType === 'MULTIPLE_CHOICE' && (m.answers?.length ?? 0) > 1
}
export function tape(m: Market, all: Bet[], a?: Answer): Tape {
  assertMarket(m)
  const book: Book | undefined =
    // Numeric and date markets normally follow one bucket. A spotlight
    // without an answer follows that account through every traded bucket.
    !a && (m.answers?.length ?? 0) > 1
      ? {
          answers: m.answers!,
          opening: new Map(),
          quotes: [],
          matchup: !!versus(m),
        }
      : undefined
  const known = new Set(book?.answers.map((o) => o.id))
  const splits = otherSplits(m, all)
  const rows = aligned(m, splits.bets, a)
    .filter((b) => b.contractId === m.id && (!a || a.id === b.answerId))
    .sort((x, y) => x.createdTime - y.createdTime)
  const seen = new Set<string>(),
    indirectQuotes = new Map<number, Quote>(),
    ts: Trade[] = [],
    adjustments: Adjustment[] = [],
    prices: { t: number; p: number }[] = []
  let start: number | undefined
  for (const b of rows) {
    if (!b.id || seen.has(b.id)) continue
    seen.add(b.id)
    if (book && (!b.answerId || !known.has(b.answerId))) continue
    // Splitting Other creates zero-cost share transfers. Ordinary paid
    // YES/NO pair redemptions are neutral and need no ledger entry.
    const conversion =
      (book || a) &&
      (b.isAutoRedemption ||
        b.isRebalance ||
        (b.isRedemption && b.amount === 0 && b.shares !== 0)) &&
      !!b.userId &&
      (b.outcome === 'YES' || b.outcome === 'NO') &&
      (!b.visibility || b.visibility === 'public') &&
      valid(b.createdTime) &&
      valid(b.shares) &&
      valid(b.amount) &&
      (b.shares !== 0 || b.amount !== 0)
    if (conversion) {
      adjustments.push({
        uid: b.userId,
        answerId: b.answerId,
        time: b.createdTime,
        side: b.outcome === 'YES' ? 1 : -1,
        amount: b.amount,
        shares: b.shares,
      })
    }
    const moved = prob(b.probAfter) && b.probBefore !== b.probAfter
    // The chart includes zero-share redemptions for other answers affected
    // by this trade. They change the quote but are never public executions.
    const linkedMove =
      b.answerId &&
      moved &&
      valid(b.createdTime) &&
      (b.isRedemption || b.isRebalance || b.isAutoRedemption) &&
      (!b.visibility || b.visibility === 'public')
    const quotedTransfer = conversion && prob(b.probAfter)
    // A single-answer replay has no board to advance its readout. Many
    // accounts can receive the same quote in one transfer transaction.
    if (a && (quotedTransfer || linkedMove))
      indirectQuotes.set(b.createdTime, {
        id: a.id,
        time: b.createdTime,
        price: b.probAfter,
        split: !!conversion,
      })
    if (!printable(b) && !linkedMove && !quotedTransfer) continue
    if (book && b.answerId) {
      if (!book.opening.has(b.answerId) && prob(b.probBefore))
        book.opening.set(b.answerId, b.probBefore)
      if (moved || quotedTransfer)
        book.quotes.push({
          time: b.createdTime,
          id: b.answerId,
          price: b.probAfter,
        })
    }
    if (start === undefined && prob(b.probBefore)) start = b.probBefore
    if (!book && (moved || quotedTransfer))
      prices.push({ t: b.createdTime, p: b.probAfter })
    if (!printable(b)) continue
    const fills =
      b.fills?.filter(
        (f) =>
          valid(f.timestamp) &&
          valid(f.amount) &&
          valid(f.shares) &&
          f.timestamp > 0
      ) ?? []
    const ok =
      fills.length &&
      Math.abs(fills.reduce((s, x) => s + x.shares, 0) - b.shares) < 0.0001 &&
      Math.abs(fills.reduce((s, x) => s + x.amount, 0) - b.amount) < 0.0001
    const group = new Map<number, { shares: number; amount: number }>()
    for (const f of ok
      ? fills
      : [{ timestamp: b.createdTime, amount: b.amount, shares: b.shares }]) {
      // computeFill timestamps taker legs before new-bet stamps the order.
      // Treat those legs as one execution, preserving later maker fills.
      const at = Math.max(b.createdTime, f.timestamp)
      const e = group.get(at) ?? { shares: 0, amount: 0 }
      e.shares += f.shares
      e.amount += f.amount
      group.set(at, e)
    }
    for (const [time, f] of group)
      if (Math.abs(f.shares) > 1e-8 && Math.abs(f.amount) > 1e-8)
        ts.push({
          time,
          ...f,
          uid: b.userId,
          answerId: b.answerId,
          impact:
            fills.length && !ok
              ? undefined
              : initialImpact(m, b, time, f.shares),
          side: b.outcome === 'YES' ? 1 : -1,
          price: 0,
        })
  }
  ts.sort((x, y) => x.time - y.time)
  if (!ts.length)
    throw Error(
      'No executed public bets yet. Empty markets and unfilled orders have no trading story to show.'
    )
  if (
    start === undefined ||
    (!prices.length && !rows.some((b) => prob(b.probAfter)))
  )
    throw Error('This market has no usable price history.')
  const loaded = Date.now()
  const initialOther = splits.initialOther
  if (book) {
    if (initialOther?.price != null)
      book.opening.set(initialOther.id, initialOther.price)
    book.quotes.push(...splits.quotes)
    // A newly listed answer only exists after the creation transaction.
    // V1 redemption rows include a provisional price that was never tradable.
    const created = new Map(book.answers.map((o) => [o.id, o.createdTime]))
    for (const q of splits.quotes)
      if (q.time === created.get(q.id) && q.price != null)
        book.opening.set(q.id, q.price)
  } else if (a && splits.quotes.length) {
    if (initialOther?.id === a.id && initialOther.price != null)
      start = initialOther.price
    for (const q of splits.quotes) {
      if (q.id !== a.id) continue
      if (q.time === a.createdTime && q.price != null) start = q.price
      if (indirectQuotes.has(q.time)) continue
      indirectQuotes.set(q.time, q)
      if (q.price != null) prices.push({ t: q.time, p: q.price })
    }
    prices.sort((x, y) => x.t - y.t)
  }
  let ip = 0,
    price = start
  const positions = adjustments.length
    ? [...adjustments, ...ts].sort((x, y) => x.time - y.time)
    : ts
  if (book) {
    book.positions = positions
    book.range = {
      start: m.createdTime,
      end: Math.min(loaded, m.resolutionTime ?? loaded),
    }
    book.recordedOpening = new Map(book.opening)
    for (const o of book.answers) {
      // For a resolved answer the API's probability can be the payout.
      // Use only historical evidence until the actual settlement.
      if (
        !o.resolution &&
        o.resolutionTime == null &&
        !m.isResolved &&
        !book.opening.has(o.id) &&
        prob(o.probability)
      )
        book.opening.set(o.id, o.probability)
      if (
        !m.shouldAnswersSumToOne &&
        valid(o.resolutionTime) &&
        o.resolutionTime >= (o.createdTime ?? m.createdTime) &&
        o.resolutionTime <= book.range.end
      ) {
        const payout =
          o.resolution === 'YES'
            ? 1
            : o.resolution === 'NO'
            ? 0
            : o.resolution === 'MKT'
            ? o.resolutionProbability
            : undefined
        if (prob(payout) || o.resolution === 'CANCEL')
          book.quotes.push({
            time: o.resolutionTime,
            id: o.id,
            price: payout,
            settlement: true,
          })
      }
    }
    book.quotes.sort((x, y) => x.time - y.time)
    if (book.matchup) {
      const [left, right] = book.answers
      const first = book.quotes[0]?.id ?? left.id
      const value = book.opening.get(first)
      const other = first === left.id ? right.id : left.id
      if (value != null) {
        book.opening.set(other, 1 - value)
        if (book.recordedOpening.has(first))
          book.recordedOpening.set(other, 1 - value)
      }
    }
    const latest = new Map(book.opening)
    for (const e of ts) {
      const id = e.answerId!
      const before = latest.get(id)
      while (ip < book.quotes.length && book.quotes[ip].time <= e.time) {
        const q = book.quotes[ip++]
        if (q.price == null) latest.delete(q.id)
        else latest.set(q.id, q.price)
      }
      e.price = latest.get(id) ?? 0
      e.movement = before == null ? 0 : Math.abs(e.price - before)
    }
    price = ts.at(-1)!.price
  } else
    for (const e of ts) {
      while (ip < prices.length && prices[ip].t <= e.time)
        price = prices[ip++].p
      e.price = price
    }
  const res =
    a?.resolution ??
    (a && m.resolution
      ? m.resolution === 'CANCEL'
        ? 'CANCEL'
        : m.resolution === a.id
        ? 'YES'
        : m.shouldAnswersSumToOne &&
          m.answers?.some((v) => v.id === m.resolution)
        ? 'NO'
        : undefined
      : a
      ? undefined
      : m.resolution)
  const rprob = a?.resolutionProbability ?? m.resolutionProbability
  const resolution =
    res === 'MKT' && prob(rprob)
      ? priceLabel(m, rprob)
      : res === 'CANCEL'
      ? 'Canceled'
      : res
  return {
    market: m,
    answer: a,
    book,
    trades: ts,
    positions,
    indirectQuotes: indirectQuotes.size
      ? [...indirectQuotes.values()].sort((x, y) => x.time - y.time)
      : undefined,
    quotes: book ? undefined : prices,
    open: start,
    last: !book && prices.length ? prices[prices.length - 1].p : price,
    count: new Set(ts.map((e) => e.uid)).size,
    resolution,
    status:
      resolution || m.isResolved
        ? 'Resolved'
        : m.closeTime && m.closeTime < Date.now()
        ? 'Closed'
        : 'Open',
    loaded,
  }
}
// A historical price and a resolution are different facts. Never infer an
// outcome from a final quote, even when it rounds to 0% or 100%.
export function closingFacts(t: Tape, showLastTrade = false) {
  if (t.status !== 'Resolved') return
  const resolvedAt = t.answer?.resolutionTime ?? t.market.resolutionTime
  const last = t.trades.at(-1)
  return {
    outcome: t.book ? undefined : t.resolution,
    resolvedAt:
      valid(resolvedAt) && resolvedAt > 0 && resolvedAt <= 8.64e15
        ? resolvedAt
        : undefined,
    lastTrade:
      showLastTrade && !t.book && last && valid(last.price)
        ? { time: last.time, price: priceLabel(t.market, last.price) }
        : undefined,
  }
}
export type ReplayOptions = {
  story?: boolean
  turns?: Move[]
  trader?: string
  matchStart?: number
  linger?: boolean
  crowd?: Crowd
  showFeed?: boolean
}
export type Plan = {
  trader?: string
  chart?: ChartTimeline
  crowd: Crowd
  showFeed: boolean
  linger: boolean
  tape: Tape
  board?: BoardFrame[]
  holders?: Holders
  counts: { yes: number; no: number }[]
  swing?: Swing
  length: number
  start: number
  end: number
  // Market time stops before any extra frames for the final board page.
  marketEnd?: number
  moments: number[]
  positionMoments: number[]
  quoteFrames?: (Quote & { at: number })[]
  feed: number[]
  stars: Set<number>
  selected: string[]
  snaps: Snapshot[]
  path: [number, number][]
  activity: number[]
  all: boolean
}
const hash = (s: string) =>
  [...s].reduce((a, b) => (Math.imul(31, a) + b.charCodeAt(0)) | 0, 0) >>> 0
function selection(t: Tape, limit: number) {
  const acc = new Map<
    string,
    { net: number; swaps: number; last: number; first: number; vol: number }
  >()
  for (const [k, e] of t.positions.entries()) {
    const a = acc.get(e.uid) ?? { net: 0, swaps: 0, last: 0, first: k, vol: 0 }
    if ('price' in e) a.vol += Math.abs(e.amount)
    a.net += signed(e)
    if (Math.abs(a.net) > 0.01) {
      const s = Math.sign(a.net)
      if (s * a.last < 0) a.swaps++
      a.last = s
    }
    acc.set(e.uid, a)
  }
  const all = [...acc.keys()]
  if (all.length <= limit) return all
  const rank = (id: string) => {
    const a = acc.get(id)!
    return (
      Math.log(1 + a.vol) +
      2.8 * Math.min(a.swaps, 4) +
      (0.7 * (hash(id) % 97)) / 97
    )
  }
  const order = all.slice().sort((x, y) => rank(y) - rank(x))
  // Seed both sides with actual early participants, even in a market
  // whose most active traders arrived much later.
  const early = new Set<string>()
  for (const side of [1, -1]) {
    const sample = new Set<string>()
    for (const e of t.trades) {
      if (signed(e) * side > 0.01) sample.add(e.uid)
      if (sample.size >= 4) break
    }
    for (const uid of sample) early.add(uid)
  }
  const pick = new Set([...early, ...order.slice(0, 28)])
  for (let j = 0; j < 12; j++) {
    const slice = all
      .slice(
        Math.floor((j * all.length) / 12),
        Math.floor(((j + 1) * all.length) / 12)
      )
      .filter((id) => !pick.has(id))
    slice.sort((a, b) => (hash(a) % 431) - (hash(b) % 431))
    for (const id of slice.slice(0, Math.floor((limit - 36) / 12))) pick.add(id)
  }
  for (const id of order) {
    if (pick.size >= limit) break
    pick.add(id)
  }
  return all.filter((id) => pick.has(id))
}
// Hold an observed quote long enough to read it. At most three ordinary
// updates per second, always looking backward. Keep featured moves exact.
// Precomputing change points makes scrubbing and 30/60 fps exports agree.
export function readableOdds(p: Plan, chart?: ChartTimeline) {
  const { stars, swing, tape } = p
  const samples = p.moments.map((at, i) => ({
    at,
    price: tape.trades[i].price,
    pin:
      stars.has(i) ||
      i === swing?.from ||
      i === swing?.to ||
      i === p.moments.length - 1,
  }))
  if (p.quoteFrames?.length) {
    for (const q of p.quoteFrames) {
      if (q.price != null)
        samples.push({ at: q.at, price: q.price, pin: !!q.split })
    }
    samples.sort((a, b) => a.at - b.at)
  }
  samples[samples.length - 1].pin = true
  const moments = samples.map((v) => v.at)
  const pins = samples.flatMap((v, i) => (v.pin ? [i] : []))
  const times: number[] = [],
    values: number[] = []
  const hold = 1 / 3
  let next = p.start,
    key = 0
  for (let i = 0; i < moments.length; ) {
    let at = Math.max(next, moments[i])
    const pin = pins[key]
    if (moments[pin] < at + hold) {
      i = pin
      at = moments[i]
      key++
    } else {
      while (i + 1 < moments.length && moments[i + 1] <= at) i++
    }
    times.push(at)
    values.push(samples[i].price)
    next = at + hold
    i++
  }
  return (time: number) => {
    const i = upper(times, time) - 1
    const note = chart?.events[upper(chart.cursors, time) - 1]
    if (note?.price != null && note.cursor > (times[i] ?? -1)) return note.price
    return values[i] ?? tape.open
  }
}

// Always seek inside a visible log row, including at full speed.
export function highlightTime(p: Plan, index: number): number {
  if (p.chart) {
    // Seeking a highlighted trade should land on its feed row, even when
    // a chart note shares its timestamp.
    const at = highlightTime(p.chart.base, index)
    return at + p.chart.delays[upper(p.chart.cursors, at)]
  }
  const time = p.moments[index]
  const next = p.feed[upper(p.feed, index)]
  return (
    time +
    Math.min(0.45, ((next == null ? p.end : p.moments[next]) - time) * 0.85)
  )
}
export function makePlan(
  t: Tape,
  seconds: number,
  all = false,
  {
    linger = true,
    turns = [],
    story = false,
    trader,
    matchStart,
    crowd = 'representative',
    showFeed = true,
  }: ReplayOptions = {}
): Plan {
  const ts = t.trades,
    n = ts.length,
    swing =
      trader || turns.length || matchStart != null ? undefined : turningPoint(t)
  if (!valid(seconds) || seconds < 12 || !n)
    throw Error('Choose a longer film and a market with trades.')
  const start = 2.7
  let length = Math.max(
      seconds,
      all ? Math.ceil(n / 18 + 9 + Math.min(n, 9) * 0.8) : 0
    ),
    end = length - 3
  const weight = ts.map(
    (e, k) =>
      1 +
      Math.min(6, Math.sqrt((e.time - (ts[k - 1]?.time ?? e.time)) / 3600000)) +
      Math.min(
        5,
        (e.movement ?? Math.abs(e.price - (ts[k - 1]?.price ?? t.open))) * 38
      )
  )
  if (!all) storyWeights(t, weight, turns, trader, matchStart)
  const raw = weight.reduce((a, b) => a + b, 0)
  if (swing && !all) {
    const { from, to } = swing
    const region = weight.slice(from, to + 1).reduce((a, b) => a + b, 0)
    if (region / raw < 0.205) {
      const extra = raw * 0.255 - region * 1.255
      for (let i = from; i <= to; i++)
        weight[i] +=
          extra * ((0.73 * weight[i]) / region + 0.27 / (to - from + 1))
    }
  }
  const sum = weight.reduce((a, b) => a + b, 0),
    mag = (i: number) => Math.abs(ts[i].amount)
  const ranked = ts
    .map((e, i) => i)
    .filter((i) => !trader || ts[i].uid === trader)
    .sort((a, b) => mag(b) - mag(a))
  // The full tape can afford more holds. Reserve at least one complete
  // rendered frame for every execution, including in the densest burst.
  const stars = new Set<number>()
  const maxStars = Math.min(
    all
      ? Math.min(48, Math.max(3, Math.floor(length / 16)))
      : Math.ceil(seconds / 6),
    Math.max(1, Math.floor(n / 10))
  )
  let passed = 0
  const approx = weight.map((w) => (passed += w) / sum)
  for (const i of ranked) {
    if (
      stars.size >= maxStars ||
      mag(i) < Math.max(1, mag(ranked[0]) * (all && length > 70 ? 0.012 : 0.09))
    )
      break
    const separated = all
      ? (j: number) => Math.abs(i - j) > Math.min(n * 0.086, 210)
      : (j: number) => Math.abs(approx[i] - approx[j]) > 0.086
    if ([...stars].every(separated)) stars.add(i)
  }
  const ids = new Set([...stars].map((i) => ts[i].uid))
  const fixed = all ? 1 / 22 : 0
  const hold = !linger
    ? 0
    : Math.min(
        1.32,
        Math.min(
          (end - start) * 0.26,
          (end - start - 0.73 - fixed * n) * 0.76
        ) / Math.max(1, stars.size)
      )
  const pause =
    swing && !all && linger ? Math.min(0.7, (end - start) * 0.052) : 0
  const finish = new Set(turns.map((v) => v.to))
  const holdMove = all
    ? 0
    : Math.min(0.97, ((end - start) * 0.18) / Math.max(1, finish.size))
  const flex =
    end -
    start -
    0.73 -
    hold * stars.size -
    fixed * n -
    pause * 2 -
    holdMove * finish.size
  let clock = start
  const moments = weight.map((w, i) => {
    clock += (w * flex) / sum + fixed
    const s = clock
    if (stars.has(i)) clock += hold
    if (finish.has(i)) clock += holdMove
    if (swing && (i === swing.from || i === swing.to)) clock += pause
    return s
  })
  if (n === 1) moments[0] = start + 0.43
  else if (moments[0] > start + 0.59) {
    const dt = moments[0] - start - 0.59
    for (let i = 0; i < n; i++) moments[i] -= dt * (1 - i / (n - 1))
  }
  const counts: Plan['counts'] = []
  const positions = t.positions
  // Conversion rows have their own place on the timeline but never
  // consume an execution slot, sound, hold or trade counter.
  let positionMoments = moments
  const executions: number[] = []
  if (positions !== ts) {
    const cursor = marketClock(ts, moments, start, end, marketRange(t))
    positionMoments = positions.map((e, i) => {
      if (!('price' in e)) return cursor(e.time)
      executions.push(i)
      return moments[executions.length - 1]
    })
  }
  const net = new Map<string, number>()
  let yes = 0,
    no = 0
  // A spotlight on a multi-answer market follows the position on the
  // displayed answer. Only fixed head-to-head outcomes share exposure.
  const perAnswer = !!(trader && t.book && !t.book.matchup)
  const lanes =
    t.book && !perAnswer
      ? crowd === 'none'
        ? []
        : favoriteLanes(t.book, positions)
      : positions.map((e) => {
          const key = perAnswer ? e.answerId + '/' + e.uid : e.uid
          const before = net.get(key) ?? 0
          const after = before + signed(e)
          net.set(key, after)
          const side = after > 0.01 ? 'YES' : after < -0.01 ? 'NO' : undefined
          if (perAnswer) return side ? e.answerId + '/' + side : undefined
          yes += Number(after > 0.01) - Number(before > 0.01)
          no += Number(after < -0.01) - Number(before < -0.01)
          counts.push({ yes, no })
          return side
        })
  const compact = story || !!trader || matchStart != null || !!turns.length
  let sample: Set<string> | undefined
  if (compact && crowd === 'representative') {
    const limit = portraitLimit(showFeed)
    const ids = selection(t, limit)
    if (trader && !ids.includes(trader)) ids[limit - 1] = trader
    sample = new Set(ids)
  }
  const holders =
    crowd === 'all' || sample
      ? holderTracks(
          positions,
          lanes,
          compact ? { sample, perAnswer } : undefined
        )
      : undefined
  if (holders) {
    const extra = timeCrossings(
      holders,
      positionMoments,
      start,
      end,
      fixed,
      (i) =>
        (stars.has(i) ? hold : 0) +
        (swing && (i === swing.from || i === swing.to) ? pause : 0) +
        (finish.has(i) ? holdMove : 0),
      trader,
      positions === ts ? undefined : executions,
      (newEnd) => {
        // Pacing can compress flexible gaps or extend the cut. Reinterpolate
        // every transfer from the final fills before animating the crowd.
        executions.forEach((index, i) => {
          moments[i] = positionMoments[index]
        })
        const cursor = marketClock(ts, moments, start, newEnd, marketRange(t))
        positions.forEach((e, i) => {
          if (!('price' in e)) positionMoments[i] = cursor(e.time)
        })
      }
    )
    length += extra
    end += extra
  }
  const feed: number[] = []
  for (let i = 0; i < n; i++) {
    if (trader) {
      if (ts[i].uid === trader) feed.push(i)
      continue
    }
    const old = feed.at(-1)
    if (all || old === undefined || moments[i] - moments[old] > 0.144)
      feed.push(i)
    else if (
      (stars.has(i) || mag(i) > mag(old)) &&
      i !== n - 1 &&
      !stars.has(old) &&
      feed.length > 1 &&
      moments[i] - moments[feed.at(-2)!] < 0.312
    )
      feed[feed.length - 1] = i
    else if (stars.has(i) || i === n - 1) feed.push(i)
  }
  const activity = Array(264).fill(0) as number[]
  const path: [number, number][] = [[0, t.open]]
  const extrema = new Map<number, number[]>()
  for (const [i, e] of ts.entries()) {
    const px = (moments[i] - start) / (end - start)
    const ix = clamp(Math.floor(px * 264), 0, 263)
    activity[ix] += Math.log1p(mag(i)) + 0.1
    if (t.book) continue
    const k = Math.floor(px * 720),
      group = extrema.get(k) ?? [i, i]
    if (e.price < ts[group[0]].price) group[0] = i
    if (e.price > ts[group[1]].price) group[1] = i
    extrema.set(k, group)
  }
  const marks = [...new Set([...extrema.values()].flat().concat(n - 1))].sort(
    (a, b) => a - b
  )
  for (const i of marks)
    path.push([(moments[i] - start) / (end - start), ts[i].price])
  let quoteFrames: Plan['quoteFrames']
  if (t.indirectQuotes?.length) {
    const cursor = marketClock(ts, moments, start, end, marketRange(t))
    quoteFrames = t.indirectQuotes.map((q) => ({ ...q, at: cursor(q.time) }))
    // A popular linked answer can receive thousands of price-only updates.
    // Retain the exact clock, but bound the chart work per rendered frame.
    let bucket = -1
    for (const q of quoteFrames) {
      if (q.price == null) continue
      const u = (q.at - start) / (end - start)
      if (u === 0 && q.price === t.open) continue
      const pixel = Math.floor(u * 720)
      if (pixel === bucket) path.pop()
      path.push([u, q.price])
      bucket = pixel
    }
    path.sort((a, b) => a[0] - b[0])
  }
  const snaps: Snapshot[] = [{ at: start - 0.2, points: new Map() }]
  // Give the cover, featured orders and switching accounts first access
  // to the portrait budget. Motion works independently of photo availability.
  const cast =
    crowd === 'none'
      ? []
      : sample
      ? [...sample]
      : holders
      ? [
          ...new Set([
            ...ids,
            ...holders.people.slice(0, 23).map((h) => h.id),
            // Spread available photos through the crowd as it grows. The
            // earliest accounts occupy the center of the grid for the longest.
            ...holders.people
              .slice(23, 720)
              .filter((h) => hash(h.id) % 7 === 2)
              .map((h) => h.id),
            ...feed.map((i) => ts[i].uid),
            ...holders.people
              .filter((h) => h.moves.some((m) => m.crossing))
              .map((h) => h.id),
            ...holders.people.map((h) => h.id),
          ]),
        ]
      : undefined
  if (t.book) {
    const board = boardFrames(
      t.book,
      ts,
      moments,
      stars,
      start,
      end,
      compact ? 'none' : crowd,
      showFeed,
      lanes
    )
    const extra = Math.max(0, Math.ceil(board.at(-1)!.at + 0.73 - end - 1e-6))
    // Budget image downloads by screen time across the whole replay. A
    // first-come cutoff leaves only numbered placeholders in the last act.
    const appearances = new Map<string, number>()
    for (const frame of board)
      for (const row of frame.rows)
        for (const uid of row.people)
          appearances.set(uid, (appearances.get(uid) ?? 0) + 1)
    const portraits = [...appearances.keys()].sort(
      (a, b) => appearances.get(b)! - appearances.get(a)!
    )
    const selected = cast ?? [
      ...new Set([...ids, ...portraits, ...ts.slice(0, 23).map((e) => e.uid)]),
    ]
    return {
      tape: t,
      trader,
      holders,
      crowd,
      linger,
      showFeed,
      board,
      counts,
      positionMoments,
      length: length + extra,
      start,
      marketEnd: end,
      end: end + extra,
      moments,
      feed,
      stars,
      selected,
      snaps,
      path,
      activity,
      all,
    }
  }
  if (cast)
    return {
      tape: t,
      trader,
      holders,
      crowd,
      linger,
      showFeed,
      counts,
      positionMoments,
      quoteFrames,
      swing,
      length,
      start,
      end,
      moments,
      feed,
      stars,
      selected: cast,
      snaps,
      path,
      activity,
      all,
    }
  const selected = selection(t, portraitLimit(showFeed))
  for (const id of ids) {
    if (selected.includes(id)) continue
    const j = selected.findLastIndex((s) => !ids.has(s))
    if (j !== -1) selected[j] = id
  }
  const cutoff = new Set<number>([0, positions.length - 1])
  const sampleAt = (at: number) =>
    cutoff.add(Math.max(0, upper(positionMoments, at) - 1))
  for (const i of stars) sampleAt(moments[i])
  if (swing) {
    sampleAt(moments[swing.from])
    sampleAt(moments[swing.to])
  }
  sampleAt(start + 0.12)
  for (let s = start + 0.45; s < end; s += 0.51) sampleAt(s)
  const current = new Map<string, string | undefined>()
  for (const [i, e] of positions.entries()) {
    current.set(e.uid, lanes[i])
    if (!cutoff.has(i)) continue
    const points = new Map<string, Point>()
    for (const side of [1, -1]) {
      const active = selected.filter(
        (id) => current.get(id) === (side === 1 ? 'YES' : 'NO')
      )
      placeCrowd(active, side, snaps.at(-1)!.points, points, showFeed)
    }
    const at =
      positionMoments[i] + (positionMoments[i] < start + 0.16 ? 0.06 : 0.18)
    if (snaps.length > 1 && at - snaps.at(-1)!.at < 0.16) snaps.pop()
    snaps.push({ at, points })
  }
  return {
    tape: t,
    trader,
    crowd,
    linger,
    showFeed,
    counts,
    positionMoments,
    quoteFrames,
    swing,
    length,
    start,
    end,
    moments,
    feed,
    stars,
    selected,
    snaps,
    path,
    activity,
    all,
  }
}
