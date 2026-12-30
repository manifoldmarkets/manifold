import { getStonkDisplayShares } from 'common/stonk'
import type { StonkContract } from 'common/contract'
import type { Market } from './model'
import type { Picture } from './picture'
import type { ChartEvent } from './chart-events'
import { eventOdds } from './chart-events'
import { day, formatTime, zone } from './pacific'
import {
  totalTraders,
  hasPercent,
  num,
  clamp,
  lerp,
  priceLabel,
  upper,
  tradeRaisesYes,
} from './model'
import {
  elapsedClock,
  goal,
  kickoff,
  shareYes,
  traderHistory,
} from './replay-stories'
import { eventLines } from './event-lines'
import { answerLabel, matchResult } from './leaderboard'
import { plainLabel } from './replay-flags'
import { holdersAt } from './holders'
import { profitAxis, spotlightProfit } from './spotlight-profit'

export function positionLabel(market: Market, net: number) {
  const stock = market.outcomeType === 'STONK'
  const size = stock
    ? getStonkDisplayShares(market as StonkContract, Math.abs(net), 2)
    : Math.abs(net)
  const exposure = stock
    ? size
      ? String(size)
      : '<0.001'
    : size < 1
    ? '<1'
    : num(size)
  const side = stock ? (net > 0 ? 'LONG' : 'SHORT') : net > 0 ? 'YES' : 'NO'
  return exposure + ' ' + side + (size === 1 ? ' share' : ' shares')
}

type Line = [number, number][]
const ease = (v: number) => clamp(v) ** 2 * (3 - 2 * clamp(v))
const percent = (q: number) => Math.round(100 * q) + '%'
const pts = (delta: number, precision = 1) => {
  const n = Number(Math.abs(delta * 100).toFixed(precision))
  return (
    (delta < 0 ? '−' : delta > 0 ? '+' : '') +
    (n === 0 && delta !== 0 ? (precision === 2 ? '<0.01' : '<0.1') : n) +
    (n === 1 ? ' pt' : ' pts')
  )
}
const mana = (v: number) =>
  'M' + (Math.abs(v) < 1 ? Number(Math.abs(v).toFixed(2)) : num(Math.abs(v)))
const signedMana = (v: number) =>
  (v >= 0.005 ? '+' : v <= -0.005 ? '−' : '') + mana(v)

const compactMana = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 2,
})
const profitTick = (n: number) =>
  (n > 0 ? '+' : n < 0 ? '−' : '') + 'M' + compactMana.format(Math.abs(n))

function latest(line: Line, t: number) {
  let a = 0,
    b = line.length
  while (a < b) {
    const mid = (a + b) >>> 1
    if (line[mid][0] <= t) a = mid + 1
    else b = mid
  }
  const value = line[a - 1]?.[1]
  return Number.isFinite(value) ? value : undefined
}

export class StoryPicture {
  private prices: Line
  private conviction: Line = []
  private steps: ReturnType<typeof traderHistory>['steps']
  private exposures: number[]
  private exposureTimes: number[]
  private stepTimes: number[]
  private profit?: ReturnType<typeof spotlightProfit>
  private scores: ChartEvent[]
  private pins: number[]
  private range: [number, number]
  constructor(private pic: Picture) {
    const { p, style } = pic
    this.range = [p.start, p.end]
    this.prices = p.path.map(([u, q]) => [lerp(p.start, p.end, u), q])
    if (!p.board)
      for (const e of pic.markers)
        if (e.price != null) this.prices.push([e.cursor, e.price])
    this.prices.sort((a, b) => a[0] - b[0])
    if (style.mode === 'conviction') {
      let last = -1
      p.counts.forEach((v, i) => {
        const share = shareYes(v)
        const bucket = Math.floor(
          (960 * (p.positionMoments[i] - p.start)) / (p.end - p.start)
        )
        if (bucket === last) this.conviction.pop()
        this.conviction.push([p.positionMoments[i], share ?? NaN])
        last = bucket
      })
    }
    const { steps, exposure } = p.trader
      ? traderHistory(p.tape.positions, p.trader, p.tape.book)
      : { steps: [], exposure: [] }
    this.steps = steps
    this.exposures = exposure.map((e) => e.shares)
    this.exposureTimes = exposure.map((e) => p.positionMoments[e.index])
    this.pins = [
      ...Array.from(p.stars, (i) => p.moments[i]),
      ...pic.markers.map((e) => e.cursor),
      p.moments[p.moments.length - 1],
    ].sort((a, b) => a - b)
    this.stepTimes = this.steps.map((s) => p.moments[s.i])
    if (p.trader)
      this.profit = spotlightProfit(p, p.trader, pic.trails, style.profitFocus)
    this.scores = (style.scores ?? []).filter((e) => goal(e.caption))
  }
  private x = (at: number) =>
    163 + (834 * (at - this.range[0])) / (this.range[1] - this.range[0])
  // Put event captions in a separate strip so they cannot cover a profit swing.
  private get top() {
    return this.pic.style.profitFocus && this.pic.markers.length ? 588 : 541
  }
  // Keep the event labels above the crowd. With the log enabled the
  // third log row makes room for the traders.
  get band() {
    const { p, style } = this.pic
    if (!p.holders) return
    const three = style.mode === 'match' && p.tape.book?.answers.length === 3
    const top = this.bottom + (three ? 119 : 76)
    const end = style.showFeed ? 959 : 1064
    return { y: (top + end) / 2, height: end - top, width: three ? 271 : 310 }
  }
  private get bottom() {
    if (this.pic.p.holders) return this.pic.style.showFeed ? 718 : 776
    return this.pic.style.showFeed ? 813 : 973
  }
  private crowd(t: number, i: number, option?: string) {
    const pic = this.pic,
      { p, style, colors } = pic
    const band = this.band
    if (!band || !pic.holders || !p.holders) return
    const { book } = p.tape
    const teams =
      book && (style.mode === 'match' || book.matchup)
        ? book.answers
        : undefined
    const prefix = book && !teams ? option + '/' : ''
    const sides = teams
      ? teams.map((a, j) => ({
          id: a.id,
          name: plainLabel(answerLabel(a)),
          color: colors.series[j],
        }))
      : [
          { id: prefix + 'YES', name: 'YES', color: colors.yes },
          { id: prefix + 'NO', name: 'NO', color: colors.no },
        ]
    const lanes = new Map<
      string,
      { x: number; y: number; color: string; alpha: number }
    >()
    const { y, height } = band
    const three = sides.length === 3
    for (const [j, { id, name, color }] of sides.entries()) {
      const count = num(holdersAt(p.holders, id, i))
      const x = three ? 220 + j * 320 : j === 0 ? 344 : 736
      lanes.set(id, { x, y, color, alpha: 1 })
      if (three) {
        pic.text(
          name + '  ' + count,
          x,
          y - height / 2 - 12,
          32,
          color,
          657,
          'center',
          293
        )
      } else {
        const align = j === 0 ? 'left' : 'right'
        const edge = j === 0 ? 66 : 1014
        pic.text(name, edge, y - 6, 34, color, 670, align, 114)
        pic.text(count, edge, y + 38, 36, colors.ink, 593, align, 114)
      }
      if (j > 0) {
        const mid = three ? x - 160 : 540
        pic.line(mid, y - height * 0.42, mid, y + height * 0.42, colors.rule, 2)
      }
    }
    pic.holders.draw(pic, t, lanes)
  }
  private y(q: number) {
    return this.bottom - (this.bottom - this.top) * q
  }
  private grid(t: number, axis?: ReturnType<typeof profitAxis>) {
    const pic = this.pic
    for (const v of [0, 0.25, 0.5, 0.75, 1]) {
      const amount = axis && axis.bottom + v * 4 * axis.step
      const zero = amount === 0
      pic.text(
        amount == null ? priceLabel(pic.p.tape.market, v) : profitTick(amount),
        139,
        this.y(v) + 9,
        27,
        zero ? pic.colors.ink : pic.colors.slate,
        zero ? 650 : 520,
        'right',
        axis ? 104 : 84
      )
      if (v > 0 && v < 1 && !zero) pic.c.setLineDash([7, 7])
      pic.line(
        163,
        this.y(v),
        997,
        this.y(v),
        zero ? pic.colors.slate + 'a0' : pic.colors.rule,
        zero ? 2.5 : 1.9
      )
      pic.c.setLineDash([])
    }
    pic.with(0.069, () =>
      pic.mark(581, (this.bottom + this.top) / 2, 222, pic.colors.accent)
    )
    pic.line(
      this.x(t),
      this.top,
      this.x(t),
      this.bottom,
      pic.colors.accent + '55',
      2
    )
  }
  private trace(
    line: Line,
    t: number,
    last: number | undefined,
    color: string,
    fill = false
  ) {
    const { c, colors } = this.pic
    const [from] = this.range
    let left = this.x(t),
      pen = false
    c.save()
    c.beginPath()
    c.rect(161, this.top - 6, 843, this.bottom - this.top + 12)
    c.clip()
    c.beginPath()
    for (let k = 0; k < line.length; k++) {
      const [at, q] = line[k]
      if (at > t) break
      if (
        line.length > 2500 &&
        k + 1 < line.length &&
        line[k + 1][0] <= t &&
        Math.floor(this.x(at)) === Math.floor(this.x(line[k + 1][0]))
      )
        continue
      if (!Number.isFinite(q)) {
        pen = false
        continue
      }
      if (at < from) {
        c.moveTo(this.x(at), this.y(q))
        left = this.x(at)
        pen = true
        continue
      }
      if (!pen) c.moveTo(this.x(at), this.y(q))
      else c.lineTo(this.x(at), this.y(q))
      left = Math.min(left, this.x(at))
      pen = true
    }
    if (last != null && Number.isFinite(last)) c.lineTo(this.x(t), this.y(last))
    c.lineWidth = 6.5
    c.strokeStyle = color
    c.stroke()
    if (fill && pen) {
      c.lineTo(this.x(t), this.bottom)
      c.lineTo(left, this.bottom)
      const g = c.createLinearGradient(0, this.top, 0, this.bottom)
      g.addColorStop(0, color + '43')
      g.addColorStop(1, color + '04')
      c.fillStyle = g
      c.fill()
    }
    c.restore()
    if (last != null && Number.isFinite(last)) {
      this.pic.dot(this.x(t), this.y(last), 14, colors.paper)
      this.pic.dot(this.x(t), this.y(last), 10, color)
    }
  }
  private miniProfit(at: number, v: number | undefined, color: string) {
    const pic = this.pic,
      { colors, c, p } = pic
    const current = this.profit?.at(at)
    const start = this.stepTimes[0]
    // Expand the history since entry to fill the available width. Give the
    // first few seconds room to build before scrolling the trace.
    const span = Math.max(at - start, Math.min(3, p.end - p.start))
    const x = (t: number) => 538 + (184 * (t - start)) / span
    const y = (amount: number) => 436 - (50 * amount) / (current?.peak ?? 1)
    c.save()
    c.setLineDash([6, 6])
    pic.line(538, 436, 722, 436, colors.slate + 'aa', 2)
    c.setLineDash([])
    if (this.profit && current && v != null) {
      c.beginPath()
      let pen = false
      for (const point of this.profit.points) {
        if (point.at > at) break
        if (point.at < start) continue
        if (point.profit == null) {
          pen = false
          continue
        }
        if (pen) c.lineTo(x(point.at), y(point.profit))
        else c.moveTo(x(point.at), y(point.profit))
        pen = true
      }
      if (pen) {
        c.lineTo(x(current.at), y(v))
        c.lineTo(x(at), y(v))
      }
      c.strokeStyle = color
      c.lineWidth = 5
      c.lineJoin = 'round'
      c.stroke()
      pic.dot(x(at), y(v), 8, color)
    }
    c.restore()
  }

  private miniOdds(
    line: Line,
    at: number,
    price: number | undefined,
    label: string
  ) {
    const pic = this.pic,
      { c, colors, p } = pic
    const y = (q: number) => 454 - 74 * q
    const start = p.start
    const span = Math.max(at - start, Math.min(3, p.end - p.start))
    const x = (time: number) => 539 + (181 * (time - start)) / span
    c.save()
    c.setLineDash([6, 6])
    pic.line(539, y(0.5), 720, y(0.5), colors.slate + '80', 2)
    c.setLineDash([])
    c.beginPath()
    // Sample by screen position so an answer with thousands of quote changes
    // costs the same to draw as a short market. Never look beyond this frame.
    for (let k = 0; k < 120; k++) {
      const time = start + (span * k) / 120
      if (time >= at) break
      const q = latest(line, time)
      if (q != null) c.lineTo(x(time), y(q))
    }
    if (price != null) c.lineTo(x(at), y(price))
    c.strokeStyle = colors.accent
    c.lineWidth = 5
    c.stroke()
    if (price != null) pic.dot(x(at), y(price), 8, colors.accent)
    c.restore()
    pic.text(label, 630, 486, 31, colors.accent, 632, 'center', 185)
  }

  private profitChart(t: number, at: number) {
    const pic = this.pic,
      { c, colors } = pic
    const current = this.profit?.at(at)
    const axis = profitAxis(current ?? { high: 0, low: 0 })
    this.grid(t, axis)
    const start = this.stepTimes[0]
    if (!this.profit || !current || at < start) return
    const y = (v: number) =>
      this.y((v - axis.bottom) / (axis.top - axis.bottom))
    const zero = y(0)
    const stroke = new Path2D()
    const area = new Path2D()
    let drawing = false,
      right = 0,
      previous = 0
    const close = () => {
      if (!drawing) return
      area.lineTo(right, zero)
      area.closePath()
      drawing = false
    }
    const add = (time: number, v: number) => {
      const px = this.x(time)
      if (!drawing) {
        stroke.moveTo(px, y(v))
        area.moveTo(px, zero)
      } else {
        // A quote that holds for a long time stays flat until the next move.
        if (px - right > 3) {
          stroke.lineTo(px - 2, previous)
          area.lineTo(px - 2, previous)
        }
        stroke.lineTo(px, y(v))
      }
      area.lineTo(px, y(v))
      previous = y(v)
      right = px
      drawing = true
    }
    for (const mark of this.profit.points) {
      if (mark.at > at) break
      if (mark.at < start) continue
      if (mark.profit == null) close()
      else add(mark.at, mark.profit)
    }
    const v = current.profit
    if (v != null) {
      add(Math.max(start, current.at), v)
      add(t, v)
    }
    close()
    const split = (zero - this.top) / (this.bottom - this.top)
    const fill = c.createLinearGradient(0, this.top, 0, this.bottom)
    fill.addColorStop(0, colors.yes + '50')
    fill.addColorStop(split, colors.yes + '09')
    fill.addColorStop(split, colors.no + '09')
    fill.addColorStop(1, colors.no + '50')
    const ink = c.createLinearGradient(0, this.top, 0, this.bottom)
    ink.addColorStop(split - 0.004, colors.yes)
    ink.addColorStop(split, colors.slate)
    ink.addColorStop(split + 0.004, colors.no)
    c.save()
    c.fillStyle = fill
    c.fill(area)
    c.strokeStyle = ink
    c.lineWidth = 6.5
    c.stroke(stroke)
    c.restore()
    if (v != null) {
      const color =
        Math.abs(v) < 0.005 ? colors.slate : v > 0 ? colors.yes : colors.no
      pic.dot(right, y(v), 15, colors.paper)
      pic.dot(right, y(v), 10, color)
    }
  }

  private drawProfit(at: number, showMini: boolean) {
    const pic = this.pic,
      { colors } = pic
    const profit =
      at >= this.stepTimes[0] ? this.profit?.at(at)?.profit : undefined
    const v = profit != null && Math.abs(profit) < 0.005 ? 0 : profit
    const color =
      v == null || v === 0 ? colors.slate : v > 0 ? colors.yes : colors.no
    if (showMini) this.miniProfit(at, v, color)
    pic.text(
      v == null ? '—' : signedMana(v),
      1012,
      438,
      66,
      color,
      686,
      'right',
      274
    )
    pic.cap('Est. P&L', 1012, 487, 30, colors.slate, 'right', 278)
  }
  private descriptor(text: string, color: string, x: number, max = 435) {
    const pic = this.pic
    pic.dot(x + 8, 483, 8, color)
    pic.text(text, x + 28, 494, 33, color, 590, 'left', max - 28)
  }
  draw(
    t: number,
    i: number,
    now: number,
    raw: number,
    shown: number,
    event?: ChartEvent
  ) {
    const pic = this.pic,
      { p, style, colors } = pic
    const { market: m, trades: ts, answer, book } = p.tape
    const { ink, slate, accent, yes, no, series } = colors
    const selected = style.mode
    const last = this.steps[upper(this.stepTimes, t) - 1]
    const option = last?.trade.answerId ?? this.steps[0]?.trade.answerId
    const optionLabel = option ? pic.labels.get(option) : undefined
    const answerName = answer?.text ?? optionLabel
    const stamp = day(now) + '   ' + formatTime.format(now) + ' ' + zone(now)
    pic.text(stamp, 65, 332, 38, ink, 584, 'left', 520)
    const currentScore = this.scores.findLast((e) => e.cursor <= t)
    const score = currentScore && goal(currentScore.caption)
    const scoreTime = event && event.id === currentScore?.id && score?.minute
    const label =
      selected === 'match'
        ? scoreTime
          ? scoreTime + '′'
          : now < kickoff(m)!
          ? 'Pre-match'
          : 'Kickoff ' + elapsedClock(now, kickoff(m)!)
        : answerName
    if (label) pic.text(label, 1013, 332, 38, accent, 630, 'right', 417)
    const base =
      selected === 'spotlight' && book && option
        ? pic.trails?.get(option) ?? []
        : this.prices
    const quote = book ? latest(base, t) : raw
    const at =
      style.smooth && !event
        ? Math.max(
            p.start,
            this.pins[upper(this.pins, t) - 1] ?? 0,
            currentScore?.cursor ?? 0,
            last ? p.moments[last.i] : 0,
            Math.floor(t * 3) / 3
          )
        : t
    this.range = [p.start, p.end]
    const turns = style.turns ?? []
    const move = turns.find(
      (v) => t >= p.moments[v.from] && t < p.moments[v.to] + 0.94
    )
    if (move) {
      const a = p.moments[move.from],
        b = p.moments[move.to]
      const zoom = ease((t - a) / 0.51) * ease((b + 0.94 - t) / 0.52)
      const pad = Math.max(0.42, (b - a) * 0.13)
      this.range = [
        lerp(p.start, Math.max(p.start, a - pad), zoom),
        lerp(p.end, Math.min(p.end, Math.max(t, b + pad)), zoom),
      ]
    }
    const profitFocus =
      selected === 'spotlight' && style.profitFocus && !!p.trader
    if (!profitFocus) this.grid(t)
    let footer = ''
    if (selected === 'match' && book) {
      const teams = book.answers
      const labels = teams.map((a) => answerLabel(a))
      const odds = teams.map((a) => latest(pic.trails?.get(a.id) ?? [], at))
      if (event?.board)
        for (const [k, a] of teams.entries())
          odds[k] =
            event.board.rows.find((r) => r.answer.id === a.id)?.price ?? odds[k]
      for (const [k, a] of teams.entries()) {
        const line = pic.trails?.get(a.id) ?? []
        this.trace(line, t, event ? odds[k] : latest(line, t), series[k])
        const prob = odds[k]
        if (k > 1) continue
        const right = k === 1,
          x = right ? 1013 : 65
        pic.text(labels[k], x, 435, 66, ink, 660, right ? 'right' : 'left', 300)
        pic.text(
          prob == null ? '—' : event ? eventOdds(m, prob) : priceLabel(m, prob),
          x,
          504,
          60,
          series[k],
          670,
          right ? 'right' : 'left',
          290
        )
      }
      pic.text(
        score ? score.score : '–   –',
        540,
        449,
        107 +
          (currentScore && !event
            ? 9 * (1 - ease((t - currentScore.cursor) / 0.34))
            : 0),
        ink,
        665,
        'center',
        297
      )
      pic.cap(
        score ? 'Score' : 'No score yet',
        540,
        499,
        23,
        slate,
        'center',
        275
      )
      footer =
        (event ? 'Match update' : currentScore?.caption) ??
        'Scheduled kickoff · ' +
          formatTime.format(kickoff(m)!) +
          ' ' +
          zone(kickoff(m)!)
      if (teams[2] && odds[2] != null) {
        pic.text(
          labels[2] + ' ' + percent(odds[2]),
          1012,
          this.bottom + (this.band ? 49 : 62),
          34,
          series[2],
          625,
          'right',
          272
        )
      }
    } else if (selected === 'spotlight' && p.trader) {
      const n = upper(this.stepTimes, t)
      const pulse = last ? 1 - ease((t - p.moments[last.i]) / 0.5) : 0
      pic.face(p.trader, 122, 432, 51 + 7 * pulse)
      pic.text(pic.handle(p.trader), 194, 424, 52, ink, 670, 'left', 335)
      const net = this.exposures[upper(this.exposureTimes, t) - 1] ?? 0
      const position = net
        ? positionLabel(m, net)
        : last
        ? 'Flat'
        : 'No position'
      pic.text(
        position,
        195,
        484,
        36,
        net > 0 ? yes : net < 0 ? no : slate,
        591,
        'left',
        334
      )
      this.drawProfit(at, !profitFocus)
      const trade = last?.trade
      const readout = book
        ? event?.board?.rows.find((r) => r.answer.id === option)?.price ??
          latest(base, at)
        : event || p.quoteFrames?.length
        ? raw
        : ts[upper(p.moments, at) - 1]?.price ?? p.tape.open
      const value =
        readout == null
          ? '—'
          : event
          ? eventOdds(m, readout)
          : priceLabel(m, readout)
      const action = trade
        ? (trade.amount < 0 ? 'Last trade · sold ' : 'Last trade · bought ') +
          (m.outcomeType === 'STONK'
            ? trade.side > 0
              ? 'LONG'
              : 'SHORT'
            : trade.side > 0
            ? 'YES'
            : 'NO') +
          ' · ' +
          mana(trade.amount)
        : 'Waiting for first trade'
      if (profitFocus) {
        this.miniOdds(
          base,
          at,
          readout,
          (hasPercent(m) ? 'YES ' : 'Price ') + value
        )
        this.profitChart(t, at)
        footer = action
        const mark = last && this.profit?.at(at)
        if (mark?.profit != null) {
          const y = this.bottom + (this.band ? 49 : 62)
          pic.text(
            'High ' +
              signedMana(mark.high) +
              '   /   Low ' +
              signedMana(mark.low),
            1012,
            y,
            32,
            slate,
            570,
            'right',
            430
          )
        }
      } else {
        this.trace(base, t, quote, accent, true)
        let x0 = -Infinity
        for (let k = 0; k < n; k++) {
          const step = this.steps[k]
          if (book && step.trade.answerId !== option) continue
          const px = this.x(p.moments[step.i])
          if (px - x0 < 6 && k < n - 1) continue
          const y = this.y(step.trade.price),
            r = k === n - 1 ? 12 : 7
          pic.dot(px, y, r + 3, colors.paper)
          pic.dot(px, y, r, tradeRaisesYes(step.trade) ? yes : no)
          x0 = px
        }
        footer = trade
          ? action +
            '   /   ' +
            (hasPercent(m) ? 'YES now ' : 'Price now ') +
            value
          : action
      }
    } else if (selected === 'conviction') {
      const count = p.counts[upper(p.positionMoments, t) - 1]
      const people = count ? shareYes(count) : undefined
      pic.text(
        event ? eventOdds(m, raw) : percent(shown),
        64,
        446,
        103,
        accent,
        670,
        'left',
        448
      )
      const second = colors.dark ? '#FFC568' : '#A55609'
      pic.text(
        people == null ? '—' : event ? eventOdds(m, people) : percent(people),
        1015,
        446,
        103,
        second,
        670,
        'right',
        443
      )
      this.descriptor('Market odds', accent, 67)
      this.descriptor('Holders on YES', second, 750, 270)
      this.trace(base, t, raw, accent, true)
      this.trace(this.conviction, t, people, second)
      footer =
        people == null
          ? 'No open positions'
          : (this.band
              ? 'Share on YES    /    '
              : num(count.yes) +
                ' YES    ·    ' +
                num(count.no) +
                ' NO    /    ') +
            pts(
              event
                ? (Math.round(people * 10000) - Math.round(raw * 10000)) / 10000
                : (Math.round(people * 100) - Math.round(shown * 100)) / 100,
              event ? 2 : 1
            ) +
            ' vs market'
    } else {
      const open = move ? ts[move.from].price : p.tape.open
      const v =
        (move && (i === move.to || i === move.from)) || event ? raw : shown
      // Subtract the numbers the viewer sees, including at chart events.
      const exact =
        event ||
        Math.abs(v - open) < 0.001 ||
        [v, open].some((n) => n < 0.0005 || n > 0.9995)
      const scale = exact ? 10000 : 1000
      const delta = (Math.round(v * scale) - Math.round(open * scale)) / scale
      const label = (n: number) =>
        exact ? eventOdds(m, n) : Math.round(n * 1000) / 10 + '%'
      const emphasis = delta < 0 ? no : yes
      pic.text(
        label(open) + ' → ' + label(v),
        64,
        445,
        95,
        ink,
        662,
        'left',
        622
      )
      pic.text(
        pts(delta, exact ? 2 : 1),
        1012,
        436,
        61,
        emphasis,
        670,
        'right',
        309
      )
      this.descriptor(
        move
          ? 'Turning point ' + (turns.indexOf(move) + 1) + ' of ' + turns.length
          : 'Since opening',
        accent,
        65
      )
      if (move) {
        const mark = this.x(p.moments[move.from])
        pic.c.fillStyle = emphasis + '14'
        pic.c.fillRect(
          mark,
          this.top,
          Math.max(0, this.x(t) - mark),
          this.bottom - this.top
        )
        pic.line(mark, this.top, mark, this.bottom, emphasis + '88', 2)
        pic.dot(mark, this.y(open), 10, emphasis)
      }
      this.trace(base, t, raw, move ? emphasis : accent, true)
      footer = move
        ? 'From ' +
          day(ts[move.from].time) +
          ' · ' +
          formatTime.format(ts[move.from].time) +
          ' ' +
          zone(ts[move.from].time)
        : num(i + 1) + ' of ' + num(ts.length) + ' trades'
    }
    eventLines(
      pic,
      t,
      profitFocus ? 501 : this.top,
      this.bottom,
      163,
      997,
      this.x,
      selected === 'spotlight' && !profitFocus ? option : undefined
    )
    pic.text(
      footer,
      65,
      this.bottom + (this.band ? 49 : 62),
      this.band ? 34 : 36,
      ink,
      550,
      'left',
      profitFocus
        ? 494
        : selected === 'match' && book?.answers.length === 3
        ? 627
        : 943
    )
    this.crowd(t, upper(p.positionMoments, t) - 1, option)
    if (style.showFeed) pic.feed(t, i)
    else {
      pic.line(65, 1099, 1014, 1099, colors.rule)
      pic.signature(
        1192,
        p.trader
          ? num(upper(this.stepTimes, t)) +
              ' of ' +
              num(this.steps.length) +
              ' trader fills'
          : num(i + 1) + ' of ' + num(ts.length) + ' trades'
      )
    }
    pic.ticks(t, 1301)
  }
  outcomeDetail(y: number) {
    const pic = this.pic,
      { p, style, colors } = pic
    if (style.mode === 'conviction') {
      const count = p.counts[upper(p.positionMoments, p.moments.at(-1)!) - 1]
      if (!count) return false
      const people = shareYes(count)
      pic.text(
        people == null
          ? 'No open positions'
          : percent(people) + ' of holders on YES',
        540,
        y,
        64,
        colors.ink,
        621,
        'center',
        937
      )
      pic.text(
        num(count.yes) +
          ' YES   ·   ' +
          num(count.no) +
          ' NO   at the last trade',
        540,
        y + 68,
        39,
        colors.slate,
        497,
        'center',
        918
      )
      return true
    }
    if (p.trader) {
      const value = style.profit
      pic.face(p.trader, 156, y + 9, 65)
      pic.text(pic.handle(p.trader), 250, y, 51, colors.ink, 637, 'left', 423)
      pic.text(
        num(this.steps.length) +
          (this.steps.length === 1 ? ' trade' : ' trades'),
        250,
        y + 56,
        37,
        colors.slate,
        525,
        'left',
        423
      )
      if (value != null) {
        pic.text(
          signedMana(value),
          1001,
          y,
          65,
          value < 0 ? colors.no : value > 0 ? colors.yes : colors.slate,
          661,
          'right',
          316
        )
        pic.cap('Final P&L', 1001, y + 56, 30, colors.slate, 'right', 312)
      }
      return true
    }
    return false
  }
  cover(closing: boolean, dt: number) {
    const pic = this.pic,
      { p, style, colors } = pic
    const m = p.tape.market
    const enter = ease(dt / 0.58)
    if (style.mode === 'match' && p.tape.book) {
      const start = kickoff(m)!
      const last = this.scores.at(-1)
      const score = last && goal(last.caption)?.score
      const { ink, slate, accent, series } = colors
      const teams = p.tape.book.answers.slice(0, 2)
      for (const [i, a] of teams.entries()) {
        const x = i === 0 ? 243 - 85 * (1 - enter) : 837 + 85 * (1 - enter)
        const flag = a.text.match(/\p{Regional_Indicator}{2}/u)?.[0]
        if (flag) pic.text(flag, x + 15, 666, 186, ink, 660, 'center', 292)
        pic.text(
          plainLabel(a.text),
          x,
          flag ? 784 : 672,
          62,
          series[i],
          657,
          'center',
          348
        )
      }
      pic.text(
        closing && score ? score : 'vs',
        540,
        673,
        closing ? 123 : 95,
        ink,
        647,
        'center',
        241
      )
      pic.line(127, 881, 953, 881, colors.rule, 2)
      pic.cap(
        closing ? 'Last recorded score' : 'Scheduled kickoff',
        540,
        closing ? 456 : 975,
        32,
        slate,
        'center'
      )
      pic.text(
        closing ? matchResult(p.tape) : day(start),
        540,
        1086,
        closing ? 76 : 81,
        ink,
        656,
        'center',
        914
      )
      pic.text(
        closing
          ? m.isResolved && m.answers?.some((a) => a.id === m.resolution)
            ? 'Winning answer'
            : num(p.tape.trades.length) + ' trades'
          : formatTime.format(start) + ' ' + zone(start),
        540,
        1161,
        44,
        accent,
        562,
        'center',
        927
      )
      if (!closing) pic.cap('Match commentary', 540, 1279, 26, accent, 'center')
      return true
    }
    if (closing && style.mode === 'conviction') {
      const count = p.counts[upper(p.positionMoments, p.moments.at(-1)!) - 1]
      if (!count) return false
      const people = shareYes(count)
      if (people == null) return false
      const { ink, slate, accent } = colors
      const amber = colors.dark ? '#FFC568' : '#A55609'
      pic.cap('At the last trade', 540, 531, 29, slate, 'center')
      pic.text(
        priceLabel(m, p.tape.trades.at(-1)!.price),
        289,
        719,
        144,
        accent,
        681,
        'center',
        432
      )
      pic.text(percent(people), 791, 719, 144, amber, 681, 'center', 432)
      pic.text('Market odds', 289, 791, 44, accent, 545, 'center', 420)
      pic.text('Holders on YES', 791, 791, 44, amber, 545, 'center', 420)
      pic.line(540, 603, 540, 807, colors.rule, 3)
      pic.text(p.tape.status, 540, 1072, 97, ink, 613, 'center', 930, true)
      pic.text(
        num(count.yes) + ' YES     ·     ' + num(count.no) + ' NO',
        540,
        1168,
        46,
        slate,
        510,
        'center',
        908
      )
      return true
    }
    const user = p.trader
    if (!user || !this.steps.length) return false
    if (!closing) {
      pic.face(user, 540, 662, 158 + 19 * enter)
      pic.text(pic.handle(user), 540, 982, 89, colors.ink, 655, 'center', 924)
      pic.text(
        num(this.steps.length) +
          (this.steps.length === 1 ? ' trade' : ' trades'),
        540,
        1090,
        61,
        colors.accent,
        608,
        'center',
        914
      )
      const from = day(this.steps[0].trade.time),
        to = day(this.steps.at(-1)!.trade.time)
      pic.text(
        from === to ? from : from + '   –   ' + to,
        540,
        1178,
        43,
        colors.slate,
        538,
        'center',
        923
      )
      pic.cap('Trader spotlight', 540, 1280, 26, colors.accent, 'center')
      return true
    }
    pic.face(user, 540, 543, 111)
    pic.text(pic.handle(user), 540, 748, 74, colors.ink, 655, 'center', 924)
    const value = style.profit
    pic.text(
      value == null ? num(this.steps.length) : signedMana(value),
      540,
      937,
      139,
      value == null
        ? colors.accent
        : value < 0
        ? colors.no
        : value > 0
        ? colors.yes
        : colors.slate,
      695,
      'center',
      932
    )
    pic.cap(
      value == null
        ? 'Trades'
        : p.tape.market.isResolved
        ? 'Final market P&L'
        : 'Current market P&L',
      540,
      1009,
      32,
      colors.slate,
      'center',
      900
    )
    pic.text(
      num(this.steps.length) +
        (this.steps.length === 1 ? ' trade  ·  ' : ' trades  ·  ') +
        num(totalTraders(p.tape)) +
        (totalTraders(p.tape) === 1 ? ' market trader' : ' market traders'),
      540,
      1169,
      43,
      colors.slate,
      535,
      'center',
      935
    )
    return true
  }
}
