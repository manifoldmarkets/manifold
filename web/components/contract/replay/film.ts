import type { StreamTargetChunk } from 'mediabunny'
import type { Plan } from './model'
import { clamp, upper } from './model'
import { Picture, type Style } from './picture'

const rate = 48000
export const music = {
  score: 'Original · Chamber',
  afterhours: 'After Hours · Lo-fi',
  momentum: 'Momentum · House',
  horizon: 'Horizon · Ambient',
  none: 'No music',
}
export type Track = keyof typeof music
export type Sound = { track: Track; effects: boolean }
export const trackUrl = (track: Exclude<Track, 'none'>) =>
  '/replay/' + track + '.mp3'
let loaded: { track: Track; buffer: Promise<AudioBuffer> } | undefined
function getMusic(track: Track) {
  if (track === 'none') return undefined
  if (loaded?.track === track) return loaded.buffer
  const buffer = fetch(trackUrl(track))
    .then((r) => r.arrayBuffer())
    .then((b) => new OfflineAudioContext(2, rate, rate).decodeAudioData(b))
    .catch((error: unknown) => {
      if (loaded?.buffer === buffer) loaded = undefined
      throw error
    })
  loaded = { track, buffer }
  return buffer
}
// Compose the preview and export from the same sample clock. A bounded buffer
// keeps the full bet log playable even when it runs for many minutes.
export class Score {
  private readonly times: number[]
  private readonly cues: { at: number; side: number; accent: boolean }[] = []
  constructor(
    readonly p: Plan,
    readonly music: AudioBuffer | undefined,
    effects: boolean
  ) {
    if (!effects) {
      this.times = []
      return
    }
    let last = -1
    for (const i of p.feed) {
      const accent = p.stars.has(i),
        at = p.moments[i]
      if (!accent && at - last < 0.228) continue
      this.cues.push({ at, side: p.tape.trades[i].side, accent })
      last = at
    }
    if (p.swing) {
      for (const i of [p.swing.from, p.swing.to]) {
        const at = p.moments[i]
        if (this.cues.every((c) => !c.accent || Math.abs(c.at - at) > 0.38))
          this.cues.push({
            at,
            side: i === p.swing.from ? -1 : 1,
            accent: true,
          })
      }
      this.cues.sort((a, b) => a.at - b.at)
    }
    this.times = this.cues.map((v) => v.at)
  }
  chunk(start: number, n: number) {
    const b = new AudioBuffer({
      numberOfChannels: 2,
      sampleRate: rate,
      length: Math.round(rate * n),
    })
    const len = this.p.length,
      cut = len - 5
    for (let j = 0; j < 2; j++) {
      const a = b.getChannelData(j),
        src = this.music?.getChannelData(j)
      if (src)
        for (let i = 0; i < a.length; i++) {
          const k = i + Math.round(start * rate),
            t = k / rate
          const pos = k % (32 * rate),
            sec = pos / rate
          const blend = clamp((t - cut + 0.18) / 0.23)
          const tail = src[k + (37 - len) * rate] || 0
          const v =
            (src[pos] || 0) *
              Math.min(1, (32 - sec) * 7, sec * 19) *
              (1 - blend) +
            tail * blend
          a[i] = v * 0.865 * Math.min(1, (len - t) * 4)
        }
      for (
        let c = upper(this.times, start - 1.5);
        c < this.cues.length && this.times[c] < start + n;
        c++
      ) {
        const { at, side, accent } = this.cues[c],
          t0 = Math.round((at - start) * rate)
        const pan = (j === 0 ? 1 : -1) * side
        const f =
          2 *
          Math.PI *
          (accent ? (side > 0 ? 622.254 : 466.16) : side > 0 ? 1920 : 1390)
        const to = Math.min(
          a.length,
          t0 + Math.floor(rate * (accent ? 1.45 : 0.048))
        )
        for (let i = Math.max(0, t0); i < to; i++) {
          const t = (i - t0) / rate
          const note = accent
            ? 0.105 *
                (Math.sin(t * f) + 0.27 * Math.sin(t * f * 2.006)) *
                Math.exp(-5.2 * t) *
                Math.min(t * 400, 1) +
              0.082 *
                Math.sin(t * 477 + 2 * (1 - Math.exp(-66 * t))) *
                Math.exp(-12 * t)
            : 0.034 *
              Math.sin(t * f + 0.7 * Math.sin(t * 3880)) *
              Math.exp(-152 * t) *
              Math.min(t * 2400, 1)
          a[i] = clamp(a[i] + note * (1 + 0.2 * pan), -0.985, 0.985)
        }
      }
    }
    return b
  }
}
async function score(p: Plan, sound: Sound) {
  return new Score(p, await getMusic(sound.track), sound.effects)
}
export class Player {
  ctx?: AudioContext
  private nodes = new Set<AudioBufferSourceNode>()
  private token = 0
  private timer = 0
  stop() {
    this.token++
    clearTimeout(this.timer)
    for (const node of this.nodes) node.stop()
    this.nodes.clear()
  }
  close() {
    this.stop()
    void this.ctx?.close()
    this.ctx = undefined
  }
  async begin(p: Plan, sound: Sound, at: () => number, playing: () => boolean) {
    this.stop()
    const ticket = this.token
    this.ctx ??= new AudioContext({ sampleRate: rate })
    const ctx = this.ctx
    await ctx.resume()
    const track = await score(p, sound)
    if (ticket !== this.token || !playing()) return
    const offset = at(),
      anchor = ctx.currentTime
    let ahead = offset
    const pump = () => {
      if (ticket !== this.token || !playing() || ahead >= p.length) return
      if (ahead < at() - 0.06) ahead = at()
      if (ahead <= at() + 2.5 && ahead < p.length - 0.0001) {
        const n = Math.min(3, p.length - ahead)
        const node = ctx.createBufferSource()
        node.buffer = track.chunk(ahead, n)
        node.connect(ctx.destination)
        const start = anchor + ahead - offset
        node.start(
          Math.max(ctx.currentTime, start),
          Math.max(0, ctx.currentTime - start)
        )
        this.nodes.add(node)
        node.onended = () => this.nodes.delete(node)
        ahead += n
      }
      this.timer = window.setTimeout(pump, 200)
    }
    pump()
  }
}
type Picker = {
  showSaveFilePicker?: (o: {
    suggestedName: string
    types: { description: string; accept: Record<string, string[]> }[]
  }) => Promise<FileSystemFileHandle>
}
export async function encode(
  p: Plan,
  style: Style,
  fps: number,
  sound: Sound,
  name: string,
  signal: AbortSignal,
  progress: (pct: number, c: HTMLCanvasElement) => void
) {
  const audible = sound.track !== 'none' || sound.effects
  if (typeof VideoEncoder === 'undefined')
    throw Error(
      'MP4 export needs WebCodecs. Open this market in a recent desktop version of Chrome or Edge.'
    )
  const picker = window as Window & Picker
  if (p.length > 150 && !picker.showSaveFilePicker)
    throw Error(
      'To save a film this long directly to disk, open this market in desktop Chrome or Edge, or choose Highlights.'
    )
  const handle =
    p.length > 150
      ? await picker.showSaveFilePicker?.({
          suggestedName: name,
          types: [
            { description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } },
          ],
        })
      : undefined
  signal.throwIfAborted()
  const canvas = document.createElement('canvas')
  canvas.width = 1080
  canvas.height = 1350
  const frame = new Picture(canvas, p, { ...style })
  const bitrate = fps === 60 ? 8_500_000 : 5_600_000
  const codec = 'avc1.64002a'
  if (
    !(
      await VideoEncoder.isConfigSupported({
        width: 1080,
        height: 1350,
        codec,
        bitrate,
        framerate: fps,
      })
    ).supported
  )
    throw Error(
      'This browser cannot encode 1080p H.264. Try a recent desktop version of Chrome or Edge.'
    )
  if (
    audible &&
    (typeof AudioEncoder === 'undefined' ||
      !(
        await AudioEncoder.isConfigSupported({
          codec: 'mp4a.40.2',
          numberOfChannels: 2,
          sampleRate: rate,
          bitrate: 160000,
        })
      ).supported)
  )
    throw Error(
      'This browser cannot encode AAC. Disable music and trade sounds or try Chrome on Windows or macOS.'
    )
  // Keep the encoder out of the editor's initial download. The file picker
  // above still runs within the user's original click.
  const {
    AudioBufferSource,
    BufferTarget,
    CanvasSource,
    Mp4OutputFormat,
    Output,
    StreamTarget,
  } = await import('mediabunny')
  signal.throwIfAborted()
  const mix = audible ? await score(p, sound) : null
  signal.throwIfAborted()
  const file = await handle?.createWritable()
  const target = file
    ? new StreamTarget(
        new WritableStream<StreamTargetChunk>({
          write: (chunk) => file.write(chunk),
        }),
        { chunked: true }
      )
    : new BufferTarget()
  const out = new Output({
    format: new Mp4OutputFormat({ fastStart: file ? false : 'in-memory' }),
    target,
  })
  const video = new CanvasSource(canvas, {
    codec: 'avc',
    bitrate,
    keyFrameInterval: 2,
    fullCodecString: codec,
  })
  const audio = mix
    ? new AudioBufferSource({ codec: 'aac', bitrate: 160000 })
    : null
  try {
    out.addVideoTrack(video, { frameRate: fps })
    if (audio) out.addAudioTrack(audio)
    await out.start()
    const n = p.length * fps
    for (let i = 0; i < n; i++) {
      signal.throwIfAborted()
      if (mix && audio && i % fps === 0) await audio.add(mix.chunk(i / fps, 1))
      frame.draw(i / fps)
      await video.add(i / fps, 1 / fps)
      if (i % 12 === 0) {
        progress((i + 1) / n, canvas)
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    signal.throwIfAborted()
    await out.finalize()
    await file?.close()
    return target instanceof BufferTarget
      ? new File([target.buffer!], name, { type: 'video/mp4' })
      : null
  } catch (e) {
    await out.cancel().catch(() => {})
    await file?.abort().catch(() => {})
    throw e
  }
}
