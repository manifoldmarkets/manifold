import type { StreamTargetChunk } from 'mediabunny'
import type { Plan } from './model'
import { checkReplayAbort, finalizeReplay } from './requests'
import { clamp } from './model'
import { StoryMusic, detectStory } from './story'
import { rate, tradeCues, TradeSounds } from './sound'
import { Picture, type Style } from './picture'

export const music = {
  score: 'Original · Chamber',
  story: 'Story score · Adaptive',
  current: 'Current · Breakbeat',
  arc: 'Arc · Cinematic',
  momentum: 'Momentum · House',
  horizon: 'Horizon · Ambient',
  none: 'No music',
}
export type Track = keyof typeof music
export type Sound = { track: Track; effects: boolean; followPace: boolean }
export const trackUrl = (track: Exclude<Track, 'none'>) =>
  '/replay/' + (track === 'story' ? 'instruments' : track) + '.mp3'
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
  private readonly effects?: TradeSounds
  constructor(
    readonly p: Plan,
    readonly music: AudioBuffer | undefined,
    sound: Sound,
    private readonly story?: StoryMusic
  ) {
    if (sound.effects)
      this.effects = new TradeSounds(tradeCues(p, sound.followPace))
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
      if (this.story) {
        this.story.mix(a, start, j)
        for (let i = 0; i < a.length; i++)
          a[i] *= clamp((len - start - i / rate) * 2.7)
      }
      this.effects?.mix(a, start, j)
    }
    return b
  }
}
async function score(p: Plan, sound: Sound) {
  const music = await getMusic(sound.track)
  return sound.track === 'story' && music
    ? new Score(p, undefined, sound, new StoryMusic(p, music))
    : new Score(p, music, sound)
}
// Audition the actual score around this replay's turning point.
export function listenStory(
  p: Plan,
  output: GainNode,
  done: () => void,
  failed: () => void
) {
  const src = output.context.createBufferSource()
  src.connect(output)
  let cancelled = false
  let started = false
  src.onended = done
  void score(p, { track: 'story', effects: false, followPace: false })
    .then((track) => {
      if (cancelled) return
      const n = Math.min(11, p.length)
      const at = clamp(detectStory(p).at - 5.5, 0, p.length - n)
      src.buffer = track.chunk(at, n)
      for (let j = 0; j < 2; j++) {
        const a = src.buffer.getChannelData(j)
        for (let i = 0; i < a.length; i++)
          a[i] *= Math.min(
            1,
            i / (rate * 0.13),
            (a.length - 1 - i) / (rate * 0.48)
          )
      }
      src.start()
      started = true
    })
    .catch(() => {
      if (!cancelled) failed()
    })
  return {
    pause: () => {
      cancelled = true
      src.onended = null
      if (started) src.stop()
      src.disconnect()
    },
  }
}
export class Player {
  private bus?: { ctx: AudioContext; gain: GainNode }
  private volume = 1
  private directSample?: HTMLAudioElement

  // Only browser playback goes through this gain. MP4 export reads Score directly.
  setVolume(level: number) {
    this.volume = clamp(level)
    if (this.directSample) this.applyDirectVolume(this.directSample)
    if (this.bus) {
      const { ctx, gain } = this.bus
      gain.gain.setTargetAtTime(this.volume, ctx.currentTime, 0.008)
    }
  }

  private output() {
    if (!this.bus) {
      const ctx = new AudioContext({ sampleRate: rate })
      const gain = ctx.createGain()
      gain.gain.value = this.volume
      gain.connect(ctx.destination)
      this.bus = { ctx, gain }
    }
    return this.bus
  }

  sampleOutput() {
    const bus = this.output()
    // Closing the editor can interrupt a pending resume.
    void bus.ctx.resume().catch(() => {})
    return bus
  }

  private applyDirectVolume(el: HTMLAudioElement) {
    el.muted = this.volume === 0
    el.volume = this.volume
  }

  musicSample(url: string) {
    if (typeof AudioContext !== 'undefined') {
      try {
        const { ctx, gain } = this.sampleOutput()
        const el = new Audio(url)
        const node = ctx.createMediaElementSource(el)
        node.connect(gain)
        return { el, disconnect: () => node.disconnect() }
      } catch {
        // Some browsers expose Web Audio but refuse a new context or source.
      }
    }
    // A routed element can't be detached from its source. Use a fresh one.
    const el = new Audio(url)
    this.directSample = el
    this.applyDirectVolume(el)
    return {
      el,
      disconnect: () => {
        if (this.directSample === el) this.directSample = undefined
      },
    }
  }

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
    void this.bus?.ctx.close()
    this.bus = undefined
  }
  async begin(p: Plan, sound: Sound, at: () => number, playing: () => boolean) {
    this.stop()
    const ticket = this.token
    const { ctx, gain } = this.output()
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
        node.connect(gain)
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
export const touchDevice = () => window.matchMedia('(pointer: coarse)').matches
export const savesToDisk = (length: number) =>
  length > (touchDevice() ? 90 : 150)

const codec = 'avc1.64002a'
const videoBitrate = (fps: number) => (fps === 60 ? 8_500_000 : 5_600_000)

// Check before the save button is enabled. The picker itself must be called
// synchronously from the user's click or browsers reject the gesture.
export async function checkExport(
  fps: number,
  audible: boolean,
  direct: boolean
) {
  if (typeof VideoEncoder === 'undefined')
    throw Error(
      'MP4 export needs WebCodecs. Open this market in a recent desktop version of Chrome or Edge.'
    )
  const picker = window as Window & Picker
  if (direct && !picker.showSaveFilePicker)
    throw Error(
      'To save a film this long directly to disk, open this market in desktop Chrome or Edge, or choose Highlights.'
    )
  const bitrate = videoBitrate(fps)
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
}

export async function encode(
  p: Plan,
  style: Style,
  fps: number,
  sound: Sound,
  name: string,
  signal: AbortSignal,
  progress: (pct: number, c: HTMLCanvasElement) => void,
  onCommit?: () => void
) {
  const audible = sound.track !== 'none' || sound.effects
  const direct = savesToDisk(p.length)
  const picker = window as Window & Picker
  const handle = direct
    ? await picker.showSaveFilePicker?.({
        suggestedName: name,
        types: [
          { description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } },
        ],
      })
    : undefined
  checkReplayAbort(signal)
  await checkExport(fps, audible, direct)
  checkReplayAbort(signal)
  const canvas = document.createElement('canvas')
  canvas.width = 1080
  canvas.height = 1350
  const frame = new Picture(canvas, p, { ...style })
  const bitrate = videoBitrate(fps)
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
  checkReplayAbort(signal)
  const mix = audible ? await score(p, sound) : null
  checkReplayAbort(signal)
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
      checkReplayAbort(signal)
      if (mix && audio && i % fps === 0) await audio.add(mix.chunk(i / fps, 1))
      frame.draw(i / fps)
      await video.add(i / fps, 1 / fps)
      if (i % 12 === 0) {
        progress((i + 1) / n, canvas)
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    await finalizeReplay(out, signal, file, onCommit)
    return target instanceof BufferTarget
      ? new File([target.buffer!], name, { type: 'video/mp4' })
      : null
  } catch (e) {
    await out.cancel().catch(() => {})
    await file?.abort().catch(() => {})
    throw e
  }
}
