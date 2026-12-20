import type { Picture } from './picture'
import { compactNote } from './replay-stories'

// Keep each line at its true coordinate. Labels can move left or right of
// the line and yield to newer neighbors, including two goals seconds apart.
export function eventLines(
  pic: Picture,
  t: number,
  top: number,
  bottom: number,
  left: number,
  right: number,
  x: (at: number) => number,
  answerId?: string,
  labels = true
) {
  const marks = pic.markers
  if (!marks.length) return
  const { colors, c, p } = pic
  const height = bottom - top
  const size = height >= 210 ? 26 : height >= 100 ? 21 : 17
  const lanes = height >= 170 ? 2 : 1
  const used: { left: number; right: number }[][] = Array.from(
    { length: lanes },
    () => []
  )
  const match = p.tape.book?.matchup
  c.save()
  // Paint every line first so a nearby line can't strike through a caption.
  const visible = []
  for (const event of marks) {
    if (event.cursor > t) break
    if (answerId && event.answerId && event.answerId !== answerId && !match)
      continue
    const px = x(event.cursor)
    if (px < left || px > right) continue
    c.setLineDash(height > 80 ? [6, 5] : [])
    pic.line(px, top, px, bottom, colors.ink + '80', height > 80 ? 2.4 : 1.7)
    c.setLineDash([])
    if (labels && height >= 88 && right - left >= 340)
      visible.push({ event, px })
  }
  for (const { event, px } of visible.reverse()) {
    const overturned = (pic.reversedAt.get(event.id) ?? Infinity) <= t
    const edited = pic.style.captions[event.id]?.trim()
    const label =
      !edited && overturned
        ? 'Overturned'
        : compactNote(edited || event.caption)
    if (!label) continue
    pic.set(size, 610)
    const w = c.measureText(label).width + 21
    if (w > Math.min(300, (right - left) * 0.44)) continue
    for (const [lane, boxes] of used.entries()) {
      const anchor = [
        px + 4,
        px - w - 4,
        Math.max(left, Math.min(px - w / 2, right - w)),
      ].find(
        (a) =>
          a >= left &&
          a + w <= right &&
          !boxes.some((b) => b.right > a - 7 && b.left < a + w + 7)
      )
      if (anchor == null) continue
      const y = top + lane * (size + 17)
      c.fillStyle = colors.paper + 'f2'
      c.beginPath()
      c.roundRect(anchor, y, w, size + 12, 6)
      c.fill()
      pic.text(
        label,
        anchor + 10,
        y + size + 2,
        size,
        overturned ? colors.no : colors.ink,
        610,
        'left',
        w - 20
      )
      boxes.push({ left: anchor, right: anchor + w })
      break
    }
  }
  c.restore()
}
