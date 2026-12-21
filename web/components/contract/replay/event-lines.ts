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
  labels = true,
  strip = false
) {
  const marks = pic.markers
  if (!marks.length) return
  const { colors, c, p } = pic
  const height = bottom - top
  const size = strip ? 22 : height >= 210 ? 26 : height >= 100 ? 21 : 17
  const lanes = height >= 170 ? 2 : 1
  const used: { left: number; right: number; y: number }[] = []
  const match = p.tape.book?.matchup
  c.save()
  // Paint every line first so a nearby line can't strike through a caption.
  const visible = []
  for (const event of marks) {
    if (!strip && event.cursor > t) break
    if (answerId && event.answerId && event.answerId !== answerId && !match)
      continue
    const px = x(event.cursor)
    if (px < left || px > right) continue
    if (event.cursor <= t) {
      c.setLineDash(height > 80 ? [6, 5] : [])
      pic.line(px, top, px, bottom, colors.ink + '80', height > 80 ? 2.4 : 1.7)
      c.setLineDash([])
    }
    if (labels && height >= 88 && right - left >= 340)
      visible.push({ event, px })
  }
  const row = visible
    .map(({ event, px }) => {
      const overturned = (pic.reversedAt.get(event.id) ?? Infinity) <= t
      const edited = pic.style.captions[event.id]?.trim()
      const label =
        pic.style.labels?.[event.id] ||
        (!edited && overturned
          ? 'Overturned'
          : compactNote(edited || event.caption))
      const moving = pic.movingLabel?.id === event.id
      const level = moving
        ? pic.movingLabel?.height
        : pic.style.labelHeights?.[event.id]
      const color = moving ? colors.accent : overturned ? colors.no : colors.ink
      return { event, px, color, label, level, moving }
    })
    .filter((item) => item.label)
  if (strip) {
    // Reserve each tag's place before playback so earlier labels stay put as
    // new ones arrive. Keep the original timestamps for lines and dots.
    const tags =
      row.length <= 8 ? row : row.filter((v) => v.event.cursor <= t).slice(-8)
    const max = Math.min(232, (right - left) / Math.max(1, tags.length) - 10)
    const boxes = tags.map((v) => {
      const label = pic.shorten(v.label, max, size, 610)
      return { ...v, label, w: Math.min(max, c.measureText(label).width) }
    })
    const positions = labelPositions(boxes, left, right)
    for (const [i, box] of boxes.entries()) {
      if (box.event.cursor > t) break
      const x = positions[i]
      const end = Math.max(x, Math.min(x + box.w, box.px))
      const y = labelY(top - size - 17, bottom, size, box.level ?? 100)
      const stem = y + size + 6
      if (stem < top || end !== box.px) {
        pic.line(
          end,
          stem,
          box.px,
          Math.max(stem, top),
          colors.slate + '99',
          1.6
        )
      }
      if (box.moving || stem >= top) {
        c.fillStyle = box.moving ? colors.dial : colors.paper + 'f2'
        c.beginPath()
        c.roundRect(x - 4, y, box.w + 8, size + 10, 5)
        c.fill()
      }
      pic.text(box.label, x, y + size + 2, size, box.color, 610, 'left', box.w)
    }
    c.restore()
    return
  }
  // Let a manually placed tag claim its height first. Auto labels can
  // still move to the other side of their line or into the second lane.
  const priority = (item: (typeof row)[number]) =>
    item.moving ? 2 : item.level != null ? 1 : 0
  for (const { px, color, level, label: text } of row
    .reverse()
    .sort((a, b) => priority(b) - priority(a))) {
    const label = pic.shorten(
      text,
      Math.min(300, (right - left) * 0.44) - 21,
      size,
      610
    )
    const w = c.measureText(label).width + 21
    for (let lane = 0; lane < (level == null ? lanes : 1); lane++) {
      const y =
        level == null
          ? top + lane * (size + 17)
          : labelY(top, bottom, size, level)
      const anchor = [
        px + 4,
        px - w - 4,
        Math.max(left, Math.min(px - w / 2, right - w)),
      ].find(
        (a) =>
          a >= left &&
          a + w <= right &&
          !used.some(
            (b) =>
              Math.abs(y - b.y) < size + 15 &&
              b.right > a - 7 &&
              b.left < a + w + 7
          )
      )
      if (anchor == null) continue
      c.fillStyle = colors.paper + 'f2'
      c.beginPath()
      c.roundRect(anchor, y, w, size + 12, 6)
      c.fill()
      pic.text(
        label,
        anchor + 10,
        y + size + 2,
        size,
        color,
        610,
        'left',
        w - 20
      )
      used.push({ left: anchor, right: anchor + w, y })
      break
    }
  }
  c.restore()
}

// Prefer the center of the event, then push intersecting labels apart.
// A reverse pass keeps a busy finish inside the right edge.
export function labelPositions(
  tags: { px: number; w: number }[],
  left: number,
  right: number
) {
  const xs = tags.map(({ px, w }) => px - w / 2)
  for (let i = 0; i < tags.length; i++) {
    xs[i] = Math.max(xs[i], i ? xs[i - 1] + tags[i - 1].w + 10 : left)
  }
  for (let i = tags.length - 1; i >= 0; i--) {
    xs[i] = Math.min(
      xs[i],
      (i === tags.length - 1 ? right : xs[i + 1] - 10) - tags[i].w
    )
  }
  return xs
}

// Store a relative height so switching templates keeps the tag in bounds.
export function labelY(
  top: number,
  bottom: number,
  size: number,
  level: number
) {
  const span = Math.max(0, bottom - top - size - 12)
  return top + span * (1 - Math.max(0, Math.min(100, level)) / 100)
}
