import type { PositionEvent } from './timeline'

type Place = { lane: string; slot: number }
export type Move = {
  trade: number
  from?: Place
  to?: Place
  crossing: boolean
  at: number
  duration: number
}
export type Holder = { id: string; moves: Move[]; shade: number }
export type Holders = {
  people: Holder[]
  previous: Int32Array
  capacity: number[]
  switches: number
  // These counts include traders outside a representative sample.
  counts: Map<string, { trade: number; size: number }[]>
}
export function holdersAt(h: Holders, lane: string, trade: number) {
  const points = h.counts.get(lane)
  if (!points) return 0
  let lo = 0,
    hi = points.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (points[mid].trade <= trade) lo = mid + 1
    else hi = mid
  }
  return points[lo - 1]?.size ?? 0
}

// Keep one compact slot per active account. Removing someone vacates a slot
// for the last person on that side, so each trade changes at most two tracks.
// Remember the last non-flat position across selling out and buying back in.
export function holderTracks(
  trades: PositionEvent[],
  lanes: (string | undefined)[],
  options?: { sample?: Set<string>; perAnswer?: boolean }
): Holders {
  const counts: Holders['counts'] = new Map()
  const active = new Map<string, string>()
  const count = (lane: string, trade: number, delta: number) => {
    const points = counts.get(lane) ?? []
    points.push({ trade, size: (points.at(-1)?.size ?? 0) + delta })
    counts.set(lane, points)
  }
  const groups = new Map<string, Holder[]>()
  const byId = new Map<string, Holder>()
  const previous = new Int32Array(trades.length).fill(-1)
  const capacity: number[] = []
  const last = new Map<string, { place: Place; trade: number }>()
  let largest = 0,
    switches = 0
  for (const [i, trade] of trades.entries()) {
    const id = trade.uid
    const key = options?.perAnswer ? trade.answerId + '/' + id : id
    const next = lanes[i]
    if (options) {
      const prev = active.get(key)
      if (next !== prev) {
        if (prev) count(prev, i, -1)
        if (next) {
          count(next, i, 1)
          active.set(key, next)
        } else active.delete(key)
      }
      if (options.sample && !options.sample.has(id)) {
        capacity.push(largest)
        continue
      }
    }
    let person = byId.get(key)
    if (!person) {
      const hash = [...id].reduce(
        (n, c) => Math.imul(n, 31) + c.charCodeAt(0),
        0
      )
      person = { id, moves: [], shade: (hash >>> 0) % 7 }
      byId.set(key, person)
    }
    const old = person.moves.at(-1)?.to
    if (old?.lane !== next) {
      if (old) {
        const source = groups.get(old.lane)!
        const tail = source.pop()!
        if (tail !== person) {
          source[old.slot] = tail
          tail.moves.push({
            trade: i,
            from: tail.moves.at(-1)!.to,
            to: old,
            crossing: false,
            at: 0,
            duration: 0,
          })
        }
      }
      const prior = last.get(key)
      const crossing = !!next && !!prior && prior.place.lane !== next
      let to: Place | undefined
      if (next) {
        const dest = groups.get(next) ?? []
        to = { lane: next, slot: dest.length }
        dest.push(person)
        groups.set(next, dest)
        largest = Math.max(largest, dest.length)
        if (crossing && prior) {
          previous[i] = prior.trade
          switches++
        }
        if (!prior || crossing) last.set(key, { place: to, trade: i })
      }
      if (old && prior) prior.place = old
      person.moves.push({
        trade: i,
        from: old ?? (crossing ? prior?.place : undefined),
        to,
        crossing,
        at: 0,
        duration: 0,
      })
    }
    capacity.push(largest)
  }
  return { people: [...byId.values()], previous, capacity, switches, counts }
}

// Reserve at least two 30fps frames between successive flips by the SAME
// account. Different people can cross concurrently. Scale only flexible
// gaps, keeping every-trade minimums, highlight holds and the final card.
export function timeCrossings(
  h: Holders,
  moments: number[],
  start: number,
  end: number,
  fixed: number,
  holds: (i: number) => number,
  spotlight?: string,
  executions?: number[],
  alignTransfers?: (end: number) => void
) {
  // A short overlap in the flights of different traders is fine. Let one
  // trader's repeat reversals queue for up to 160 ms before slowing the
  // market itself. This avoids a single rapid sequence stretching the film.
  const lag = 0.16
  const minimum = 0.07
  const flight = new Float64Array(moments.length)
  // Give the featured trader room to cross without extending a short film
  // for accounts with hundreds of switches.
  const featured = new Set<number>()
  if (spotlight)
    for (const person of h.people)
      if (person.id === spotlight)
        for (const move of person.moves)
          if (move.crossing) featured.add(move.trade)
  const focusTime = Math.min(
    0.52,
    ((end - start) * 0.32) / Math.max(1, featured.size)
  )
  let extra = 0
  if (h.switches) {
    const n = executions?.length ?? moments.length
    const target = end - 0.73 - holds(n - 1)
    const floor = new Float64Array(moments.length)
    // Transfers do not consume feed slots. Divide the minimum gap between
    // two fills across any intervening transfers in proportion to their
    // timing, keeping holds keyed to the real execution index.
    for (let i = 1; i < n; i++) {
      const left = executions?.[i - 1] ?? i - 1
      const right = executions?.[i] ?? i
      const span = moments[right] - moments[left]
      if (span <= 0) continue
      const minimumGap = fixed + holds(i - 1)
      for (let j = left + 1; j <= right; j++)
        floor[j] = (minimumGap * (moments[j] - moments[j - 1])) / span
    }
    const gaps = moments.map((at, i) =>
      Math.max(0, at - (moments[i - 1] ?? start) - floor[i])
    )
    const trial = new Float64Array(moments.length)
    const fit = (speed: number, gap: number) => {
      let at = start
      for (let i = 0; i < trial.length; i++) {
        at += floor[i] + speed * gaps[i]
        const prior = h.previous[i]
        const focus = featured.has(i)
        flight[i] =
          prior < 0
            ? at
            : Math.max(
                at,
                flight[prior] + (focus ? Math.max(gap, focusTime) : gap)
              )
        at = Math.max(at, flight[i] - (focus ? 0 : lag))
        trial[i] = at
      }
      // The pacing target reserves the last fill's hold. An adjustment
      // after that fill lives in the tail and must not shorten earlier gaps.
      return trial[executions?.[n - 1] ?? n - 1]
    }
    let separation = 0.115
    if (fit(0, separation) > start + (target - start) * 0.52) separation = 0.072
    if (fit(1, separation) > target + 1e-6) {
      // In pathological markets the switches alone can outlast the cut.
      extra = Math.max(0, Math.ceil(fit(0.045, separation) - target))
      let lo = 0,
        hi = 1
      for (let j = 0; j < 22; j++) {
        const mid = (lo + hi) / 2
        if (fit(mid, separation) > target + extra) hi = mid
        else lo = mid
      }
      fit(lo, separation)
      for (let i = 0; i < trial.length; i++) moments[i] = trial[i]
      if (executions && alignTransfers) {
        alignTransfers(end + extra)
        // Recompute flights on the new clock without moving any fill.
        for (let i = 0; i < moments.length; i++) {
          const prior = h.previous[i]
          const gap = featured.has(i)
            ? Math.max(separation, focusTime)
            : separation
          flight[i] =
            prior < 0 ? moments[i] : Math.max(moments[i], flight[prior] + gap)
        }
      }
    }
  }
  for (const person of h.people) {
    // A compaction while a person is in flight redirects their landing.
    // It must never interrupt (or duplicate) the actual side change.
    const path: Move[] = []
    let lockedUntil = 0
    for (const event of person.moves) {
      const prev = path.at(-1)
      // Closing and immediately reopening the same side may produce
      // several events inside one frame. None may cancel a crossing.
      event.at = Math.max(
        lockedUntil,
        event.crossing ? flight[event.trade] : moments[event.trade]
      )
      const duration = person.id === spotlight ? 0.52 : 0.38
      if (event.crossing)
        lockedUntil =
          event.at +
          (person.id === spotlight ? Math.max(minimum, focusTime) : minimum)
      if (
        prev?.crossing &&
        event.at - prev.at < duration &&
        event.to &&
        !event.crossing &&
        event.from
      ) {
        prev.to = event.to
        continue
      }
      path.push(event)
    }
    for (const [i, event] of path.entries()) {
      const maxTime = event.crossing
        ? person.id === spotlight
          ? 0.52
          : 0.38
        : 0.16
      event.duration = Math.max(
        0,
        Math.min(maxTime, (path[i + 1]?.at ?? Infinity) - event.at)
      )
    }
    person.moves = path
  }
  return extra
}

// Binary search keeps arbitrary seeks identical to a sequential export.
export function currentMove(person: Holder, t: number) {
  const a = person.moves
  let lo = 0,
    hi = a.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (a[mid].at <= t) lo = mid + 1
    else hi = mid
  }
  return a[lo - 1] as Move | undefined
}

// Reserve different heights for portraits passing one another. Choose near
// the natural arc when free, and reuse the oldest slot in a packed burst.
// Store offsets by trade so a seek follows exactly the same path as playback.
export function crossingOffsets(
  holders: Holders,
  grid: ReturnType<typeof uniformGrid>,
  height: number
) {
  const moves = holders.people.flatMap((h) => h.moves.filter((m) => m.crossing))
  const mid = (m: Move) => m.at + m.duration / 2
  moves.sort((a, b) => mid(a) - mid(b))
  const last = Array<number>(Math.max(2, Math.floor(height / 52))).fill(
    -Infinity
  )
  const offsets = new Map<number, number>()
  for (const move of moves) {
    const from = move.from!,
      to = move.to!
    const pitch = grid.steps[holders.capacity[move.trade] - 1]
    const y = ((grid.cells[from.slot].y + grid.cells[to.slot].y) * pitch) / 2
    const target = y + (from.lane === 'YES' ? height : -height) * 0.12
    const lane = (i: number) => (i / (last.length - 1) - 0.5) * (height - 70)
    const at = mid(move)
    let best = Infinity,
      chosen = 0
    for (let i = 0; i < last.length; i++) {
      const cost =
        Math.abs(lane(i) - target) +
        Math.max(0, last[i] + 0.065 - at) * height * 28
      if (cost < best) {
        best = cost
        chosen = i
      }
    }
    last[chosen] = at
    offsets.set(move.trade, lane(chosen) - y)
  }
  return offsets
}

// Ease out from the resting grid, hold the face legible through the middle
// of the flight, and ease back to the original size before it lands.
export function crossingRadius(
  base: number,
  phase: number,
  traffic: number,
  board: boolean
) {
  const v = Math.min(1, Math.max(0, Math.min(phase, 1 - phase) / 0.36))
  const peak =
    (board ? 25 : 34) / Math.sqrt(1 + Math.max(0, traffic - 3) * 0.067)
  return base + Math.max(base * 0.22, peak - base) * v * v * (3 - 2 * v)
}

// Fill a rounded rectangle from the center out. Every lane uses the same
// pitch at a given instant, regardless of its number of occupants.
export function uniformGrid(
  width: number,
  height: number,
  capacity: number,
  maxStep: number
) {
  const aspect = width / height
  const rows = Math.ceil(Math.sqrt(capacity / aspect)) + 2
  const cols = Math.ceil(Math.sqrt(capacity * aspect)) + 2
  const cells = []
  for (let i = -rows; i <= rows; i++) {
    for (let j = -cols; j <= cols; j++) {
      const x = j + 0.5 * (i % 2),
        y = i * Math.sqrt(0.75)
      cells.push({ x, y, rank: (x / aspect) ** 4 + y ** 4 })
    }
  }
  cells.sort((a, b) => a.rank - b.rank)
  cells.length = Math.max(1, capacity)
  let step = maxStep
  const steps = cells.map(({ x, y }) => {
    step = Math.min(
      step,
      width / (2 * Math.abs(x) + 1),
      height / (2 * Math.abs(y) + 1)
    )
    return step
  })
  return { cells, steps }
}
