import type { ChartAnnotation } from 'common/supabase/chart-annotations'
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
export type ChartTimeline = {
  base: Plan
  events: ChartEvent[]
  starts: number[]
  cursors: number[]
}

// Prefer a short, complete thought for the one-second card. Never fetch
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
    const to =
      times[i + 1] ??
      Math.max(
        from + 1,
        market.resolutionTime ?? market.closeTime ?? tape.loaded
      )
    const fraction = clamp((time - from) / Math.max(1, to - from))
    const cursor = lerp(
      moments[i] ?? p.start,
      moments[i + 1] ?? p.end - 0.15,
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
      p.end,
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

// Each selected note inserts one real second. Keep the underlying render
// clock separate so marked trades, board transitions and flights can freeze
// mid-frame without dropping or reordering anything.
export function withChartEvents(base: Plan, events: ChartEvent[]): Plan {
  if (!events.length) return base
  const cursors = events.map((e) => e.cursor)
  const starts = cursors.map((at, i) => at + i)
  const moments = base.moments.map((at) => at + before(cursors, at))
  return {
    ...base,
    chart: { base, events, cursors, starts },
    moments,
    length: base.length + events.length,
    end: base.end + events.length,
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
  return cursor + (p.chart ? before(p.chart.cursors, cursor) : 0)
}
export function chartFrame(chart: ChartTimeline | undefined, at: number) {
  if (!chart) return { time: at, index: -1, elapsed: 0 }
  const index = upper(chart.starts, at) - 1
  const elapsed = at - chart.starts[index]
  return index >= 0 && elapsed < 1
    ? { time: chart.cursors[index], index, elapsed }
    : { time: at - (index + 1), index: -1, elapsed: 0 }
}
