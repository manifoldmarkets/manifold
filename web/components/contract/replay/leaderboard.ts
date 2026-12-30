import type { Crowd } from './crowd'
import type { Answer, Market, Trade, Tape } from './model'
import { marketClock, type PositionEvent, type TimeRange } from './timeline'

export type Quote = {
  time: number
  id: string
  price: number | undefined
  settlement?: boolean
  split?: boolean
}
export type Book = {
  range?: TimeRange
  positions?: PositionEvent[]
  answers: Answer[]
  opening: Map<string, number>
  recordedOpening?: Map<string, number>
  quotes: Quote[]
  matchup: boolean
}

// Small leaderboard trails only need one point per pixel. Full-width stories
// also read the exact odds at arbitrary timestamps, so keep those quotes.
export function answerTrails(
  book: Book,
  trades: Trade[],
  moments: number[],
  start: number,
  end: number,
  precise = false
) {
  const paths = new Map<string, [number, number][]>()
  const put = (id: string, at: number, price: number) => {
    let line = paths.get(id)
    if (!line) {
      line = []
      paths.set(id, line)
    }
    const bucket = Math.floor((250 * (at - start)) / (end - start))
    if (
      !precise &&
      line.length &&
      Math.floor((250 * (line.at(-1)![0] - start)) / (end - start)) === bucket
    )
      line.pop()
    line.push([at, price])
  }
  const cursor = marketClock(trades, moments, start, end, book.range)
  for (const a of book.answers) {
    const initial = (book.recordedOpening ?? book.opening).get(a.id)
    if (initial != null && (a.createdTime ?? 0) <= trades[0].time)
      put(a.id, a.createdTime == null ? start : cursor(a.createdTime), initial)
  }
  for (const q of book.quotes) {
    const at = cursor(q.time)
    // The chart line uses NaN to represent a pen lift across missing data.
    put(q.id, at, q.price ?? NaN)
    if (book.matchup && q.price != null)
      put(
        book.answers[0].id === q.id ? book.answers[1].id : book.answers[0].id,
        at,
        1 - q.price
      )
  }
  return paths
}

export type Ranked = {
  answer: Answer
  rank: number
  price: number | undefined
  people: string[]
  count: number
  color: number
}
export type BoardFrame = {
  at: number
  time: number
  rows: Ranked[]
  total: number
}
export const capacity = 8
const leaders = 3
const spots = capacity - leaders

// A NO on one of two exhaustive answers is equivalent to a YES on its
// opponent. With more answers a NO cannot be attributed to any one rival.
function favorite(net: Map<string, number>, book: Book) {
  const [a, b] = book.answers
  if (book.matchup) {
    const delta = (net.get(a.id) ?? 0) - (net.get(b.id) ?? 0)
    return Math.abs(delta) <= 0.01 ? undefined : delta > 0 ? a.id : b.id
  }
  let top = 0.01,
    id: string | undefined
  for (const [key, value] of net)
    if (value > top) {
      id = key
      top = value
    }
  return id
}

// Compute favorites at execution cadence before any leaderboard sampling.
export function favoriteLanes(book: Book, trades: PositionEvent[]) {
  const net = new Map<string, Map<string, number>>()
  return trades.map((e) => {
    const id = e.answerId!
    const position = net.get(e.uid) ?? new Map<string, number>()
    position.set(id, (position.get(id) ?? 0) + e.shares * e.side)
    net.set(e.uid, position)
    return favorite(position, book)
  })
}

export function answerLabel(a: Answer) {
  return a.shortText?.trim() || a.text.trim() || 'Unnamed answer'
}

export function matchResult({ market, status }: Tape) {
  return status === 'Resolved'
    ? boardResult(market)
    : 'Market ' + status.toLowerCase()
}

export function boardResult(m: Market, leader?: Ranked) {
  const answers = m.answers ?? []
  const winner = answers.find((a) => a.id === m.resolution)
  const winners = answers.filter((a) => a.resolution === 'YES')
  if (m.resolution === 'CANCEL') return 'Canceled'
  if (winner) return answerLabel(winner)
  if (m.isResolved) {
    if (winners.length === 1) return answerLabel(winners[0])
    if (winners.length) return winners.length + ' answers resolved YES'
    return 'Market resolved'
  }
  return leader?.price != null ? answerLabel(leader.answer) : 'Market replay'
}

// Pin the leaders, then rotate through the field. Select the contiguous
// block containing the least recently shown answer, even if its rank changed.
function windowOf(ranked: Ranked[], seen: Map<string, number>, page: number) {
  if (ranked.length <= capacity) return ranked
  let start = leaders
  const lastSeen = (i: number) => seen.get(ranked[i].answer.id) ?? -1
  for (let i = leaders + 1; i < ranked.length; i++)
    if (lastSeen(i) < lastSeen(start)) start = i
  start = Math.min(start, ranked.length - spots)
  const rows = ranked
    .slice(0, leaders)
    .concat(ranked.slice(start, start + spots))
  for (const row of rows) seen.set(row.answer.id, page)
  return rows
}

// Plan at editing cadence, not once per video frame. Each sampled state
// incorporates every intervening fill and all linked price-only updates.
export function boardFrames(
  book: Book,
  trades: Trade[],
  moments: number[],
  stars: Set<number>,
  start: number,
  end: number,
  crowd: Crowd = 'representative',
  showFeed = true,
  lanes = crowd === 'none' ? [] : favoriteLanes(book, book.positions ?? trades),
  notes?: { cursor: number; time: number; answerId?: string }[]
) {
  const limit = showFeed ? 7 : 12
  const pick = new Map<string, string>()
  const fans = new Map<string, Set<string>>()
  // Today's price is not an observed historical price for a chart event.
  const prices = new Map(
    notes ? book.recordedOpening ?? book.opening : book.opening
  )
  const frames: BoardFrame[] = []
  const positions = book.positions ?? trades
  const seen = new Map<string, number>()
  let lastRanks: Ranked[] = []
  const previous = new Map<string, string | undefined>()
  const colors = new Map(book.answers.map((a, i) => [a.id, i]))
  const order = book.answers.slice()
  let i = 0,
    kPosition = 0,
    q = 0,
    page = 0,
    offset = leaders
  const pages = Math.ceil((order.length - leaders) / spots)
  const interval = Math.max(
    1.35,
    Math.min(3, (end - start - 0.6) / Math.max(1, pages))
  )
  const keys = new Set([0, trades.length - 1, ...stars])
  for (let j = 1; j < trades.length; j++)
    if (moments[j] - moments[j - 1] > 0.35) keys.add(j - 1)
  let last = start - 1
  const times = [start - 0.2]
  for (let j = 0; j < trades.length; j++) {
    if (!keys.has(j) && moments[j] - last < 0.44) continue
    if (times.length > 1 && moments[j] - last < 0.26 && !stars.has(j - 1))
      times.pop()
    times.push((last = moments[j]))
  }
  if (order.length > capacity) {
    let k = 0
    const turns: number[] = []
    for (let t = start + interval; t < end - 0.4; t += interval) {
      while (k < times.length && times[k] < t - 0.24) k++
      if (k === times.length || times[k] > t + 0.24) turns.push(t)
    }
    times.push(...turns)
    times.sort((x, y) => x - y)
  }
  // Independent resolutions and splits can occur in a gap with no trade.
  // Include a frame at the change, deduplicating grants to many accounts.
  const extraTimes = new Map<number, number>()
  if (!notes) {
    const changes = new Set<number>()
    if (positions !== trades) {
      for (const e of positions) if (!('price' in e)) changes.add(e.time)
      // Real fills already have sampled frames. Avoid expanding an active
      // market back into a full frame per automatic redemption.
      for (const trade of trades) changes.delete(trade.time)
    }
    for (const q of book.quotes)
      if (q.settlement || q.split) changes.add(q.time)
    if (changes.size) {
      const cursor = marketClock(trades, moments, start, end, book.range)
      for (const time of changes) extraTimes.set(cursor(time), time)
    }
  }
  const visible = (rows: Ranked[]) =>
    rows.map((row) => {
      const holders = fans.get(row.answer.id)
      if (!holders?.size) return row
      if (crowd === 'all') return { ...row, count: holders.size }
      // Keep familiar faces through bursts of activity. Rotate in up to two
      // newcomers per sample, with extra slots for exits and actual switches.
      const prev = frames
        .at(-1)
        ?.rows.find((r) => r.answer.id === row.answer.id)
      const keep = prev?.people.filter((uid) => holders.has(uid)) ?? []
      const latest = [...holders].slice(-limit)
      const arrivals = latest.filter((uid) => !keep.includes(uid))
      const newcomers = arrivals.filter(
        (uid) => previous.has(uid) && previous.get(uid) !== row.answer.id
      )
      const slots = Math.max(limit - keep.length, Math.min(2, newcomers.length))
      const people = slots
        ? keep.concat(arrivals.slice(-slots)).slice(-limit)
        : keep
      return { ...row, people, count: holders.size }
    })
  const pin = (row: Ranked, uid: string) => {
    if (row.people.includes(uid)) return
    if (row.people.length === limit) row.people.shift()
    row.people.push(uid)
  }
  // Paused chart events need their own quote and holder snapshots between
  // regular leaderboard samples, even if there is no trade at event_time.
  const samples =
    notes?.map((note) => note.cursor) ??
    [...new Set([...times, ...extraTimes.keys()])].sort((a, b) => a - b)
  // Before the first trade, show only the original answers. A new
  // listing can have its own frame in the gap before the first fill.
  const opened = book.range?.start ?? 0
  let time = Math.max(
    opened,
    Math.min(...order.map((a) => a.createdTime ?? opened))
  )
  for (const [index, at] of samples.entries()) {
    const note = notes?.[index]
    previous.clear()
    while (i < trades.length && moments[i] <= at) i++
    time =
      note?.time ??
      extraTimes.get(at) ??
      Math.max(time, trades[i - 1]?.time ?? 0)
    const active = i > 0 || !!note || extraTimes.has(at)
    while (
      active &&
      kPosition < positions.length &&
      positions[kPosition].time <= time
    ) {
      const e = positions[kPosition++]
      if (crowd === 'none') continue
      const prev = pick.get(e.uid),
        next = lanes[kPosition - 1]
      if (prev === next) continue
      if (!previous.has(e.uid)) previous.set(e.uid, prev)
      if (prev) fans.get(prev)?.delete(e.uid)
      if (next) {
        pick.set(e.uid, next)
        const holders = fans.get(next) ?? new Set<string>()
        holders.add(e.uid)
        fans.set(next, holders)
      } else pick.delete(e.uid)
    }
    while (active && q < book.quotes.length && book.quotes[q].time <= time) {
      const update = book.quotes[q++]
      if (update.price == null) {
        prices.delete(update.id)
        continue
      }
      prices.set(update.id, update.price)
      if (book.matchup)
        prices.set(
          book.answers[0].id === update.id
            ? book.answers[1].id
            : book.answers[0].id,
          1 - update.price
        )
    }
    // Stable sort retains the previous order when quotes tie.
    order.sort((a, b) => (prices.get(b.id) ?? -1) - (prices.get(a.id) ?? -1))
    const ranked = order
      .filter((a) => (a.createdTime ?? 0) <= time)
      .map(
        (answer, k): Ranked => ({
          answer,
          rank: k + 1,
          price: prices.get(answer.id),
          people: [],
          count: 0,
          color: colors.get(answer.id)!,
        })
      )
    lastRanks = ranked
    let rows = ranked
    if (note && ranked.length > capacity) {
      const focus = ranked.findIndex((row) => row.answer.id === note.answerId)
      const first = Math.max(leaders, focus - spots + 1)
      rows = ranked.slice(0, leaders).concat(ranked.slice(first, first + spots))
    } else if (ranked.length > capacity) {
      const nextPage = Math.max(0, Math.floor((at - start + 0.21) / interval))
      if (nextPage >= page) {
        rows = windowOf(ranked, seen, at)
        offset = rows[leaders].rank - 1
        page = nextPage + 1
      } else
        rows = ranked
          .slice(0, leaders)
          .concat(ranked.slice(offset, offset + spots))
    }
    rows = visible(rows)
    // Reserve a place for the same trader at both ends of a switch.
    const old = frames.at(-1)
    if (!note && old && crowd === 'representative')
      for (const [uid, was] of previous) {
        const now = pick.get(uid)
        if (!was || !now || was === now) continue
        const a = old.rows.find((r) => r.answer.id === was)
        const b = rows.find((r) => r.answer.id === now)
        if (a && b) {
          pin(a, uid)
          pin(b, uid)
        }
      }
    for (const row of rows) seen.set(row.answer.id, at)
    frames.push({
      at,
      time,
      rows,
      total: ranked.length,
    })
  }
  // Hold the final timestamp for extra pages on very large fields
  // or late additions. Never drop an answer to fit the requested duration.
  while (
    !notes &&
    lastRanks.length > capacity &&
    lastRanks.some((row) => !seen.has(row.answer.id))
  ) {
    const at = frames.at(-1)!.at + 1.35
    const rows = visible(windowOf(lastRanks, seen, at))
    frames.push({ at, time, rows, total: lastRanks.length })
  }
  return frames
}
