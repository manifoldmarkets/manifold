export type Crowd = 'representative' | 'all' | 'none'
export type Point = { x: number; y: number; r: number; side: number }
export type Snapshot = {
  at: number
  points: Map<string, Point>
}

export function portraitLimit(log: boolean) {
  return log ? 72 : 144
}

export function bounds(log: boolean) {
  return log ? { y: 715, height: 268 } : { y: 837, height: 456 }
}

const width = 438
export const center = (side: number) => 540 - side * 260

// Visit the hexagonal lattice from the center out. The same order works
// for every number of faces up to the portrait budget, even on a one-sided bet.
function lattice(height: number, step: number) {
  const points = []
  for (let b = -Math.ceil(height / step); b <= Math.ceil(height / step); b++) {
    const y = b * Math.sqrt(0.75) * step
    for (let a = -Math.ceil(width / step); a <= Math.ceil(width / step); a++) {
      const x = (a + (b % 2) / 2) * step
      const distance = 2 * Math.hypot(x / width, y / height)
      if (distance <= 1) points.push({ x, y, distance })
    }
  }
  return points
}
const order = (log: boolean) =>
  lattice(bounds(log).height, 15).sort((a, b) => a.distance - b.distance)
const compact = order(true),
  full = order(false)

export function placeCrowd(
  ids: string[],
  side: number,
  prev: Map<string, Point>,
  points: Map<string, Point>,
  log: boolean
) {
  if (!ids.length) return
  const { y, height } = bounds(log)
  const cells = (log ? compact : full).slice(0, ids.length)
  const xValues = cells.map((c) => c.x),
    yValues = cells.map((c) => c.y)
  const lo = Math.min(...xValues),
    hi = Math.max(...xValues)
  const top = Math.min(...yValues),
    bottom = Math.max(...yValues)
  const scale = Math.min(
    (log ? 130 : 169) / 15,
    width / (hi - lo + 15),
    height / (bottom - top + 15)
  )
  const places = cells.map((c) => ({
    x: center(side) + (c.x - (lo + hi) / 2) * scale,
    y: y + (c.y - (bottom + top) / 2) * scale,
    r: scale * 6.92,
    side,
  }))
  ids.sort(
    (a, b) =>
      Number(prev.get(b)?.side === side) - Number(prev.get(a)?.side === side)
  )
  for (const id of ids) {
    const old = prev.get(id)
    // Match each returning holder to a nearby vacancy. New arrivals take
    // the remaining slots, in the same deterministic order on every seek.
    let idx = 0
    if (old) {
      let best = Infinity
      for (let j = 0; j < places.length; j++) {
        const d = (places[j].x - old.x) ** 2 + (places[j].y - old.y) ** 2
        if (d < best) {
          idx = j
          best = d
          if (d < 0.001) break
        }
      }
    }
    points.set(id, places.splice(idx, 1)[0])
  }
}
