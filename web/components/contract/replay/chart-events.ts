import type { ChartAnnotation } from 'common/supabase/chart-annotations'
import { marketRange } from './timeline'
import { answerLabel, boardFrames, type BoardFrame } from './leaderboard'
import {
  clamp,
  hasPercent,
  lerp,
  priceLabel,
  upper,
  valid,
  versus,
  type Market,
  type Plan,
} from './model'

export type ChartNote = Pick<
  ChartAnnotation,
  'id' | 'contract_id' | 'event_time' | 'answer_id' | 'text'
>
export type ChartEvent = {
  id: number
  time: number
  caption: string
  cursor: number
  price?: number
  answer?: string
  answerId?: string
  board?: BoardFrame
}
export type MarkerTiming = 'line' | 0 | 1 | 2 | 3
export type ChartTimeline = {
  base: Plan
  events: ChartEvent[]
  starts: number[]
  cursors: number[]
  // Total pause before each card, with one extra entry for the final total.
  delays: number[]
  durations: number[]
}

// Prefer a short, complete thought for the pop-up. Never fetch
// a URL or include a signed query string in the exported video.
export function captionFor(text: string) {
  const links = /https?:\/\/[^\s]+/gi
  const prose = text.replace(links, '').trim().replace(/\s+/g, ' ')
  const first = prose.match(/^.{8,57}?[.!?](?=\s|$)/u)?.[0]
  if (first && prose.length > 58) return first
  const link = text.match(links)?.[0]
  if (link && (prose.length < 22 || prose.length > 58)) {
    try {
      const url = new URL(link)
      const host = url.hostname.replace(/^www\./, '')
      const slug = url.pathname.split('/').filter(Boolean).at(-1) ?? ''
      if (/^[a-z0-9]+(-[a-z0-9]+)+$/i.test(slug) && slug.length <= 58) {
        const title = slug.replaceAll('-', ' ')
        return host.length + title.length + 3 <= 58
          ? host + ' · ' + title
          : title
      }
      if (prose.length < 22)
        return [prose, host].filter(Boolean).join(' · ').slice(0, 58)
    } catch {
      if (!prose) return 'Chart note'
    }
  }
  const chars = Array.from(prose)
  return chars.length <= 58
    ? prose
    : chars
        .slice(0, 57)
        .join('')
        .replace(/\s+\S*$/, '') + '…'
}

export function eventOdds(m: Market, price: number) {
  if (!hasPercent(m)) return priceLabel(m, price)
  if (price > 0 && price < 0.00005) return '<0.01%'
  if (price < 1 && price > 0.99995) return '>99.99%'
  return Number((price * 100).toFixed(2)) + '%'
}

// The note's optional prob_change is the author's estimate of impact.
// Locate the last real quote at or before event_time, never created_time.
export function chartEvents(p: Plan, notes: ChartNote[]): ChartEvent[] {
  if (!notes.length) return []
  const { tape, moments } = p
  const { market, answer, trades, book } = tape
  const times = trades.map((e) => e.time)
  const prices = tape.quotes ?? []
  const quoteTimes = prices.map((q) => q.t)
  const events: ChartEvent[] = []
  const seen = new Set<number>()
  for (const note of [...notes].sort(
    (a, b) => a.event_time - b.event_time || a.id - b.id
  )) {
    const { id, event_time: time, answer_id: answerId } = note
    if (
      note.contract_id !== market.id ||
      seen.has(id) ||
      !note.text?.trim() ||
      !valid(time) ||
      time < market.createdTime ||
      time > tape.loaded ||
      (answerId &&
        !book &&
        answerId !== answer?.id &&
        !(
          answer &&
          versus(market) &&
          market.answers?.some((a) => a.id === answerId)
        )) ||
      (answer?.createdTime != null && time < answer.createdTime)
    )
      continue
    const option = book?.answers.find((a) => a.id === answerId)
    if (book && answerId && (!option || (option.createdTime ?? 0) > time))
      continue
    seen.add(id)
    const i = upper(times, time) - 1
    const from = i < 0 ? answer?.createdTime ?? market.createdTime : times[i]
    const to = times[i + 1] ?? Math.max(from + 1, markerRange(p).end)
    const fraction = clamp((time - from) / Math.max(1, to - from))
    const cursor = lerp(
      moments[i] ?? p.start,
      moments[i + 1] ?? (p.marketEnd ?? p.end) - 0.15,
      fraction
    )
    const price = book
      ? undefined
      : prices[upper(quoteTimes, time) - 1]?.p ?? trades[i]?.price ?? tape.open
    events.push({
      id,
      time,
      price,
      cursor,
      caption: captionFor(note.text),
      answer: option && answerLabel(option),
      answerId: answerId ?? undefined,
    })
  }
  if (book && events.length) {
    const frames = boardFrames(
      book,
      trades,
      moments,
      p.stars,
      p.start,
      p.marketEnd ?? p.end,
      p.crowd,
      p.showFeed,
      undefined,
      events
    )
    for (const [i, event] of events.entries()) {
      event.board = frames[i]
      event.price = frames[i].rows.find(
        (row) => row.answer.id === event.answerId
      )?.price
    }
  }
  return events
}

// An open market can have a close date years into the future. Use the
// imported history as its endpoint, including any gap after the last trade.
export function markerRange(p: Plan) {
  return marketRange(p.tape)
}

// Every consumer of the playhead needs the same wall clock. A split or
// settlement can retire an earlier note even if there hasn't been a fill.
export function frameSnapshot(
  p: Plan,
  at: number,
  latest?: ChartEvent,
  held?: ChartEvent
) {
  let lo = 0,
    hi = p.board?.length ?? 0
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (p.board![mid].at <= at) lo = mid + 1
    else hi = mid
  }
  const boardIndex = lo - 1
  const entry = p.tape.positions[upper(p.positionMoments, at) - 1]
  // Indirect quotes move the selected answer even without a share transfer.
  const lastTrade = p.tape.trades[upper(p.moments, at) - 1]
  lo = 0
  hi = p.quoteFrames?.length ?? 0
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (p.quoteFrames![mid].at <= at) lo = mid + 1
    else hi = mid
  }
  const quote = p.quoteFrames?.[lo - 1]
  const indirect =
    quote && quote.time > (lastTrade?.time ?? 0) ? quote : undefined
  const time = Math.max(
    p.tape.answer?.createdTime ?? p.tape.market.createdTime,
    p.board?.[boardIndex]?.time ?? 0,
    indirect?.time ?? 0,
    entry?.time ?? 0
  )
  const anchor = held ?? (latest && latest.time >= time ? latest : undefined)
  return { boardIndex, anchor, quote: indirect, now: anchor?.time ?? time }
}

// Mirror the date on the preview. In particular, don't interpolate forward
// through a quiet week while the film still shows the previous trade.
export function markerTimeAt(p: Plan, at: number, markers: ChartEvent[]) {
  const { start, end } = markerRange(p)
  if (at >= p.end) return end
  const { time, index } = chartFrame(p.chart, at)
  if (index >= 0) return p.chart!.events[index].time
  const base = p.chart?.base ?? p
  const latest = markers.findLast((e) => e.cursor <= time)
  return clamp(frameSnapshot(base, time, latest).now, start, end)
}

// Only holds shift trades, trade sounds and the closing card. Floating
// callouts use the same cursor and price but leave the film clock alone.
export function withChartEvents(
  base: Plan,
  selected: ChartEvent[],
  timing: MarkerTiming = 0,
  overrides: Record<number, MarkerTiming> = {}
): Plan {
  const events: ChartEvent[] = []
  const starts: number[] = []
  const delays = [0]
  let extra = 0
  for (const event of selected) {
    const hold = overrides[event.id] ?? timing
    if (hold === 'line') continue
    starts.push(event.cursor + extra)
    events.push(event)
    extra += hold
    delays.push(extra)
  }
  if (!events.length) return base
  const cursors = events.map((e) => e.cursor)
  // Yield to the next card, even in a burst. A moving card never covers
  // the outcome. Paused cards at the same instant each get their full turn.
  const durations = starts.map(
    (start, i) =>
      delays[i + 1] - delays[i] ||
      Math.min(1.8, (starts[i + 1] ?? base.end + extra + 0.2) - start)
  )
  const moments = extra
    ? base.moments.map((at) => at + delays[before(cursors, at)])
    : base.moments
  return {
    ...base,
    chart: { base, events, cursors, starts, delays, durations },
    moments,
    length: base.length + extra,
    end: base.end + extra,
  }
}
function before(cursors: number[], at: number) {
  let lo = 0,
    hi = cursors.length
  while (lo < hi) {
    const i = (lo + hi) >>> 1
    if (cursors[i] < at) lo = i + 1
    else hi = i
  }
  return lo
}
export function filmTime(p: Plan, cursor: number) {
  return (
    cursor + (p.chart ? p.chart.delays[before(p.chart.cursors, cursor)] : 0)
  )
}
export function markerPreview(p: Plan, event: ChartEvent) {
  const i = p.chart?.events.findIndex((e) => e.id === event.id) ?? -1
  if (p.chart && i >= 0)
    return p.chart.starts[i] + Math.min(0.42, p.chart.durations[i] / 2)
  return filmTime(p, event.cursor)
}
export function chartFrame(chart: ChartTimeline | undefined, at: number) {
  const i = chart ? upper(chart.starts, at) - 1 : -1
  if (!chart || i < 0) return { time: at, index: -1, elapsed: 0 }
  const elapsed = at - chart.starts[i]
  const duration = chart.durations[i]
  const held = at < chart.starts[i] + (chart.delays[i + 1] - chart.delays[i])
  return {
    time: held ? chart.cursors[i] : at - chart.delays[i + 1],
    index: held ? i : -1,
    elapsed,
    card: elapsed < duration ? { event: chart.events[i], duration } : undefined,
  }
}
