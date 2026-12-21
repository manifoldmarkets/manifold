import { bounds, center } from './crowd'
import {
  crossingOffsets,
  crossingRadius,
  currentMove,
  uniformGrid,
  type Holders,
} from './holders'
import { clamp, lerp, upper } from './model'
import type { Picture } from './picture'
import { cache } from './market'

type Lane = { x: number; y: number; color: string; alpha: number }
type Bubble = {
  id: string
  x: number
  y: number
  color: string
  alpha: number
  shade: number
  trail?: { x: number; y: number; h: number; phase: number }
}
const ease = (v: number) => v * v * (3 - 2 * v)
const tau = Math.PI * 2

export class HolderPicture {
  grid: ReturnType<typeof uniformGrid>
  private offsets?: Map<number, number>
  constructor(
    private people: Holders,
    log: boolean,
    board: boolean,
    enlarge: boolean,
    private band?: { width: number; height: number; y: number }
  ) {
    const height =
      band?.height ?? (board ? (log ? 40 : 66) : bounds(log).height)
    this.grid = uniformGrid(
      band?.width ?? (board ? 264 : 438),
      height,
      people.capacity.at(-1) ?? 1,
      band ? (log ? 63 : 82) : board ? 52 : log ? 126 : 168
    )
    if (enlarge && (!board || band))
      this.offsets = crossingOffsets(people, this.grid, height)
  }
  // Prefer a visible photo at the midpoint of a complete crossing. On
  // two-sided markets, pick a portrait close to the center divider.
  previewTime(pic: Picture) {
    const frames = this.band ? undefined : pic.p.board
    const boardTimes = frames?.map((f) => f.at) ?? []
    let best = -Infinity,
      time: number | undefined
    for (const { id, moves } of this.people.people) {
      if (pic.p.trader && id !== pic.p.trader) continue
      for (const move of moves) {
        if (!move.crossing) continue
        const at = move.at + move.duration / 2
        const from = move.from!,
          to = move.to!
        const count = this.people.capacity[move.trade]
        let distance = 0
        if (frames) {
          const index = Math.max(0, upper(boardTimes, at) - 1)
          const rows = frames[index].rows
          if (
            ![from, to].every((place) =>
              rows.some((row) => row.answer.id === place.lane)
            )
          )
            continue
        } else {
          distance =
            (Math.abs(
              this.grid.cells[from.slot].x + this.grid.cells[to.slot].x
            ) *
              this.grid.steps[count - 1]) /
            2
        }
        const score =
          (cache.get(id)?.img ? 2 : 0) +
          move.duration +
          Math.min(0.15, count / 2000) -
          distance / 500
        if (score > best) {
          best = score
          time = at
        }
      }
    }
    return time
  }
  sides(pic: Picture, t: number) {
    const { y } = bounds(pic.style.showFeed)
    this.draw(
      pic,
      t,
      new Map([
        ['YES', { x: center(1), y, color: pic.colors.yes, alpha: 1 }],
        ['NO', { x: center(-1), y, color: pic.colors.no, alpha: 1 }],
      ])
    )
  }
  draw(pic: Picture, t: number, lanes: Map<string, Lane>) {
    const { people, capacity } = this.people
    const { cells, steps } = this.grid
    // Use a single smoothed scale across the entire crowd. Anticipate a
    // burst by a few frames to avoid clipping the newest outer row.
    let pitch = 0
    for (let j = 0; j < 7; j++) {
      const i = Math.max(0, upper(pic.p.positionMoments, t + j * 0.028) - 1)
      pitch += steps[Math.max(0, capacity[i] - 1)] / 7
    }
    const radius = pitch * 0.452
    const c = pic.c
    const board = !!pic.p.board && !this.band
    const limitBand = (y: number, r: number) =>
      this.band
        ? clamp(
            y,
            this.band.y - this.band.height / 2 + r,
            this.band.y + this.band.height / 2 - r
          )
        : y
    const batches = new Map<string, Path2D>()
    const photos: Bubble[] = []
    const moving: Bubble[] = []
    const dots = (bubble: Bubble) => {
      const { x, y, color, alpha, shade } = bubble
      const opacity = Math.max(
        1,
        Math.round(255 * alpha * (0.47 + shade * 0.083))
      )
      const key = color + opacity.toString(16).padStart(2, '0')
      let path = batches.get(key)
      if (!path) {
        path = new Path2D()
        batches.set(key, path)
      }
      path.moveTo(x + radius, y)
      path.arc(x, y, radius, 0, tau)
    }
    // As faces shrink below a readable size, blend them into the same
    // colored field as their neighbors. Preserve identity during crossings.
    const photoMix = ease(clamp((radius - 5.5) / 9))
    const labelMix = ease(clamp((radius - 17) / 7))
    const portrait = (id: string) => !pic.style.private && !!cache.get(id)?.img
    for (const person of people) {
      const move = currentMove(person, t)
      if (!move) continue
      const { from, to, at, duration, crossing } = move
      const v = duration > 0 ? clamp((t - at) / duration) : 1
      if (!to && v >= 1) continue
      const a = from && lanes.get(from.lane)
      const b = to && lanes.get(to.lane)
      if (!a && !b) continue
      const u = ease(v)
      const alpha = lerp(a?.alpha ?? 0, b?.alpha ?? 0, u)
      if (alpha < 0.003) continue
      const source = a ?? b!,
        target = b ?? a!
      const slotA = cells[(from ?? to!).slot],
        slotB = cells[(to ?? from!).slot]
      const ax = source.x + slotA.x * pitch,
        ay = source.y + slotA.y * pitch
      const bx = target.x + slotB.x * pitch,
        by = target.y + slotB.y * pitch
      const color = target.color
      const bubble: Bubble = {
        id: person.id,
        x: lerp(ax, bx, u),
        y: lerp(ay, by, u),
        shade: person.shade,
        color,
        alpha,
      }
      if (crossing && v < 1 && a && b) {
        const h = Math.sin(Math.PI * v)
        const prev = Math.max(0, v - 0.125)
        const bend = 0.34 + person.shade * 0.095
        // Opposing flows take different arcs. The short trail identifies a
        // change even when the profile is just a few pixels in the export.
        const dx = board ? -Math.sign(by - ay) * 42 * bend : 0
        const dy = board
          ? 0
          : this.offsets?.get(move.trade) ??
            Math.sign(bx - ax) * bend * (pic.style.showFeed ? 62 : 95)
        const limitY = (y: number) =>
          this.band
            ? limitBand(y, radius)
            : board
            ? y
            : clamp(
                y,
                pic.style.showFeed ? 581 + radius : 609 + radius,
                pic.style.showFeed ? 849 - radius : 1065 - radius
              )
        bubble.x += h * dx
        bubble.y = limitY(bubble.y + h * dy)
        bubble.trail = {
          x: lerp(ax, bx, ease(prev)) + dx * Math.sin(Math.PI * prev),
          y: limitY(lerp(ay, by, ease(prev)) + dy * Math.sin(Math.PI * prev)),
          h,
          phase: v,
        }
        moving.push(bubble)
      } else if (person.id === pic.p.trader) {
        // Always paint the chosen holder last, even in a field of tiny dots.
        moving.push(bubble)
      } else {
        const mix = portrait(person.id) ? photoMix : labelMix
        if (mix < 1) dots(bubble)
        if (mix > 0) {
          bubble.alpha *= mix
          photos.push(bubble)
        }
      }
    }
    for (const [color, path] of batches) {
      c.fillStyle = color
      c.fill(path)
    }
    const base = c.globalAlpha
    for (const bubble of photos) {
      c.globalAlpha = base * bubble.alpha
      pic.face(bubble.id, bubble.x, bubble.y, radius)
    }
    c.globalAlpha = base
    const enlarge = pic.style.enlargeSwitches && !pic.style.private
    // Weight concurrent flights by their progress so adding one person
    // doesn't make every other portrait suddenly jump in size.
    const traffic = moving.reduce((n, b) => n + (b.trail?.h ?? 0), 0)
    if (enlarge || pic.p.trader)
      moving.sort(
        (a, b) =>
          Number(a.id === pic.p.trader) - Number(b.id === pic.p.trader) ||
          (a.trail?.h ?? 0) - (b.trail?.h ?? 0)
      )
    for (const bubble of moving) {
      const { color, trail } = bubble
      const featured = bubble.id === pic.p.trader
      const r = featured
        ? Math.max(radius * 1.25, 34) + (enlarge ? 13 * (trail?.h ?? 0) : 0)
        : enlarge && trail
        ? crossingRadius(radius, trail.phase, traffic, board)
        : radius
      const x = enlarge && board ? clamp(bubble.x, 566 + r, 862 - r) : bubble.x
      const y = this.band
        ? limitBand(bubble.y, r + (featured ? 9 : 0))
        : !enlarge
        ? bubble.y
        : board
        ? clamp(bubble.y, 367 + r, (pic.style.showFeed ? 842 : 1138) - r)
        : clamp(
            bubble.y,
            (pic.style.showFeed ? 581 : 609) + r,
            (pic.style.showFeed ? 849 : 1065) - r
          )
      if (trail)
        pic.with(trail.h * bubble.alpha, () => {
          // A light/dark edge separates the path from the destination field.
          const edge = pic.colors.paper
          const under = c.createLinearGradient(trail.x, trail.y, x, y)
          under.addColorStop(0, edge + '00')
          under.addColorStop(1, edge)
          c.strokeStyle = under
          c.lineWidth = Math.min(9, radius * 1.6)
          c.beginPath()
          c.moveTo(trail.x, trail.y)
          c.lineTo(x, y)
          c.stroke()
          const fade = c.createLinearGradient(trail.x, trail.y, x, y)
          fade.addColorStop(0, color + '00')
          fade.addColorStop(1, color + 'ED')
          c.strokeStyle = fade
          c.lineWidth = Math.min(5, radius * 0.93)
          c.beginPath()
          c.moveTo(trail.x, trail.y)
          c.lineTo(x, y)
          c.stroke()
        })
      pic.with(bubble.alpha, () => {
        if (featured) {
          pic.dot(x, y, r + 10, pic.colors.paper)
          pic.dot(x, y, r + 7, pic.colors.ink)
          pic.dot(x, y, r + 4, color)
          pic.face(bubble.id, x, y, r)
          return
        }
        if (
          r > 1 &&
          (portrait(bubble.id) ||
            labelMix > 0.5 ||
            (enlarge && r >= 12 && cache.has(bubble.id)))
        )
          pic.face(bubble.id, x, y, r)
        else pic.dot(x, y, r, color)
        if (trail)
          pic.with(Math.min(1, trail.h * 2.3), () => {
            const w = Math.min(r * 0.28, enlarge ? 2.7 : 2)
            c.lineWidth = w
            c.beginPath()
            c.arc(x, y, r - w / 2, 0, tau)
            c.strokeStyle = pic.colors.paper
            c.stroke()
            c.beginPath()
            c.arc(x, y, r - w * 1.35, 0, tau)
            c.strokeStyle = enlarge ? color : pic.colors.ink
            c.lineWidth = w * 0.72
            c.stroke()
          })
      })
    }
  }
}
