import {
  clamp,
  lerp,
  num,
  priceLabel,
  closingFacts,
  readableOdds,
  tradeRaisesYes,
  impactLabel,
  impactOdds,
  upper,
  totalTraders,
  type Plan,
  type Trade,
} from './model'
import {
  chartFrame,
  eventOdds,
  type ChartEvent,
  type ChartTimeline,
} from './chart-events'
import { eventLines } from './event-lines'
import { StoryPicture } from './story-picture'
import {
  goalReversals,
  modes,
  type Move,
  type ReplayMode,
} from './replay-stories'
import { day, formatTime, zone } from './pacific'
import { bounds } from './crowd'
import { crossingRadius } from './holders'
import { HolderPicture } from './holder-picture'
import { cache } from './market'
import { MANIFOLD_LOGO_PATH } from 'web/components/icons/logo-icon'
import { answerLabel, answerTrails, boardResult } from './leaderboard'
import { drawBoard } from './board-picture'
import {
  drawFlagLabel,
  hasFlag,
  labelWidth,
  type FlagImages,
} from './replay-flags'
import { palette, type Theme } from './themes'
const ease = (x: number) => {
  const t = clamp(x)
  return t * t * t * (10 + t * (6 * t - 15))
}
const pop = (s: number, k = 222, d = 22, m = 0.95) => {
  const t = Math.max(0, s),
    z = d / (2 * m),
    w = Math.sqrt(k / m - z * z)
  return 1 - Math.exp(-z * t) * (Math.cos(w * t) + (z / w) * Math.sin(w * t))
}
const tau = 2 * Math.PI
const brand = new Path2D(MANIFOLD_LOGO_PATH)
const hash = (str: string) =>
  [...str].reduce((a, x) => (Math.imul(41, a) + x.charCodeAt(0)) | 0, 0) >>> 0
export const amount = (v: number) =>
  Math.abs(v) < 0.01
    ? 'M<0.01'
    : 'M' +
      Math.abs(v).toLocaleString('en-US', {
        maximumFractionDigits: Math.abs(v) < 10 ? 2 : 0,
      })
export type Style = {
  mode?: ReplayMode
  profit?: number
  profitFocus?: boolean
  showLastTrade?: boolean
  turns?: Move[]
  markers?: ChartEvent[]
  scores?: ChartEvent[]
  flags?: FlagImages
  noBubbles?: boolean
  tradeFocus?: boolean
  theme: Theme
  title: string
  private: boolean
  enlargeSwitches: boolean
  smooth: boolean
  captions: Record<number, string>
  labels?: Record<number, string>
  labelHeights?: Record<number, number>
  credit?: string
  showFeed: boolean
}
// Shared by the immediate title preview and the full replay. Drawing a
// preview never requires simulated trades or an incomplete playback plan.
export class ReplayArt {
  c: CanvasRenderingContext2D
  colors: ReturnType<typeof palette>
  layout = new Map<string, { sz: number; lines: string[] }>()
  constructor(canvas: HTMLCanvasElement, readonly style: Style) {
    this.c = canvas.getContext('2d', { alpha: false })!
    this.colors = palette(style.theme)
  }
  background() {
    const c = this.c
    c.scale(c.canvas.width / 1080, c.canvas.height / 1350)
    c.lineCap = 'round'
    c.lineJoin = 'round'
    c.fillStyle = this.colors.paper
    c.fillRect(0, 0, 1080, 1350)
    const { backdrop } = this.style.theme
    if (backdrop === 'Glow') {
      const g = c.createRadialGradient(1110, -70, 0, 1110, -70, 1090)
      g.addColorStop(0, this.colors.accent + '20')
      g.addColorStop(1, this.colors.accent + '00')
      c.fillStyle = g
      c.fillRect(0, 0, 1080, 1350)
    } else if (backdrop === 'Grid') {
      this.with(0.055, () => {
        c.strokeStyle = this.colors.slate
        c.lineWidth = 1
        c.beginPath()
        for (let i = 0; i < 1350; i += 60) {
          c.moveTo(i, 0)
          c.lineTo(i, 1350)
          c.moveTo(0, i)
          c.lineTo(1080, i)
        }
        c.stroke()
      })
    }
  }
  set(sz: number, w: number, serif = false, tracking = -0.036) {
    const classic = serif && this.style.theme.type === 'Serif'
    if (serif && !classic) w = 620
    this.c.font = classic
      ? 'normal ' + sz + 'px Georgia,serif'
      : w + ' ' + sz + 'px ReplayGeist, Arial, sans-serif'
    this.c.letterSpacing = tracking * sz + 'px'
  }
  text(
    str: string,
    x: number,
    y: number,
    sz: number,
    color = this.colors.ink,
    w = 560,
    align: CanvasTextAlign = 'left',
    max = 954,
    serif = false,
    track = -0.036
  ) {
    const c = this.c
    this.set(sz, w, serif, track)
    c.textAlign = align
    c.fillStyle = color
    if (hasFlag(str)) drawFlagLabel(c, str, x, y, sz, max, this.style.flags)
    else c.fillText(str, x, y, max)
  }
  cap(
    s: string,
    x: number,
    y: number,
    sz = 25,
    color = this.colors.slate,
    align: CanvasTextAlign = 'left',
    max = 956
  ) {
    this.text(s.toUpperCase(), x, y, sz, color, 558, align, max, false, 0.056)
  }
  line(x: number, y: number, xx: number, yy: number, color: string, w = 2) {
    const c = this.c
    c.beginPath()
    c.moveTo(x, y)
    c.lineTo(xx, yy)
    c.strokeStyle = color
    c.lineWidth = w
    c.stroke()
  }
  dot(x: number, y: number, r: number, color: string) {
    if (r <= 0) return
    const c = this.c
    c.fillStyle = color
    c.beginPath()
    c.arc(x, y, r, 0, tau)
    c.fill()
  }
  with(a: number, act: () => void) {
    if (a < 0.002) return
    this.c.save()
    this.c.globalAlpha *= clamp(a)
    act()
    this.c.restore()
  }
  title(
    s: string,
    y: number,
    sz: number,
    rows: number,
    width = 949,
    mid = false
  ) {
    const wrap = this.titleLines(s, sz, rows, width)
    const f = wrap.sz
    wrap.lines.forEach((v, j) =>
      this.text(
        v,
        mid ? 540 : 65,
        y + (0.32 + (j - (wrap.lines.length - 1) / 2) * 1.045) * f,
        f,
        this.colors.ink,
        460,
        mid ? 'center' : 'left',
        width,
        true,
        -0.042
      )
    )
  }
  titleLines(s: string, sz: number, rows: number, width: number) {
    const key = JSON.stringify([s, sz, rows, width])
    let wrap = this.layout.get(key)
    if (!wrap) {
      let lines: string[] = []
      for (; sz >= 27; sz -= 2) {
        this.set(sz, 440, true, -0.042)
        lines = []
        let curr = ''
        for (const word of s.trim().split(/\s+/)) {
          const l = curr ? curr + ' ' + word : word
          if (curr && labelWidth(this.c, l, sz, this.style.flags) > width) {
            lines.push(curr)
            curr = word
          } else curr = l
        }
        if (curr) lines.push(curr)
        if (lines.length <= rows) break
      }
      if (lines.length > rows) {
        lines = lines.slice(0, rows)
        lines[rows - 1] = lines[rows - 1].slice(0, 60) + '…'
      }
      wrap = { sz, lines }
      this.layout.set(key, wrap)
    }
    return wrap
  }
  mark(x: number, y: number, w: number, color: string) {
    const c = this.c
    c.save()
    c.translate(x, y)
    c.scale(w / 20, w / 20)
    c.translate(-12, -12.5)
    c.lineWidth = 0.91
    c.strokeStyle = color
    c.stroke(brand)
    c.restore()
  }
  header(label: string) {
    const { accent, ink, rule } = this.colors
    this.mark(103, 66, 78, accent)
    this.text('MANIFOLD', 163, 81, 45, ink, 630, 'left', 320, false, 0.026)
    this.cap(label, 1015, 80, label.length > 20 ? 23 : 27, accent, 'right', 480)
    this.line(64, 119, 1016, 119, rule, 2)
    this.line(64, 119, 141, 119, accent, 4)
  }
  dial(dt: number) {
    const c = this.c
    c.shadowColor = '#25328f29'
    c.shadowBlur = 39
    c.shadowOffsetY = 23
    this.dot(0, 0, 187, this.colors.dial)
    c.shadowColor = 'transparent'
    c.lineWidth = 3
    c.strokeStyle = this.colors.rule
    c.beginPath()
    c.arc(0, 0, 173, 0, tau)
    c.stroke()
    for (let i = 0; i < 72; i++) {
      const h = tau * (i / 72) + 0.065 * dt,
        s = i % 6 === 0 ? 144 : 155
      this.line(
        s * Math.cos(h),
        s * Math.sin(h),
        161 * Math.cos(h),
        161 * Math.sin(h),
        this.colors.rule,
        i % 6 ? 1.6 : 3
      )
    }
  }
  heading(head: string, a?: string) {
    this.title(head, a ? 247 : 272, a ? 69 : 82, 3, 931, true)
    if (a) this.text(a, 540, 407, 39, this.colors.accent, 624, 'center', 916)
  }
  draft(
    question: string,
    createdTime: number,
    traders: number,
    answer?: string
  ) {
    const { c, colors } = this
    c.save()
    this.background()
    this.header('Market replay')
    this.heading(this.style.title || question, answer)
    c.save()
    c.translate(540, answer ? 718 : 691)
    if (this.style.noBubbles) c.scale(1.28, 1.28)
    else {
      c.beginPath()
      c.ellipse(0, 0, 422, 192, -0.24, 0, tau)
      c.lineWidth = 2
      c.strokeStyle = colors.rule
      c.stroke()
      for (let i = 0; i < 18; i++) {
        const angle = (tau * i) / 18 + 0.29
        const x = 422 * Math.cos(angle),
          y = 192 * Math.sin(angle)
        this.dot(
          x * Math.cos(-0.24) - y * Math.sin(-0.24),
          y * Math.cos(-0.24) + x * Math.sin(-0.24),
          9 + 6 * (1 + Math.sin(angle)),
          i % 3 === 0 ? colors.accent : colors.rule
        )
      }
    }
    this.dial(0)
    this.mark(0, 0, 209, colors.accent)
    c.restore()
    this.text(
      num(traders) + (traders === 1 ? ' trader' : ' traders'),
      540,
      1094,
      80,
      colors.ink,
      592,
      'center',
      940
    )
    this.text(
      'Opened ' + day(createdTime),
      540,
      1182,
      47,
      colors.slate,
      470,
      'center',
      927
    )
    this.cap('Theme preview', 540, 1280, 26, colors.accent, 'center')
    c.restore()
  }
}

export class Picture extends ReplayArt {
  p: Plan
  readonly length: number
  private feature?: StoryPicture
  readonly markers: ChartEvent[]
  private chart?: ChartTimeline
  private event?: ChartEvent
  movingLabel?: { id: number; height?: number }
  reversedAt: Map<number, number>
  private markerTimes: number[]
  private elapsed = 0
  private readout?: (t: number) => number
  private path: Plan['path']
  trails?: ReturnType<typeof answerTrails>
  boardT: number[]
  labels = new Map<string, string>()
  feedT: number[]
  snapT: number[]
  holders?: HolderPicture
  nameIds: Map<string, number>
  discs = new Map<
    string,
    { im: HTMLCanvasElement | undefined; canvas: HTMLCanvasElement }
  >()
  constructor(canvas: HTMLCanvasElement, plan: Plan, style: Style) {
    super(canvas, style)
    this.length = plan.length
    this.chart = plan.chart
    this.markers = style.markers ?? plan.chart?.events ?? []
    this.markerTimes = this.markers.map((e) => e.cursor)
    this.reversedAt = goalReversals(style.scores ?? this.markers)
    const p = plan.chart?.base ?? plan
    this.p = p
    if (style.smooth && !p.board) this.readout = readableOdds(p, this.chart)
    this.path = p.path
    if (this.markers.length && !p.board) {
      this.path = [...p.path]
      for (const e of this.markers)
        if (e.price != null)
          this.path.push([(e.cursor - p.start) / (p.end - p.start), e.price])
      this.path.sort((a, b) => a[0] - b[0])
    }
    if (
      (p.crowd === 'none' ||
        style.mode === 'match' ||
        style.mode === 'spotlight') &&
      p.tape.book
    )
      this.trails = answerTrails(
        p.tape.book,
        p.tape.trades,
        p.moments,
        p.start,
        p.end,
        style.mode === 'match' || style.mode === 'spotlight'
      )
    if (style.mode && style.mode !== 'history')
      this.feature = new StoryPicture(this)
    this.boardT = p.board?.map((s) => s.at) ?? []
    for (const a of p.tape.market.answers ?? [])
      this.labels.set(a.id, answerLabel(a))
    this.feedT = p.feed.map((i) => p.moments[i])
    this.snapT = p.snaps.map((s) => s.at)
    if (p.holders)
      this.holders = new HolderPicture(
        p.holders,
        style.showFeed,
        !!p.board,
        style.enlargeSwitches && !style.private,
        this.feature?.band
      )
    this.nameIds = new Map(
      [...new Set(p.tape.trades.map((t) => t.uid))].map((id, i) => [id, i + 1])
    )
  }
  handle(id: string) {
    return this.style.private
      ? 'Trader ' + num(this.nameIds.get(id) ?? 0)
      : cache.get(id)?.name
      ? '@' + cache.get(id)!.name
      : 'Trader ' + num(this.nameIds.get(id) ?? 0)
  }
  // Keep tiny thumbnails out of the high-resolution log/cover cache.
  smallDiscs = new Map<
    string,
    { im: HTMLCanvasElement | undefined; canvas: HTMLCanvasElement }
  >()
  face(id: string, x: number, y: number, r: number) {
    if (!(r > 1)) return
    const src = this.style.private ? undefined : cache.get(id)?.img
    const tag = this.handle(id) + ':' + id
    const small = r < 24
    const store = small ? this.smallDiscs : this.discs
    let disc = store.get(tag)
    if (!disc || disc.im !== src) {
      const d = document.createElement('canvas')
      const scale = small ? 0.25 : id === this.p.trader ? 2 : 1
      d.width = d.height = 216 * scale
      const c = d.getContext('2d')!
      c.scale(scale, scale)
      c.translate(108, 103)
      c.beginPath()
      c.arc(0, 0, 84, 0, tau)
      if (!this.holders || !small) {
        c.shadowColor = '#1922184a'
        c.shadowBlur = 11
        c.shadowOffsetY = 8
      }
      c.fillStyle = '#fff'
      c.fill()
      c.shadowColor = 'transparent'
      c.beginPath()
      c.arc(0, 0, 79, 0, tau)
      c.clip()
      const pal = [
        '#d4e6f3',
        '#e0cec1',
        '#cdd3fb',
        '#f5cf8a',
        '#edd5d0',
        '#b6d7cf',
        '#e2d4eb',
        '#dce2c2',
      ]
      c.fillStyle = pal[hash(id) % pal.length]
      c.fillRect(-80, -80, 160, 160)
      if (src) c.drawImage(src, -80, -80, 160, 160)
      else {
        const name = this.handle(id),
          label = name.startsWith('@')
            ? [...name.slice(1)].slice(0, 2).join('').toUpperCase()
            : String(this.nameIds.get(id) ?? '')
        c.font = '600 76px ReplayGeist,Arial'
        c.textAlign = 'center'
        c.fillStyle = '#182438'
        c.fillText(label, 0, 26, 130)
      }
      disc = { im: src, canvas: d }
      if (!small && store.size > 330) store.delete(store.keys().next().value!)
      store.set(tag, disc)
    }
    this.c.drawImage(
      disc.canvas,
      x - (108 * r) / 84,
      y - (103 * r) / 84,
      (216 * r) / 84,
      (216 * r) / 84
    )
  }
  shorten(s: string, width: number, size: number, weight: number) {
    this.set(size, weight)
    if (labelWidth(this.c, s, size, this.style.flags) <= width) return s
    const chars = Array.from(s)
    let a = 0,
      b = chars.length
    while (a < b) {
      const mid = Math.ceil((a + b) / 2)
      if (
        labelWidth(
          this.c,
          chars.slice(0, mid).join('') + '…',
          size,
          this.style.flags
        ) <= width
      )
        a = mid
      else b = mid - 1
    }
    return chars.slice(0, a).join('') + '…'
  }
  private resolved(
    facts: NonNullable<ReturnType<typeof closingFacts>>,
    dt: number
  ) {
    const { p, colors } = this
    const { outcome, resolvedAt, lastTrade } = facts
    const label = p.tape.book ? boardResult(p.tape.market) : outcome
    const decisive = outcome === 'YES' || outcome === 'NO'
    const ink =
      outcome === 'YES' ? colors.yes : outcome === 'NO' ? colors.no : colors.ink
    const caption = label === 'Canceled' ? 'Market' : 'Resolved'
    this.cap(
      caption + (resolvedAt ? '  ·  ' + day(resolvedAt) : ''),
      540,
      520,
      39,
      colors.slate,
      'center',
      906
    )
    this.with(1, () => {
      const size = 0.92 + 0.08 * pop(dt, 160, 20, 1)
      this.c.translate(540, 676)
      this.c.scale(size, size)
      this.c.translate(-540, -676)
      if (decisive)
        this.text(
          outcome,
          540,
          793,
          321,
          ink,
          719,
          'center',
          912,
          false,
          -0.065
        )
      else this.title(label ?? 'Market resolved', 674, 133, 2, 921, true)
    })
    this.line(125, 866, 955, 866, colors.rule)
    const y = lastTrade ? 981 : 1024
    if (!this.feature?.outcomeDetail(y)) {
      const count = totalTraders(p.tape)
      const n = p.tape.trades.length
      this.text(
        num(n) +
          (n === 1 ? ' trade' : ' trades') +
          '   ·   ' +
          num(count) +
          (count === 1 ? ' trader' : ' traders'),
        540,
        y + 17,
        56,
        colors.ink,
        550,
        'center',
        924
      )
    }
    if (lastTrade)
      this.text(
        'Last market trade  ·  ' +
          lastTrade.price +
          '  ·  ' +
          day(lastTrade.time) +
          '  ' +
          formatTime.format(lastTrade.time) +
          ' ' +
          zone(lastTrade.time),
        540,
        1151,
        39,
        colors.slate,
        514,
        'center',
        938
      )
    this.credit()
  }
  cover(t: number, closing: boolean) {
    const p = this.p,
      { market: m, answer: a } = p.tape
    const c = this.c,
      head = this.style.title || m.question
    const swing = closing || this.feature ? undefined : p.swing,
      ts = p.tape.trades,
      dt = t - (closing ? p.end : 0)
    const from = swing ? ts[swing.from].price : p.tape.open,
      to = swing ? ts[swing.to].price : p.tape.last
    const book = p.tape.book
    const leader = p.board?.at(-1)?.rows[0]
    const result = book && boardResult(m, leader)
    const decided = m.isResolved || !!m.resolution
    const lastLeader = closing && book && !decided && leader?.price != null
    const value = book
      ? lastLeader
        ? leader!.price!
        : 1
      : closing
      ? p.tape.last
      : from
    const score =
      book && !lastLeader
        ? num(closing ? ts.length : book.answers.length)
        : priceLabel(m, value)
    const count = totalTraders(p.tape)
    const ids = p.selected.slice(0, 23),
      y = a ? 718 : 691
    this.heading(head, a?.text)
    const facts = closing && closingFacts(p.tape, this.style.showLastTrade)
    if (facts && this.style.mode !== 'match') {
      this.resolved(facts, dt)
      return
    }
    if (this.feature?.cover(closing, dt)) {
      if (closing) this.credit()
      return
    }
    const mt = closing ? p.tape.trades.at(-1)!.time : p.tape.trades[0].time
    const orbit = (front: boolean) => {
      ids.forEach((id, i) => {
        const angle = (i / ids.length) * tau + 0.37 * dt + 0.31
        if (Math.sin(angle) > 0 !== front) return
        const h = Math.sin(angle),
          x = Math.cos(angle)
        this.face(
          id,
          540 + 413 * x,
          y + 206 * h - 105 * x,
          (39 + 12 * h) * clamp(pop(dt + 0.29 - 0.009 * i), 0, 1.09)
        )
      })
    }
    orbit(false)
    c.save()
    c.translate(540, y)
    const b = (p.crowd === 'none' ? 1.28 : 0.995) + 0.017 * Math.cos(dt * 2.8)
    c.scale(b, b)
    this.dial(dt)
    c.beginPath()
    c.arc(
      0,
      0,
      173,
      -Math.PI / 2,
      -Math.PI / 2 + tau * clamp(value * pop(dt + 0.13, 126, 20, 1))
    )
    c.strokeStyle = this.colors.accent
    c.lineWidth = 8
    c.stroke()
    this.text(score, 0, 26, 99, this.colors.accent, 629, 'center', 258)
    this.cap(
      book
        ? closing
          ? lastLeader
            ? 'Top odds'
            : ts.length === 1
            ? 'Trade'
            : 'Trades'
          : 'Answers'
        : closing
        ? 'Last price'
        : swing
        ? day(ts[swing.from].time)
        : 'At open',
      0,
      78,
      20,
      this.colors.slate,
      'center',
      203
    )
    c.restore()
    orbit(true)
    if (swing) {
      this.text(
        priceLabel(m, from) + ' to ' + priceLabel(m, to),
        540,
        1097,
        109,
        this.colors.ink,
        635,
        'center',
        938
      )
      c.save()
      c.translate(540, 1187)
      c.transform(1, 0, -0.153, 1, 0, 0)
      this.text(
        'in ' + swing.duration + '.',
        0,
        0,
        77,
        this.colors.accent,
        460,
        'center',
        920,
        true
      )
      c.restore()
      this.cap('Follow the odds', 540, 1282, 26, this.colors.slate, 'center')
    } else if (!closing) {
      this.text(
        num(count) + ' ' + (count === 1 ? 'trader' : 'traders'),
        540,
        1094,
        94,
        this.colors.ink,
        592,
        'center',
        940
      )
      this.text(
        day(mt) +
          (day(mt) === day(ts.at(-1)!.time)
            ? ''
            : '   –   ' + day(ts.at(-1)!.time)),
        540,
        1182,
        47,
        this.colors.slate,
        470,
        'center',
        927
      )
      this.cap(
        this.feature && this.style.mode
          ? modes[this.style.mode]
          : book
          ? 'Watch the rankings change'
          : 'Watch the market move',
        540,
        1280,
        26,
        this.colors.accent,
        'center'
      )
    } else {
      const outcome =
        p.tape.status === 'Closed' ? 'Trading closed' : 'Still trading'
      if (result) {
        this.cap(
          'Highest odds at last trade',
          540,
          1001,
          23,
          this.colors.accent,
          'center'
        )
        this.title(result, 1074, 77, 2, 930, true)
      } else
        this.text(
          outcome,
          540,
          1099,
          99,
          this.colors.ink,
          580,
          'center',
          936,
          true
        )
      this.text(
        num(ts.length) +
          (ts.length === 1 ? ' trade' : ' trades') +
          '   ·   ' +
          num(count) +
          (count === 1 ? ' trader' : ' traders'),
        540,
        1185,
        46,
        this.colors.slate,
        448,
        'center',
        933
      )
      this.credit()
    }
  }
  credit() {
    const credit = !this.style.private && this.style.credit
    if (credit)
      this.text(
        'Replay by @' + credit,
        540,
        1233,
        34,
        this.colors.ink,
        545,
        'center',
        885
      )
    const baseline = credit ? 1304 : 1283
    this.mark(304, baseline - 18, 65, this.colors.accent)
    this.text(
      'manifold.markets',
      567,
      baseline,
      54,
      this.colors.accent,
      651,
      'center',
      443
    )
  }
  signature(y: number, caption?: string) {
    const { accent, slate } = this.colors
    this.mark(89, y - 10, 47, accent)
    this.text('manifold.markets', 122, y, 35, accent, 660, 'left', 277)
    if (caption) this.cap(caption, 1013, y - 2, 24, slate, 'right', 553)
  }
  get feedTop() {
    if (this.feature?.band) return 979
    // Trade focus gains up to three extra rows. Keep every leaderboard legible.
    const n = Math.min(8, this.p.tape.book?.answers.length ?? 0)
    const extra = this.style.tradeFocus
      ? Math.min(3, Math.floor((520 - 54 * n) / 74))
      : 0
    return 905 - Math.max(0, extra) * 74
  }
  graph(t: number, idx: number, quote: number, y: number, height = 108) {
    const c = this.c,
      p = this.p
    const wide = p.crowd === 'none'
    const tagged = !wide && this.markers.length > 0 && !p.tape.answer
    const x0 = wide ? 164 : tagged ? 68 : 448,
      x1 = 1001,
      y0 = y + 80
    const f = clamp((t - p.start) / (p.end - p.start))
    const x = x0 + f * (x1 - x0),
      ey = y0 - quote * height
    const steps = wide && height > 280 ? 4 : 2
    for (let i = 0; i <= steps; i++) {
      const at = y0 - (i * height) / steps
      if (i && i < steps) c.setLineDash([7, 7])
      this.line(x0, at, x1, at, this.colors.rule, 1.7)
      c.setLineDash([])
      if (wide)
        this.text(
          priceLabel(p.tape.market, i / steps),
          141,
          at + 9,
          29,
          this.colors.slate,
          505,
          'right',
          84
        )
    }
    if (wide) {
      this.line(x, y0 - height, x, y0, this.colors.accent + '45', 2)
    }
    if (p.swing && idx >= p.swing.from) {
      const start =
        x0 +
        ((x1 - x0) * (p.moments[p.swing.from] - p.start)) / (p.end - p.start)
      const last =
        x0 + ((x1 - x0) * (p.moments[p.swing.to] - p.start)) / (p.end - p.start)
      c.fillStyle = this.colors.accent + '16'
      c.fillRect(start, y0 - height, Math.min(last, x) - start, height)
      this.line(start, y0 - height, start, y0, this.colors.accent + '54', 1.2)
      if (idx >= p.swing.to)
        this.line(last, y0 - height, last, y0, this.colors.accent + '54', 1.2)
    }
    this.with(0.12, () =>
      this.mark(
        (x0 + x1) / 2,
        y0 - height / 2,
        wide ? Math.min(250, height * 0.92) : 122,
        this.colors.accent
      )
    )
    const path = new Path2D()
    path.moveTo(x0, y0 - p.tape.open * height)
    for (const [u, q] of this.path) {
      if (u > f) break
      path.lineTo(x0 + u * (x1 - x0), y0 - q * height)
    }
    path.lineTo(x, ey)
    c.lineWidth = wide ? 7 : 5.4
    c.strokeStyle = this.colors.accent
    c.stroke(path)
    const g = c.createLinearGradient(0, y0 - height, 0, y0)
    g.addColorStop(0, this.colors.accent + '40')
    g.addColorStop(1, this.colors.accent + '03')
    c.fillStyle = g
    path.lineTo(x, y0)
    path.lineTo(x0, y0)
    path.closePath()
    c.fill(path)
    eventLines(
      this,
      t,
      y0 - height,
      y0,
      x0,
      x1,
      (at) => x0 + ((x1 - x0) * (at - p.start)) / (p.end - p.start),
      undefined,
      true,
      tagged
    )
    for (const e of this.markers) {
      if (e.cursor > t) break
      if (e.price == null) continue
      const px = x0 + ((x1 - x0) * (e.cursor - p.start)) / (p.end - p.start)
      const py = y0 - e.price * height
      this.dot(px, py, 10, this.colors.paper)
      this.dot(px, py, 6, this.colors.ink)
    }
    if (this.event) {
      const pulse = 1 - (1 - clamp(this.elapsed)) ** 3
      this.line(x, y0 - height - 6, x, y0 + 4, this.colors.accent + '88', 2.5)
      this.dot(x, ey, 18 + 23 * pulse, this.colors.accent + '28')
      this.dot(x, ey, 19, this.colors.ink)
    } else this.dot(x, ey, 18 + 5 * Math.sin(6 * t), this.colors.accent + '23')
    this.dot(x, ey, 13, this.colors.paper)
    this.dot(x, ey, 10, this.colors.accent)
    const mark = idx >= 0 && p.stars.has(idx)
    if (mark)
      this.dot(x, ey, 27 + 6 * Math.cos(t * 7), this.colors.accent + '13')
  }
  bubbles(t: number) {
    if (this.holders) return this.holders.sides(this, t)
    const p = this.p,
      c = this.c
    const j = clamp(upper(this.snapT, t - 0.11), 1, p.snaps.length - 1)
    const prev = p.snaps[j - 1],
      cur = p.snaps[j]
    const delta = cur.at - prev.at
    const phase = clamp(
      (t - (cur.at - Math.min(0.5, delta * 0.75) + 0.11)) /
        Math.min(0.49, delta * 0.75)
    )
    const { y: middle, height } = bounds(this.style.showFeed)
    const entries: Array<{
      id: string
      r: number
      x: number
      y: number
      h: number
      sign: number
      ox: number
      oy: number
      w: number
      xx: number
      yy: number
      dy: number
    }> = []
    for (const id of p.selected) {
      const old = prev.points.get(id),
        next = cur.points.get(id)
      if (!old && !next) continue
      const a = old ?? next!,
        b = next ?? old!
      const w = clamp((phase - 0.15 * ((hash(id) % 43) / 43)) / 0.85)
      const u = ease(w),
        cross = a.side !== b.side,
        h = cross ? Math.sin(Math.PI * w) : 0
      const k = u + (cross ? -0.027 * Math.sin(tau * w) : 0)
      const dy = middle - b.side * height * 0.215 - (a.y + b.y) * 0.5
      const distance = !old ? 1 - u : !next ? u : 0
      const x =
        lerp(a.x, b.x, k) -
        b.side *
          distance *
          Math.min(
            86,
            b.r * 2,
            Math.max(0, Math.min(b.x, 1080 - b.x) - b.r - 30)
          ) +
        1.5 * Math.sin(t * 1.8 + (hash(id) % 73))
      const y =
        lerp(a.y, b.y, k) + dy * h + 1.65 * Math.cos(t * 2 + (hash(id) % 63))
      const r = lerp(a.r, b.r, k) * (!old ? pop(w * 0.6) : !next ? 1 - u : 1)
      if (r > 1)
        entries.push({
          id,
          r,
          x,
          y,
          h,
          sign: b.side,
          ox: a.x,
          oy: a.y,
          w,
          xx: b.x,
          yy: b.y,
          dy,
        })
    }
    entries.sort((a, b) => a.h - b.h)
    const traffic = entries.reduce((n, it) => n + it.h, 0)
    const best = entries.at(-1),
      k = upper(p.moments, t) - 1
    const featured = p.stars.has(k) ? p.tape.trades[k].uid : ''
    const hi = featured
      ? clamp(pop(t - p.moments[k], 191, 23, 1)) *
        ease(((p.moments[k + 1] ?? p.end) - t) / 0.25)
      : 0
    if (featured)
      entries.sort(
        (a, b) => Number(a.id === featured) - Number(b.id === featured)
      )
    c.save()
    for (const it of entries) {
      const hero = it === best && it.h > 0.01
      const spotlight = featured === it.id ? hi : 0
      const size =
        this.style.enlargeSwitches && !this.style.private && it.h
          ? Math.max(
              it.r + 24 * spotlight,
              crossingRadius(it.r, it.w, traffic, false)
            )
          : it.r +
            24 * spotlight +
            (hero ? Math.min(23, it.r * 0.78) * it.h : 0)
      const rim = spotlight > 0.01 ? 14 : hero ? 5 : 0
      const cy = clamp(
        it.y,
        middle - height / 2 + size + rim,
        middle + height / 2 - size - rim
      )
      if (hero) {
        const col = it.sign === 1 ? this.colors.yes : this.colors.no
        let x = it.ox,
          y = it.oy
        for (let j = 0; j <= 12; j++) {
          const w = clamp(it.w - 0.241 + (0.241 * j) / 12),
            k = ease(w) - 0.027 * Math.sin(tau * w)
          const xx = lerp(it.ox, it.xx, k),
            yy = lerp(it.oy, it.yy, k) + it.dy * Math.sin(w * Math.PI)
          if (j)
            this.with(it.h * j * 0.049, () =>
              this.line(x, y, xx, yy, col, 1 + j * 0.83)
            )
          x = xx
          y = yy
        }
        this.with(it.h, () => this.dot(it.x, cy, size + 5, col))
      }
      if (spotlight > 0.01) {
        const color = it.sign > 0 ? this.colors.yes : this.colors.no
        this.with(spotlight, () => {
          this.dot(it.x, cy, size + 14, color + '30')
          this.dot(it.x, cy, size + 6, color)
        })
      }
      this.with(
        hero || spotlight ? 1 : 1 - Math.max(hi * 0.33, (best?.h || 0) * 0.22),
        () => this.face(it.id, it.x, cy, size)
      )
    }
    c.restore()
  }
  tapeRow(e: Trade, y: number, large: number, opacity: number) {
    this.with(opacity, () => {
      const name = this.handle(e.uid),
        m = this.p.tape.market
      const s = tradeRaisesYes(e) ? this.colors.yes : this.colors.no,
        sz = 38 + 20 * large
      const action =
        m.outcomeType === 'PSEUDO_NUMERIC'
          ? e.side > 0
            ? 'HIGH'
            : 'LOW'
          : m.outcomeType === 'STONK'
          ? e.side > 0
            ? 'LONG'
            : 'SHORT'
          : e.side > 0
          ? 'YES'
          : 'NO'
      const sell = e.amount < 0
      if (large > 0.05) {
        const g = this.c.createLinearGradient(48, 0, 1018, 0)
        g.addColorStop(0, s + '00')
        g.addColorStop(0.55, s + '14')
        g.addColorStop(1, s + '06')
        this.with(large, () => {
          this.c.fillStyle = g
          this.c.fillRect(38, y - 43, 1000, 86)
        })
      }
      if (large > 0.02) this.with(large, () => this.dot(98, y, 42, s))
      this.face(e.uid, 98, y, 28 + 10 * large)
      const label =
        this.p.board && e.answerId ? this.labels.get(e.answerId) : undefined
      if (label) {
        const h = 32 + large * 4
        const direction = (sell ? 'Sold ' : '') + action
        this.text(
          this.shorten(name, 249, h, 553),
          149,
          y + 11,
          h,
          this.colors.ink,
          553,
          'left',
          249
        )
        this.text(direction, 414, y + 11, h, s, 650, 'left', sell ? 134 : 65)
        const left = sell ? 559 : 494
        this.text(
          this.shorten(label, 786 - left, h, 570),
          left,
          y + 11,
          h,
          this.colors.ink,
          570,
          'left',
          786 - left
        )
        this.text(
          amount(e.amount),
          1010,
          y + 0.34 * sz,
          sz,
          large > 0.1 ? s : this.colors.ink,
          Math.round(555 + 140 * large),
          'right',
          210
        )
        return
      }
      this.text(
        name,
        151,
        y + 12 + large,
        34 + large * 6,
        this.colors.ink,
        528 + large * 80,
        'left',
        363
      )
      this.text(
        (sell ? 'Sold ' : '') + action,
        544,
        y + 11,
        31 + large * 6,
        s,
        635,
        'left',
        187,
        false,
        -0.02
      )
      this.text(
        amount(e.amount),
        1010,
        y + 0.34 * sz,
        sz,
        large > 0.1 ? s : this.colors.ink,
        Math.round(555 + 140 * large),
        'right',
        271
      )
    })
  }
  logSpeed(j: number) {
    return clamp(
      0.32 / ((this.feedT[j + 1] ?? this.p.end) - this.feedT[j]),
      1,
      10
    )
  }
  feed(t: number, idx: number) {
    const c = this.c,
      p = this.p,
      ts = p.tape.trades
    const j = upper(this.feedT, t) - 1
    const strike = j >= 0 && p.stars.has(p.feed[j])
    const offset = 905 - this.feedTop
    c.save()
    c.translate(0, -offset)
    this.line(64, 905, 1016, 905, this.colors.rule, 2)
    this.signature(961)
    const impact = strike ? ts[p.feed[j]].impact : undefined
    if (impact) {
      const up = impact.after > impact.before
      const enter = clamp(
        pop((t - this.feedT[j]) * this.logSpeed(j), 190, 22, 1)
      )
      this.with(enter, () => {
        this.text(
          impactOdds(impact),
          412,
          961,
          32,
          this.colors.ink,
          576,
          'left',
          192
        )
        this.text(
          impactLabel(impact),
          617,
          961 + (up ? 10 : -10) * (1 - enter),
          35,
          up ? this.colors.yes : this.colors.no,
          705,
          'left',
          160
        )
      })
    } else
      this.cap(
        p.trader
          ? 'Trader activity'
          : p.feed.length < ts.length
          ? 'Selected trades'
          : 'Bet log',
        589,
        958,
        23,
        this.colors.slate,
        'center',
        315
      )
    const count = p.trader
      ? num(j + 1) + ' / ' + num(p.feed.length)
      : num(idx + 1) + ' / ' + num(ts.length)
    this.text(count, 1012, 961, 33, this.colors.ink, 565, 'right', 217)
    c.beginPath()
    c.rect(45, 982, 982, 270 + offset)
    c.clip()
    if (j >= 0) {
      const wait = t - this.feedT[j]
      const gap =
        j + 1 < this.feedT.length ? this.feedT[j + 1] - this.feedT[j] : 1
      const q = clamp(wait / Math.min(0.17, gap * 0.82)),
        f = 1 - (1 - q) ** 3
      const L = strike
        ? clamp(pop(wait * this.logSpeed(j), 203, 23, 1), 0, 1)
        : 0
      for (let back = 3 + offset / 74; back >= 0; back--) {
        if (j < back) continue
        const e = ts[p.feed[j - back]]
        // Each new order enters below the header, pushing older trades
        // down through the fade at the bottom of the log.
        const y = 1045 + 74 * back - 74 * (1 - f) + (back > 0 ? L * 17 : 0)
        const alpha =
          clamp((1265 + offset - y) / 142) *
          (back === 0 ? clamp(f * 1.3) : 1) *
          (back > 0 ? 0.77 - 0.15 * L : 1)
        this.tapeRow(e, y, back === 0 ? L : 0, alpha)
      }
    } else
      this.text(
        'Waiting for the first trade…',
        66,
        1137,
        40,
        this.colors.slate,
        469
      )
    c.restore()
  }
  ticks(t: number, y: number) {
    const p = this.p,
      progress = clamp((t - p.start) / (p.end - p.start)),
      max = Math.max(1, ...p.activity)
    const n = p.activity.length
    for (let i = 0; i < n; i++) {
      const x = 67 + (945 * i) / n,
        h = 4 + 40 * (p.activity[i] / max) ** 0.54
      this.line(
        x,
        y - h,
        x,
        y,
        i / n <= progress ? this.colors.accent : this.colors.rule,
        2.25
      )
    }
    for (const event of this.markers) {
      const px = 67 + (945 * (event.cursor - p.start)) / (p.end - p.start)
      if (event.cursor <= t)
        this.line(px, y - 43, px, y + 4, this.colors.ink + '9a', 2.3)
      this.dot(
        px,
        y + 12,
        6,
        event.cursor <= t ? this.colors.accent : this.colors.slate
      )
    }
    const x = 67 + 945 * progress
    this.line(x, y - 47, x, y + 5, this.colors.ink, 3)
  }
  eventCard(e: ChartEvent, duration: number) {
    const { c, elapsed } = this
    const { dial, rule, slate, accent } = this.colors
    const enter = ease(elapsed / Math.min(0.14, duration * 0.24))
    const leave = ease((duration - elapsed) / Math.min(0.2, duration * 0.28))
    const caption = this.style.captions[e.id]?.trim() || e.caption
    const stamp =
      day(e.time) + '   ' + formatTime.format(e.time) + ' ' + zone(e.time)
    const quote = e.price == null ? '' : eventOdds(this.p.tape.market, e.price)
    const { lines, sz } = this.titleLines(caption, 64, 3, 790)
    const h = 158 + lines.length * sz * 1.045
    this.with(enter * leave, () => {
      c.fillStyle = '#080C252b'
      c.fillRect(0, 0, 1080, 1350)
      c.translate(540, 675 + 20 * (1 - enter) - 10 * (1 - leave))
      const scale = 0.94 + 0.06 * pop(elapsed, 290, 25)
      c.scale(scale, scale)
      c.translate(-540, -h / 2)
      c.save()
      c.shadowColor = '#080C253d'
      c.shadowBlur = 48
      c.shadowOffsetY = 15
      c.beginPath()
      c.roundRect(96, 0, 888, h, 32)
      c.fillStyle = dial
      c.fill()
      c.restore()
      c.strokeStyle = rule
      c.lineWidth = 2
      c.stroke()
      this.dot(154, 57, 9, accent)
      this.text(stamp, 179, 68, 34, slate, 540, 'left', 408)
      if (e.answer)
        this.text(
          this.shorten(e.answer, quote ? 168 : 330, 32, 570),
          quote ? 765 : 938,
          68,
          32,
          accent,
          570,
          'right',
          quote ? 168 : 330
        )
      if (quote)
        this.text(
          quote,
          938,
          70,
          40,
          accent,
          670,
          'right',
          e.answer ? 158 : 320
        )
      this.line(144, 99, 936, 99, rule)
      this.title(caption, h / 2 + 38, 64, 3, 790, true)
    })
  }
  focusedOdds(t: number, idx: number, quote: number, now: number) {
    const { tape, counts } = this.p
    const { market: m, answer } = tape
    const { ink, slate, accent, yes, no } = this.colors
    const dense = this.style.tradeFocus
    const offset = answer ? 44 : 0
    const y = (dense ? 389 : 420) + offset
    const time = formatTime.format(now)
    const stock = m.outcomeType === 'STONK',
      numeric = m.outcomeType === 'PSEUDO_NUMERIC'
    if (answer) this.text(answer.text, 66, 319, 39, accent, 620, 'left', 949)
    this.text(
      this.event
        ? eventOdds(m, quote)
        : priceLabel(m, this.readout?.(t) ?? quote),
      59,
      y,
      this.event ? 132 : dense ? 118 : 152,
      accent,
      630,
      'left',
      498,
      false,
      -0.058
    )
    this.cap(
      stock ? 'Share price' : numeric ? 'Forecast' : 'YES chance',
      68,
      y + 43,
      25,
      slate
    )
    this.text(day(now), 1014, y - 42, dense ? 45 : 55, ink, 615, 'right', 421)
    this.text(time, 914, y + 31, dense ? 52 : 61, accent, 605, 'right', 255)
    this.cap(zone(now), 1014, y + 29, 30, slate, 'right', 86)
    const bottom = this.style.showFeed ? this.feedTop - 87 : 1002
    this.graph(t, idx, quote, bottom - 80, bottom - y - 82)
    const n = counts[idx] ?? { yes: 0, no: 0 }
    const baseline = bottom + 62
    this.text(
      (stock ? 'LONG' : numeric ? 'HIGHER' : 'YES') + '  ' + num(n.yes),
      65,
      baseline,
      39,
      yes,
      655,
      'left',
      350
    )
    this.cap('Holders', 540, baseline - 4, 22, slate, 'center', 186)
    this.text(
      (stock ? 'SHORT' : numeric ? 'LOWER' : 'NO') + '  ' + num(n.no),
      1014,
      baseline,
      39,
      no,
      655,
      'right',
      350
    )
    if (this.style.showFeed) this.feed(t, idx)
    else {
      this.line(65, 1099, 1014, 1099, this.colors.rule)
      this.signature(
        1192,
        num(idx + 1) + ' of ' + num(tape.trades.length) + ' trades'
      )
    }
    this.ticks(t, 1301)
  }
  body(t: number, idx: number) {
    const p = this.p,
      ts = p.tape.trades,
      m = p.tape.market
    // A note may fall in a long gap. Don't jump the clock or an answer's
    // linked quote back to the previous fill when the pause ends.
    const latest = this.event ?? this.markers[upper(this.markerTimes, t) - 1]
    const anchor =
      latest && (idx < 0 || latest.time >= ts[idx].time) ? latest : undefined
    const now =
      anchor?.time ??
      ts[idx]?.time ??
      p.tape.answer?.createdTime ??
      m.createdTime
    const q = anchor?.price ?? (idx < 0 ? p.tape.open : ts[idx].price)
    this.title(this.style.title || m.question, 207, 53, 3)
    if (this.feature) {
      this.feature.draw(
        t,
        idx,
        now,
        q,
        this.event ? q : this.readout?.(t) ?? q,
        this.event
      )
      return
    }
    if (p.board) {
      this.text(day(now), 64, 342, 55, this.colors.ink, 650, 'left', 334)
      this.text(
        formatTime.format(now),
        577,
        342,
        51,
        this.colors.accent,
        625,
        'right',
        155
      )
      this.cap(zone(now), 662, 341, 27, this.colors.slate, 'right', 69)
      this.with(0.061, () =>
        this.mark(514, this.style.showFeed ? 602 : 755, 336, this.colors.accent)
      )
      if (anchor?.board) drawBoard(this, [anchor.board], t, 0, ease, this.event)
      else drawBoard(this, p.board, t, upper(this.boardT, t) - 1, ease)
      if (this.style.showFeed) this.feed(t, idx)
      else if (!this.event && p.crowd !== 'none')
        this.cap(
          num(idx + 1) + ' of ' + num(ts.length) + ' trades',
          540,
          1230,
          28,
          this.colors.slate,
          'center'
        )
      this.ticks(t, 1301)
      return
    }
    if (p.crowd === 'none') return this.focusedOdds(t, idx, q, now)
    const cut = p.tape.answer
    const tagged = this.markers.length > 0 && !cut
    let y = 381
    if (cut) {
      this.text(cut.text, 66, 317, 40, this.colors.accent, 597, 'left', 947)
      y += 28
    }
    this.text(
      this.event ? eventOdds(m, q) : priceLabel(m, this.readout?.(t) ?? q),
      59,
      tagged ? 347 : y + 41,
      tagged ? 82 : this.event ? 108 : cut ? 132 : 152,
      this.colors.accent,
      602,
      'left',
      tagged ? 238 : 356,
      false,
      -0.063
    )
    const stock = m.outcomeType === 'STONK',
      numeric = m.outcomeType === 'PSEUDO_NUMERIC'
    const swing = p.swing && idx >= p.swing.from && idx <= p.swing.to
    this.cap(
      stock ? 'Share price' : numeric ? 'Forecast' : 'YES chance',
      tagged ? 315 : 68,
      tagged ? 341 : y + 87,
      tagged ? 22 : 24,
      swing ? this.colors.accent : this.colors.slate,
      'left',
      tagged ? 154 : 342
    )
    this.text(
      day(now),
      tagged ? 495 : 444,
      y - 43,
      tagged ? 43 : 46,
      this.colors.ink,
      645,
      'left',
      tagged ? 266 : 315
    )
    this.text(
      formatTime.format(now),
      915,
      y - 43,
      44,
      this.colors.accent,
      610,
      'right',
      139
    )
    this.cap(zone(now), 1011, y - 44, 27, this.colors.slate, 'right', 78)
    if (tagged) this.graph(t, idx, q, 410, 92)
    else this.graph(t, idx, q, y + 8)
    const fy = this.style.showFeed ? 0 : 116
    this.line(
      64,
      501 + (cut ? 14 : 0),
      1016,
      501 + (cut ? 14 : 0),
      this.colors.rule,
      2
    )
    const counts = p.counts[upper(p.positionMoments, t) - 1] ?? {
      yes: 0,
      no: 0,
    }
    this.text(
      (stock ? 'LONG' : numeric ? 'HIGHER' : 'YES') + '  ' + num(counts.yes),
      277,
      559 + (cut ? 6 : 0) + fy * 0.35,
      45,
      this.colors.yes,
      673,
      'center',
      437
    )
    this.text(
      (stock ? 'SHORT' : numeric ? 'LOWER' : 'NO') + '  ' + num(counts.no),
      803,
      559 + (cut ? 6 : 0) + fy * 0.35,
      45,
      this.colors.no,
      673,
      'center',
      437
    )
    this.line(540, 539 + fy * 0.35, 540, 842 + fy * 1.86, this.colors.rule, 2)
    this.bubbles(t)
    const caption =
      p.crowd === 'all'
        ? 'One bubble per holder'
        : p.tape.count > p.selected.length
        ? 'All holders counted · Selected profiles'
        : 'Trader positions'
    if (this.style.showFeed) {
      this.cap(caption, 540, 888, 24, this.colors.slate, 'center')
      this.feed(t, idx)
    } else {
      this.text(
        num(idx + 1) + ' of ' + num(ts.length) + ' trades',
        540,
        1156,
        50,
        this.colors.ink,
        590,
        'center'
      )
      this.signature(1230, caption)
    }
    this.ticks(t, 1301)
  }
  draw(at: number) {
    const { time: t, index, elapsed, card } = chartFrame(this.chart, at)
    this.event = this.chart?.events[index]
    this.elapsed = elapsed
    const p = this.p,
      c = this.c
    c.save()
    this.background()
    const i = upper(p.moments, t) - 1
    const start = ease((t - p.start + 0.6) / 0.52),
      end = ease((t - p.end) / 0.54)
    const turn = p.swing && i >= p.swing.from && i <= p.swing.to
    this.header(
      start < 0.52
        ? 'Play-money market'
        : end > 0.44
        ? 'Market replay'
        : this.event
        ? 'Marker ' + (index + 1) + ' / ' + this.chart!.events.length
        : this.feature && this.style.mode
        ? modes[this.style.mode]
        : turn
        ? p.swing!.duration + '  /  Price swing'
        : p.board
        ? 'Answer rankings'
        : 'Market history'
    )
    this.with(1 - ease(start / 0.58), () => {
      c.translate(0, -68 * start)
      this.cover(t, false)
    })
    this.with(ease((start - 0.43) / 0.57) * (1 - ease(end / 0.59)), () => {
      c.translate(0, 45 * (1 - start - end))
      this.body(t, i)
      if (card && !this.movingLabel) this.eventCard(card.event, card.duration)
    })
    this.with(ease((end - 0.44) / 0.56), () => {
      c.translate(0, 47 * (1 - end))
      this.cover(t, true)
    })
    c.restore()
  }
}
