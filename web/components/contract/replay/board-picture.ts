import { eventLines } from './event-lines'
import { answerLabel, capacity, type BoardFrame } from './leaderboard'
import { crossingRadius } from './holders'
import { clamp, lerp, num, priceLabel } from './model'
import { eventOdds, type ChartEvent } from './chart-events'
import type { Picture } from './picture'

const placeRows = (frame: BoardFrame, bottom: number, expanded = false) => {
  const gap = Math.min(
    expanded ? 347 : 187,
    (bottom - 367) / Math.max(1, frame.rows.length)
  )
  const first = (bottom + 367 - (frame.rows.length - 1) * gap) / 2
  return new Map(
    frame.rows.map((row, index) => [
      row.answer.id,
      { ...row, y: first + index * gap, gap },
    ])
  )
}
function placeFaces(rows: ReturnType<typeof placeRows>, pic: Picture) {
  const anonymous = pic.style.private
  const points = new Map<
    string,
    { x: number; y: number; r: number; id: string; color: number }
  >()
  for (const [id, row] of rows) {
    const people =
      anonymous && pic.style.showFeed ? row.people.slice(-5) : row.people
    if (!people.length) continue
    const cols = Math.min(people.length, pic.style.showFeed ? 7 : 8)
    const lines = Math.ceil(people.length / cols)
    const height = Math.min(116, row.gap * 0.73)
    const width = 266
    const r = Math.min(
      29,
      height / (lines * 2.08),
      width / (cols * (lines === 1 ? 1.74 : 2.05))
    )
    const step = r * (lines === 1 ? 1.74 : 2.05)
    people.forEach((uid, k) => {
      const i = people.length - 1 - k
      points.set(uid, {
        id,
        x: 849 - r - (i % cols) * step,
        y:
          row.y -
          row.gap * 0.055 +
          ((lines - 1) / 2 - Math.floor(i / cols)) * 2.08 * r,
        r,
        color: row.color,
      })
    })
  }
  return points
}

function drawTrail(
  pic: Picture,
  id: string,
  t: number,
  price: number,
  center: number,
  height: number,
  color: string,
  wide = false,
  highlight = false
) {
  const { p, c } = pic
  const left = wide ? 144 : 563,
    right = wide ? 1006 : 814
  const x = (at: number) =>
    left + (right - left) * clamp((at - p.start) / (p.end - p.start))
  const y = (q: number) => center + height * (0.5 - q)
  const line = pic.trails?.get(id)
  if (!line) return
  pic.line(left, center, right, center, pic.colors.rule, 1.5)
  if (wide)
    for (const q of [0, 1]) {
      pic.line(left, y(q), right, y(q), pic.colors.rule, 1.6)
      pic.text(
        q * 100 + '%',
        124,
        y(q) + 8,
        23,
        pic.colors.slate,
        540,
        'right',
        63
      )
    }
  c.beginPath()
  let first = x(t)
  let gap = false
  for (const [at, q] of line) {
    if (at > t) break
    if (!Number.isFinite(q)) {
      gap = true
      continue
    }
    first = Math.min(first, x(at))
    if (gap) c.moveTo(x(at), y(q))
    else c.lineTo(x(at), y(q))
    gap = false
  }
  c.lineTo(x(t), y(price))
  c.strokeStyle = color
  c.lineWidth = wide ? 5.4 : 3.4
  c.stroke()
  if (wide) {
    c.lineTo(x(t), y(0))
    c.lineTo(first, y(0))
    const g = c.createLinearGradient(0, y(1), 0, y(0))
    g.addColorStop(0, color + '42')
    g.addColorStop(1, color + '04')
    c.fillStyle = g
    c.fill()
    if (highlight) pic.dot(x(t), y(price), 21, color + '55')
    pic.dot(x(t), y(price), 12, pic.colors.paper)
  }
  eventLines(pic, t, y(1), y(0), left, right, x, id, wide)
  pic.dot(x(t), y(price), wide ? 8 : 5.3, color)
}
export function drawBoard(
  pic: Picture,
  frames: BoardFrame[],
  t: number,
  index: number,
  ease: (v: number) => number,
  event?: ChartEvent
) {
  const { colors } = pic
  const j = Math.max(0, index)
  const frame = frames[j],
    prev = frames[Math.max(0, j - 1)]
  const duration = Math.min(0.32, (frames[j + 1]?.at ?? Infinity) - frame.at)
  const phase = clamp((t - frame.at) / duration)
  const u = ease(phase)
  const quiet = pic.p.crowd === 'none'
  const expanded =
    quiet && !pic.style.showFeed && (pic.p.tape.book?.answers.length ?? 0) <= 3
  const bottom =
    quiet && !pic.style.showFeed
      ? 1066
      : pic.style.showFeed || event
      ? pic.feedTop - 63
      : 1138
  const from = placeRows(prev, bottom, expanded)
  const to = placeRows(frame, bottom, expanded)
  pic.cap(
    !pic.p.tape.market.shouldAnswersSumToOne
      ? 'Independent answers'
      : frame.total > capacity
      ? 'Ranks 1–3 + ' + frame.rows[3].rank + '–' + frame.rows.at(-1)!.rank
      : num(frame.total) + (frame.total === 1 ? ' answer' : ' answers'),
    1014,
    338,
    24,
    colors.slate,
    'right',
    315
  )
  pic.line(64, 364, 1016, 364, colors.rule)
  // Keep names and quotes in distinct lanes even at the exact instant
  // two prices cross. The colored markers and portraits travel continuously.
  const slots = u < 0.5 ? from : to
  for (const [id, row] of slots) {
    const { rank, y, gap } = row
    const old = from.get(id),
      next = to.get(id)
    const a = old ?? row,
      b = next ?? row
    const sz = clamp(gap * 0.545, 28, quiet ? 56 : 46)
    const baseline = expanded ? y - gap * 0.5 + 74 : y + sz * 0.26 - gap * 0.05
    const direction = Math.sign(b.rank - a.rank)
    const step = direction * (u < 0.5 ? u : u - 1) * Math.min(gap, 187) * 0.18
    const price =
      a.price == null || b.price == null ? row.price : lerp(a.price, b.price, u)
    const color = colors.series[row.color % colors.series.length]
    const showCount = pic.p.crowd === 'all' && (a.count || b.count)
    if (showCount) {
      // A small person glyph keeps the supporter total distinct from the quote.
      const cy = row.y - row.gap * 0.055
      const text = num(row.count)
      const size = Math.min(33, sz * 0.85)
      pic.text(
        text,
        561,
        cy + size * 0.34,
        size,
        colors.slate,
        600,
        'right',
        80
      )
      const x = 542 - Math.min(80, pic.c.measureText(text).width)
      pic.dot(x, cy - 6, 5.4, colors.slate)
      pic.line(x - 5, cy + 7, x + 5, cy + 7, colors.slate, 10)
    }
    const weight = rank === 1 ? 710 : 560
    if (quiet && price != null)
      drawTrail(
        pic,
        id,
        t,
        price,
        expanded ? y + 40 : y - gap * 0.06,
        expanded ? gap - 143 : Math.min(95, gap * 0.49),
        color,
        expanded,
        event?.answerId === id
      )
    const width = quiet
      ? expanded
        ? 649
        : 395
      : showCount
      ? 298
      : a.people.length || b.people.length
      ? 428
      : 698
    pic.text(
      String(rank),
      89,
      baseline,
      sz * 0.85,
      rank === 1 ? colors.accent : colors.slate,
      rank === 1 ? 730 : 530,
      'center',
      56
    )
    pic.text(
      pic.shorten(
        quiet ? row.answer.text : answerLabel(row.answer),
        width,
        sz,
        weight
      ),
      144,
      baseline + step,
      sz,
      colors.ink,
      weight,
      'left',
      width
    )
    pic.text(
      price == null
        ? '—'
        : event?.answerId === id
        ? eventOdds(pic.p.tape.market, price)
        : priceLabel(
            pic.p.tape.market,
            pic.style.smooth ? row.price ?? price : price
          ),
      1012,
      baseline,
      sz * 1.18,
      color,
      694,
      'right',
      quiet ? 179 : 144
    )
    if (expanded) continue
    const rail = y + Math.min(gap * 0.391, 51)
    const thickness = clamp(gap * 0.113, 5, 11)
    pic.line(144, rail, 1009, rail, colors.rule, thickness * 0.68)
    if (price != null && price > 0)
      pic.line(144, rail, 144 + 865 * price, rail, color, thickness)
    if (event?.answerId === id && price != null) {
      pic.dot(144 + 865 * price, rail, 12, colors.paper)
      pic.dot(144 + 865 * price, rail, 8, color)
    }
    if (direction) {
      const h = Math.sin(Math.PI * phase)
      const markerY = lerp(a.y, b.y, u)
      pic.dot(125 + direction * 10 * h, markerY, 7 * h, color)
    }
  }
  if (pic.holders) {
    const lanes = new Map<
      string,
      { x: number; y: number; color: string; alpha: number }
    >()
    for (const id of new Set([...from.keys(), ...to.keys()])) {
      const old = from.get(id),
        next = to.get(id)
      const a = old ?? next!,
        b = next ?? old!
      lanes.set(id, {
        x: 714,
        y: lerp(a.y - a.gap * 0.055, b.y - b.gap * 0.055, u),
        color: colors.series[b.color % colors.series.length],
        alpha: old ? (next ? 1 : 1 - u) : u,
      })
    }
    pic.holders.draw(pic, t, lanes)
  } else if (!quiet) {
    const before = placeFaces(from, pic),
      after = placeFaces(to, pic)
    const faces = [...new Set([...before.keys(), ...after.keys()])]
    const switched = (uid: string) =>
      before.has(uid) &&
      after.has(uid) &&
      before.get(uid)?.id !== after.get(uid)?.id
    faces.sort((a, b) => Number(switched(a)) - Number(switched(b)))
    for (const uid of faces) {
      const old = before.get(uid),
        next = after.get(uid)
      const a = old ?? next!,
        b = next ?? old!
      const h = switched(uid) ? Math.sin(Math.PI * phase) : 0
      const x = lerp(a.x, b.x, u) - h * 37
      const y = lerp(a.y, b.y, u) - h * 20
      const base =
        lerp(a.r, b.r, u) *
        (old ? (next ? 1 : 1 - ease(phase * 2)) : ease(phase * 2 - 1))
      const r =
        pic.style.enlargeSwitches && !pic.style.private && h > 0
          ? Math.max(base + h * 9, crossingRadius(base, phase, 1, true))
          : base + h * 9
      if (h > 0.01)
        pic.dot(x, y, r + 4 * h, colors.series[b.color % colors.series.length])
      pic.face(uid, x, y, r)
    }
  }
  const caption =
    (frame.total > capacity ? num(frame.total) + ' answers · ' : '') +
    (quiet
      ? 'Price history by answer'
      : pic.p.crowd === 'all'
      ? 'Holders by largest YES position'
      : 'Profiles by largest YES position')
  if (quiet && !pic.style.showFeed) {
    pic.line(64, 1099, 1016, 1099, colors.rule)
    pic.signature(1192, caption)
  } else if (pic.style.showFeed || event)
    pic.cap(caption, 540, bottom + 46, 21, colors.slate, 'center')
  else pic.signature(bottom + 47, caption)
}
