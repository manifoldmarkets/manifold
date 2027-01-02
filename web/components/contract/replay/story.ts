import { clamp, upper, type Plan } from './model'
import { rate } from './sound'

export type Story =
  | {
      kind: 'Comeback'
      at: number
      lowAt: number
      high: number
      low: number
      subject: string
    }
  | { kind: 'Drop' | 'Surge' | 'Market pulse'; at: number }

// Require an actual winning outcome and a traded recovery. A resolution
// alone cannot turn an underdog into a comeback. On a linked board, follow
// the winning answer's own quotes even while it is off the visible page.
function comeback(p: Plan): Story | undefined {
  const { market, resolution, trades, book } = p.tape
  const winner = book?.answers.find((a) => a.id === market.resolution)
  if (
    book
      ? !market.shouldAnswersSumToOne || !winner
      : (market.outcomeType !== 'BINARY' && !p.tape.answer) ||
        (resolution !== 'YES' && resolution !== 'NO')
  )
    return
  let price: number | undefined
  let high = 0,
    low = 1,
    bottom = -1,
    q = 0
  let crossing: number | undefined, result: Story | undefined
  for (const [i, trade] of trades.entries()) {
    if (book && winner) {
      while (q < book.quotes.length && book.quotes[q].time <= trade.time) {
        const quote = book.quotes[q++]
        if (quote.id === winner.id) price = quote.price
        else if (book.matchup && quote.price != null) price = 1 - quote.price
      }
    } else price = resolution === 'NO' ? 1 - trade.price : trade.price
    if (price == null) continue
    if (price < 0.5) crossing = undefined
    if (high >= 0.6 && price <= 0.35 && price < low) {
      low = price
      bottom = i
    }
    if (bottom >= 0 && price >= 0.5 && crossing == null) crossing = i
    if (price < 0.6) continue
    if (crossing != null && trades[crossing].time > trades[bottom].time) {
      result = {
        kind: 'Comeback',
        at: p.moments[crossing],
        lowAt: p.moments[bottom],
        high,
        low,
        subject: winner?.shortText || winner?.text || resolution!,
      }
    }
    if (bottom >= 0) {
      high = 0
      low = 1
      bottom = -1
      crossing = undefined
    }
    high = Math.max(high, price)
  }
  return price != null && price >= 0.5 ? result : undefined
}

export function detectStory(p: Plan): Story {
  const recovery = comeback(p)
  if (recovery) return recovery
  if (p.swing) {
    const { from, to } = p.swing
    return {
      kind:
        p.tape.trades[to].price > p.tape.trades[from].price ? 'Surge' : 'Drop',
      at: p.moments[to],
    }
  }
  const biggest = [...p.stars][0]
  return {
    kind: 'Market pulse',
    at: biggest == null ? p.end : p.moments[biggest],
  }
}

// Each original stereo instrument has a four-second cell in instruments.mp3.
// Schedule notes once, then render only notes overlapping the requested chunk.
const root = {
  piano: 60,
  high: 72,
  pluck: 60,
  cello: 48,
  strings: 60,
  bass: 36,
  drum: 0,
  swell: 0,
  bell: 72,
}
type Instrument = keyof typeof root
const cells = Object.keys(root)
type Note = {
  start: number
  length: number
  source: number
  step: number
  volume: number
  pan: number
}
export class StoryMusic {
  private notes: Note[] = []
  private times: number[]
  constructor(p: Plan, private bank: Pick<AudioBuffer, 'getChannelData'>) {
    const story = detectStory(p)
    const play = (
      instrument: Instrument,
      at: number,
      key: number,
      volume: number,
      seconds: number,
      pan = 0
    ) => {
      const step = Math.pow(2, (key - root[instrument]) / 12)
      this.notes.push({
        start: Math.round(at * rate),
        length: Math.floor(rate * Math.min(3.98 / step, seconds)),
        source: cells.indexOf(instrument) * 4 * rate,
        step,
        volume,
        pan,
      })
    }
    // The score changes key center on the trade, regardless of duration
    // or the time set aside for large orders. Each bar is four beats.
    const peak = story.at
    const beat =
      story.kind === 'Comeback'
        ? p.tape.book
          ? 0.555
          : 0.48
        : story.kind === 'Market pulse'
        ? 0.55
        : 0.5
    const bar = 4 * beat
    const tension = [
      [36, 48, 55, 60, 62, 63, 67],
      [32, 44, 51, 58, 60, 63, 67],
      [29, 41, 48, 55, 56, 60, 65],
      [34, 46, 53, 58, 60, 62, 65],
    ]
    const open = [
      [39, 46, 55, 58, 63, 67, 70],
      [34, 46, 53, 58, 62, 65, 70],
      [36, 48, 55, 60, 63, 67, 72],
      [32, 44, 51, 60, 63, 67, 70],
    ]
    const max = Math.max(1, ...p.activity)
    const contours = [
      [5, 4, 3],
      [4, 3, 5],
      [3, 5, 4],
      [5, 3, 2],
    ]
    for (let k = -Math.ceil(peak / bar); peak + k * bar < p.end - 0.22; k++) {
      const at = peak + k * bar
      const after = k >= 0
      const rising =
        after && (story.kind === 'Comeback' || story.kind === 'Surge')
      const chord = (rising ? open : tension)[((k % 4) + 4) % 4]
      const i = clamp(
        Math.floor(((at - p.start) / (p.end - p.start)) * p.activity.length),
        0,
        p.activity.length - 1
      )
      const span = Math.max(
        1,
        Math.ceil((bar * p.activity.length) / (p.end - p.start))
      )
      const energy = Math.sqrt(Math.max(...p.activity.slice(i, i + span)) / max)
      const build = clamp(1 - Math.abs(k) / 4)
      const intensity = clamp(0.21 + 0.35 * energy + 0.59 * build)
      const quiet =
        story.kind === 'Comeback' && at < peak && at + bar > story.lowAt
      play('bass', at, chord[0], 0.25 + intensity * 0.095, bar * 0.9)
      play('piano', at, chord[1], 0.32, bar * 1.22, -0.16)
      if (k !== -1) play('drum', at, 0, 0.13 + intensity * 0.23, 0.6)
      for (const j of [1, 3, 5]) {
        play(
          j === 1 ? 'cello' : 'strings',
          at - 0.13,
          chord[j],
          0.086 + 0.102 * intensity,
          bar + 0.32,
          (j - 3) * 0.24
        )
      }
      const pattern =
        k % 2 === 0 ? [2, 4, 3, 5, 4, 2, 3, 5] : [1, 3, 5, 3, 4, 3, 2, 4]
      for (const [j, index] of pattern.entries()) {
        if (intensity < 0.61 && j % 2) continue
        if (k === -1 && j >= 6) continue
        const when = at + (beat * j) / 2
        play(
          'pluck',
          when,
          chord[index],
          (j % 2 ? 0.19 : 0.31) * (0.73 + intensity * 0.49),
          0.92,
          0.39 * Math.sin(j * 1.25)
        )
      }
      // Vary the melodic contour and rhythm with this bar's trade volume.
      const phrase = (Math.abs(k) + Math.round(energy * 3)) % contours.length
      const tune = rising
        ? k === 0
          ? [4, 5, 6]
          : [3, 6, 5]
        : after && story.kind === 'Drop'
        ? [5, 4, 2]
        : contours[phrase]
      const beats = energy > 0.72 ? [0, 0.75, 2.5] : [0, 1.5, 2.75]
      for (const [j, index] of tune.entries()) {
        if (
          (quiet && j > 0) ||
          (j === 2 && (k === -1 || (k % 3 === 1 && !rising))) ||
          (j === 1 && energy < 0.23)
        )
          continue
        const key = chord[index] + (quiet ? 0 : 12)
        const when = at + beat * beats[j]
        play(
          key >= 67 ? 'high' : 'piano',
          when,
          key,
          [0.31, 0.213, 0.182][j],
          1.87,
          j % 2 === 0 ? 0.21 : -0.26
        )
        if (rising && k < 3) play('bell', when + 0.017, key, 0.132, 1.65, -0.29)
      }
    }
    play('swell', peak - 1, 0, 0.22, 1.6)
    if (story.kind === 'Comeback') {
      play('cello', story.lowAt - 0.19, 43, 0.225, 2.61)
      play('drum', story.lowAt, 0, 0.32, 0.6)
    }
    // Reserve a separate cadence for the result card.
    const end = p.end + 0.18
    play('bass', end, 39, 0.31, 2.15)
    for (const [j, key] of [51, 58, 63, 67, 75].entries()) {
      play(
        key >= 67 ? 'high' : 'piano',
        end + 0.107 * j,
        key,
        0.26,
        2.52,
        0.31 * Math.cos(j * 2)
      )
      if (j < 4)
        play(
          j < 2 ? 'cello' : 'strings',
          end - 0.06,
          key,
          0.125,
          2.52,
          0.23 * Math.sin(j * 2)
        )
    }
    this.notes.sort((a, b) => a.start - b.start)
    this.times = this.notes.map((note) => note.start)
  }
  mix(a: Float32Array, start: number, channel: number) {
    const first = Math.round(start * rate)
    const samples = this.bank.getChannelData(channel)
    for (
      let j = upper(this.times, first - 4 * rate);
      j < this.notes.length && this.times[j] < first + a.length;
      j++
    ) {
      const note = this.notes[j]
      const offset = first - note.start
      const volume = note.volume * (1 + (channel === 0 ? -1 : 1) * note.pan)
      const n = Math.min(a.length, note.length - offset)
      for (let i = Math.max(0, -offset); i < n; i++) {
        const k = i + offset
        const pos = note.source + note.step * k
        const lo = Math.floor(pos)
        const v = samples[lo] + (samples[lo + 1] - samples[lo]) * (pos - lo)
        a[i] += v * volume * Math.min(1, (note.length - k) / (rate * 0.29))
      }
    }
    for (let i = 0; i < a.length; i++)
      a[i] =
        Math.tanh(a[i] * 1.16) *
        0.91 *
        Math.min(1, (first + i) / (rate * 0.025))
  }
}
