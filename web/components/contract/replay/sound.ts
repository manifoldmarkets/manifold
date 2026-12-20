import { clamp, signed, upper, type Plan } from './model'

export const rate = 48000
type Cue = {
  at: number
  direction: number
  kind: 'tap' | 'large' | 'largest' | 'swing'
  gain: number
  short?: boolean
}

// The order's own execution determines direction, including sales. Reserve
// space before and after big moves rather than playing over them in a burst.
export function tradeCues(p: Plan, followPace = false) {
  const events: Cue[] = []
  const largest = [...p.stars][0]
  for (const i of p.stars) {
    const trade = p.tape.trades[i]
    events.push({
      at: p.moments[i],
      direction: Math.sign(signed(trade)),
      kind: i === largest ? 'largest' : 'large',
      gain: 1,
    })
  }
  if (p.swing) {
    const { from, to } = p.swing
    const at = p.moments[to]
    if (events.every((c) => Math.abs(c.at - at) > 0.8)) {
      events.push({
        at,
        direction: Math.sign(
          p.tape.trades[to].price - p.tape.trades[from].price
        ),
        kind: 'swing',
        gain: 0.82,
      })
    }
  }
  const accents = events.map((c) => c.at)
  let last = -1
  // Use actual execution times. Even a compressed highlights edit can have
  // thousands of trades between two visible rows in the log. A rolling count
  // controls the spacing and level so a sprint stays audible without clipping.
  let left = 0
  const count = followPace ? p.moments.length : p.feed.length
  for (let j = 0; j < count; j++) {
    const i = followPace ? j : p.feed[j]
    const at = p.moments[i]
    if (at - last < 0.032) continue
    if (followPace) {
      while (p.moments[left] < at - 0.25) left++
    }
    const density = followPace ? i - left : 0
    const gap = followPace
      ? Math.max(0.032, 0.204 / Math.pow(1 + density, 0.28))
      : 0.28
    if (at - last < gap || accents.some((t) => at > t - 0.19 && at < t + 0.63))
      continue
    const trade = p.tape.trades[i]
    const level = 0.32 + 0.52 * clamp(Math.log1p(Math.abs(trade.amount)) / 7)
    events.push({
      at,
      direction: Math.sign(signed(trade)),
      kind: 'tap',
      gain: level * Math.min(1, Math.sqrt(gap / 0.107)),
      short: gap < 0.09,
    })
    last = at
  }
  return events.sort((a, b) => a.at - b.at)
}

const tau = Math.PI * 2
const { sin, exp } = Math
// A short felted wooden key, followed by a resonant body. No looping sample
// and no per-frame randomness: the exact same strike is heard after a seek.
function key(t: number, hz: number, decay: number) {
  if (t < 0) return 0
  const phase = tau * hz * t
  return (
    (sin(phase + 0.24 * sin(phase * 2.01) * exp(-t * 80)) +
      0.36 * sin(phase * 2.007) * exp(-t * 19) +
      0.21 * sin(phase * 3.93) * exp(-t * 73)) *
    exp(-t * decay) *
    Math.min(1, t * 690)
  )
}
const preroll = 0.16
const tail = 1.35
// All tracks share the C minor / E-flat major pentatonic notes. The
// biggest trade gets the full three-note gesture and a lower drum.
function strike(t: number, kind: Cue['kind'], up: boolean) {
  if (kind === 'tap')
    return (
      0.104 * key(t, up ? 880 : 590, 77) + 0.035 * key(t, up ? 1570 : 1190, 106)
    )
  const major = kind === 'largest'
  const swing = kind === 'swing'
  const h = Math.max(0, t)
  const sweep =
    (sin(810 * t + 1.6 * sin(1441 * t)) + 0.59 * sin(3200 * t + sin(108 * t))) *
    0.018 *
    exp(-((t + 0.034) ** 2) * 585)
  const drum =
    sin(tau * (73.42 * h + 2.54 * (1 - exp(-48 * h)))) +
    0.36 * sin(tau * (146.84 * h + 2.81 * (1 - exp(-72 * h))))
  const body =
    (swing ? 0 : major ? 0.27 : 0.205) *
    drum *
    exp(-12 * h) *
    Math.min(h * 570, 1)
  const first = key(t, up ? 466.16 : 784, 9)
  const second = key(t - 0.093, up ? 784 : 466.16, 6.4)
  const answer = major ? key(t - 0.204, up ? 1244.51 : 311.13, 5.5) : 0
  return sweep + body + 0.17 * first + 0.15 * second + 0.137 * answer
}

type Sample = { gain: Float32Array; note: Float32Array; lead: number }
const library = new Map<string, Sample>()
function sample({ kind, direction, short }: Cue) {
  const id = kind + direction + (short ? '-short' : '')
  const cached = library.get(id)
  if (cached) return cached
  const tap = kind === 'tap'
  const lead = tap ? 0 : Math.round(preroll * rate)
  const length = lead + Math.round((tap ? 0.092 : tail) * rate)
  const note = new Float32Array(length),
    gain = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const t = (i - lead) / rate
    const fade = clamp(Math.min(i, length - 1 - i) / 96)
    // Dampen the ringing tail during quick runs, keeping the pitch and attack.
    note[i] =
      strike(t, kind, direction > 0) * fade * (short ? 1.18 * exp(-t * 77) : 1)
    const dip = kind === 'largest' ? 0.56 : 0.41
    gain[i] = tap
      ? 1
      : 1 - dip * clamp((t + 0.14) / 0.14) * exp(-4.4 * Math.max(0, t - 0.16))
  }
  const s = { lead, note, gain }
  library.set(id, s)
  return s
}

export class TradeSounds {
  private times: number[]
  constructor(private cues: Cue[]) {
    this.times = cues.map((c) => c.at)
  }
  mix(a: Float32Array, start: number, channel: number) {
    const offset = Math.round(start * rate)
    for (
      let i = upper(this.times, start - tail - 1 / rate);
      i < this.cues.length &&
      this.times[i] < start + a.length / rate + preroll + 1 / rate;
      i++
    ) {
      const cue = this.cues[i]
      const { lead, note, gain } = sample(cue)
      const base = Math.round(cue.at * rate) - lead - offset
      const level =
        cue.gain * (1 + (channel === 0 ? 0.145 : -0.145) * cue.direction)
      for (
        let j = Math.max(0, base);
        j < Math.min(a.length, base + note.length);
        j++
      ) {
        const k = j - base
        a[j] = clamp(a[j] * gain[k] + note[k] * level, -0.985, 0.985)
      }
    }
  }
}

// Compare both settings on the same four seconds of trading. Before the
// history loads the demo includes a short run of quick trades.
export function tradePreview(p: Plan | undefined, followPace: boolean) {
  if (p) {
    let first = 0,
      peak = 0,
      start = 0
    for (const [i, at] of p.moments.entries()) {
      while (p.moments[first] < at - 3.5) first++
      if (i - first + 1 > peak) {
        peak = i - first + 1
        start = clamp((at + p.moments[first]) / 2 - 2, 0, p.length - 4)
      }
    }
    return { start, cues: tradeCues(p, followPace) }
  }
  const cues: Cue[] = [
    { at: 0.1, direction: 1, kind: 'tap', gain: 0.9 },
    { at: 0.39, direction: -1, kind: 'tap', gain: 0.83 },
    { at: 0.71, direction: 1, kind: 'tap', gain: 0.96 },
    { at: 1.28, direction: -1, kind: 'large', gain: 1 },
    { at: 2.55, direction: 1, kind: 'largest', gain: 1 },
  ]
  if (followPace) {
    for (let i = 0; i < 10; i++)
      cues.push({
        at: 0.79 + i * 0.048,
        direction: i % 3 ? 1 : -1,
        kind: 'tap',
        gain: 0.49,
        short: true,
      })
    cues.sort((a, b) => a.at - b.at)
  }
  return { start: 0, cues }
}

export function auditionTrades(
  done: () => void,
  p: Plan | undefined,
  followPace: boolean
) {
  const { start, cues } = tradePreview(p, followPace)
  const mix = new TradeSounds(cues)
  const buffer = new AudioBuffer({
    numberOfChannels: 2,
    sampleRate: rate,
    length: 4 * rate,
  })
  for (let i = 0; i < 2; i++) {
    const a = buffer.getChannelData(i)
    mix.mix(a, start, i)
    for (let j = 0; j < 480; j++) {
      a[j] *= j / 480
      a[a.length - 1 - j] *= j / 480
    }
  }
  const ctx = new AudioContext()
  const node = ctx.createBufferSource()
  node.buffer = buffer
  node.connect(ctx.destination)
  node.onended = done
  node.start()
  return {
    pause: () => {
      node.onended = null
      node.disconnect()
      void ctx.close()
    },
  }
}
