import {
  answerLabel,
  capacity,
  type BoardFrame,
  type Ranked,
} from './leaderboard'
import { clamp, lerp, num, priceLabel } from './model'
import type { Picture } from './picture'

const placeRows = (frame: BoardFrame, bottom: number) => {
  const gap = Math.min(187, (bottom - 367) / Math.max(1, frame.rows.length))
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
  const all = pic.p.crowd === 'all'
  const points = new Map<
    string,
    { x: number; y: number; r: number; id: string; color: number }
  >()
  for (const [id, row] of rows) {
    const people =
      anonymous && !all && pic.style.showFeed
        ? row.people.slice(-5)
        : row.people
    if (!people.length) continue
    const more = all && row.count > people.length
    const cols = Math.min(people.length, pic.style.showFeed ? 7 : 8)
    const lines = Math.ceil(people.length / cols)
    const height = Math.min(116, row.gap * 0.73)
    const width = more ? 166 : 266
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

// The narrow strip next to each group of portraits holds the remaining
// supporters, one dot per person, including on high-volume answers.
function supportingDots(
  pic: Picture,
  row: Ranked & { y: number; gap: number },
  color: string
) {
  const n = row.count - row.people.length
  if (n <= 0) return
  const height = Math.min(112, row.gap * 0.7)
  const rows = Math.max(1, Math.ceil(Math.sqrt((n * height) / 88)))
  const cols = Math.ceil(n / rows)
  const step = Math.min(11, height / rows, 88 / cols)
  const c = pic.c
  c.beginPath()
  for (let i = 0; i < n; i++) {
    const x =
      668 - step * ((i % cols) + 0.5 + 0.38 * (Math.floor(i / cols) % 2))
    const y =
      row.y - row.gap * 0.055 + (Math.floor(i / cols) - (rows - 1) / 2) * step
    const r = step * 0.38
    c.moveTo(x + r, y)
    c.arc(x, y, r, 0, 2 * Math.PI)
  }
  c.fillStyle = color
  c.fill()
}

export function drawBoard(
  pic: Picture,
  frames: BoardFrame[],
  t: number,
  index: number,
  ease: (v: number) => number
) {
  const { colors } = pic
  const j = Math.max(0, index)
  const frame = frames[j],
    prev = frames[Math.max(0, j - 1)]
  const duration = Math.min(0.32, (frames[j + 1]?.at ?? Infinity) - frame.at)
  const phase = clamp((t - frame.at) / duration)
  const u = ease(phase)
  const bottom = pic.style.showFeed ? 842 : 1138
  const from = placeRows(prev, bottom)
  const to = placeRows(frame, bottom)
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
    const sz = clamp(gap * 0.545, 32, 46)
    const baseline = y + sz * 0.26 - gap * 0.05
    const direction = Math.sign(b.rank - a.rank)
    const step = direction * (u < 0.5 ? u : u - 1) * gap * 0.18
    const price =
      a.price == null || b.price == null ? row.price : lerp(a.price, b.price, u)
    const color = colors.series[row.color % colors.series.length]
    const showCount = pic.p.crowd === 'all' && (a.count || b.count)
    if (showCount) {
      supportingDots(pic, row, color)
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
    const width = showCount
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
      pic.shorten(answerLabel(row.answer), width, sz, weight),
      144,
      baseline + step,
      sz,
      colors.ink,
      weight,
      'left',
      width
    )
    pic.text(
      price == null ? '—' : priceLabel(pic.p.tape.market, price),
      1012,
      baseline,
      sz * 1.18,
      color,
      694,
      'right',
      144
    )
    const rail = y + Math.min(gap * 0.391, 51)
    const thickness = clamp(gap * 0.113, 5, 11)
    pic.line(144, rail, 1009, rail, colors.rule, thickness * 0.68)
    if (price != null && price > 0)
      pic.line(144, rail, 144 + 865 * price, rail, color, thickness)
    if (direction) {
      const h = Math.sin(Math.PI * phase)
      const markerY = lerp(a.y, b.y, u)
      pic.dot(125 + direction * 10 * h, markerY, 7 * h, color)
    }
  }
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
    const r =
      lerp(a.r, b.r, u) *
        (old ? (next ? 1 : 1 - ease(phase * 2)) : ease(phase * 2 - 1)) +
      h * 9
    if (h > 0.01)
      pic.dot(x, y, r + 4 * h, colors.series[b.color % colors.series.length])
    pic.face(uid, x, y, r)
  }
  const caption =
    (frame.total > capacity ? num(frame.total) + ' answers · ' : '') +
    (pic.p.crowd === 'all'
      ? 'Holders by largest YES position'
      : 'Profiles by largest YES position')
  if (pic.style.showFeed)
    pic.cap(caption, 540, bottom + 46, 21, colors.slate, 'center')
  else pic.signature(bottom + 47, caption)
}
