import {
  DownloadIcon,
  PencilIcon,
  ChevronDownIcon,
  AdjustmentsIcon,
  FilmIcon,
  LinkIcon,
  RefreshIcon,
  ShareIcon,
} from '@heroicons/react/outline'
import { PauseIcon, PlayIcon } from '@heroicons/react/solid'
import { isMultiCpmm, type Contract } from 'common/contract'
import { getShareUrl } from 'common/util/share'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Button } from 'web/components/buttons/button'
import { TraderChooser, useTrader } from './trader-chooser'
import {
  modes,
  hasMatch,
  turningPoints,
  kickoff,
  type ReplayMode,
} from './replay-stories'
import { day, formatTime, zone } from './pacific'
import ShortToggle from 'web/components/widgets/short-toggle'
import { useUser } from 'web/hooks/use-user'
import { db } from 'web/lib/supabase/db'
import {
  chartEvents,
  chartFrame,
  eventOdds,
  filmTime,
  withChartEvents,
  type ChartNote,
} from './chart-events'
import { copyToClipboard } from 'web/lib/util/copy'
import { palette, presets, type Theme } from './themes'
import {
  flagParts,
  flagKey,
  hasFlag,
  loadFlags,
  plainLabel,
  type FlagImages,
} from './replay-flags'
import { answerLabel, capacity } from './leaderboard'
import { detectStory } from './story'
import {
  encode,
  listenStory,
  Player,
  music,
  trackUrl,
  type Sound,
  type Track,
} from './film'
import {
  replayView,
  clearPortraits,
  loadMarket,
  portraits,
  type Source,
} from './market'
import { auditionTrades } from './sound'
import { portraitLimit, type Crowd } from './crowd'
import {
  clamp,
  highlightTime,
  hasPercent,
  tradeRaisesYes,
  upper,
  makePlan,
  num,
  priceLabel,
  tape,
  type Plan,
} from './model'
import { amount, Picture, ReplayArt, type Style } from './picture'

const clock = (n: number) =>
  Math.floor(n / 60) + ':' + String(Math.floor(n) % 60).padStart(2, '0')
const problem = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong. Please try again.'
const field =
  'bg-canvas-0 border-ink-300 text-ink-900 mt-1 block w-full min-w-0 rounded-lg border px-2 py-2 text-sm font-normal'
const row = 'flex items-center justify-between gap-2'
const toggle =
  'rounded border-ink-300 text-primary-500 focus:ring-primary-500 h-4 w-4'
let face: Promise<FontFace> | undefined
function loadTypeface() {
  if (!face)
    face = new FontFace('ReplayGeist', 'url(/replay/geist.woff2)', {
      weight: '100 900',
    })
      .load()
      .then((f) => {
        document.fonts.add(f)
        return f
      })
  return face
}

export default function ReplayEditor({
  contract,
  initialAnswer,
}: {
  contract: Contract
  initialAnswer?: string
}) {
  const [source, setSource] = useState<Source>()
  const [notes, setNotes] = useState<ChartNote[] | null>([])
  const [status, setStatus] = useState('Reading trades…')
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const { id } = contract
  const user = useUser()
  const link = getShareUrl(contract, user?.username)
  useEffect(() => {
    const ctrl = new AbortController()
    const { signal } = ctrl
    setSource(undefined)
    setNotes([])
    setStatus('Reading trades…')
    setError('')
    Promise.all([
      loadMarket(id, initialAnswer, signal, setStatus),
      loadTypeface().catch(() => undefined),
      // Re-read on every open, including notes added to a resolved market
      // after the current page loaded. Annotation failures are non-fatal.
      db
        .from('chart_annotations')
        .select('id,contract_id,answer_id,event_time,text')
        .eq('contract_id', id)
        .order('event_time')
        .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(10000)])),
    ])
      .then(([s, , annotations]) => {
        if (!signal.aborted) {
          setNotes(annotations.data)
          setSource(s)
        }
      })
      .catch((e: unknown) => {
        if (!signal.aborted) setError(problem(e))
      })
    return () => {
      ctrl.abort()
      clearPortraits()
    }
  }, [id, initialAnswer, attempt])
  return (
    <section className="flex max-h-[calc(100dvh-5rem)] flex-col">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-3 pt-4 sm:px-6 sm:pt-5">
        <FilmIcon className="text-primary-600 h-6 w-6" aria-hidden />
        <h2 className="text-ink-1000 text-xl font-semibold">Create replay</h2>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-4 pt-1 sm:px-6 sm:pb-6">
        <Studio
          contract={contract}
          source={source}
          notes={notes}
          username={user?.username}
          selfId={user?.id}
          link={link}
          initialAnswer={initialAnswer}
          status={status}
          importError={error}
          retry={() => retry((n) => n + 1)}
        />
      </div>
    </section>
  )
}

function ReplayChoices<T extends string>({
  label,
  options,
  value,
  change,
}: {
  label: string
  options: readonly (readonly [T, string])[]
  value: T
  change: (next: T) => void
}) {
  return (
    <div className={row + ' flex-wrap'}>
      <span>{label}</span>
      <div
        role="group"
        aria-label={label}
        className="bg-canvas-100 flex gap-0.5 rounded-lg p-0.5"
      >
        {options.map(([mode, text]) => (
          <button
            key={mode}
            type="button"
            aria-pressed={mode === value}
            onClick={() => change(mode)}
            className={
              'rounded-md px-2 py-1.5 text-xs font-medium ' +
              (mode === value
                ? 'bg-canvas-0 text-primary-600 shadow-sm'
                : 'text-ink-600 hover:text-ink-900')
            }
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  )
}

function useFlagImages(key: string) {
  const [loaded, setLoaded] = useState<{ key: string; images: FlagImages }>()
  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(6500),
    ])
    void loadFlags(key, signal).then((images) => {
      if (!controller.signal.aborted) setLoaded({ key, images })
    })
    return () => controller.abort()
  }, [key])
  return { flags: loaded?.images, flagsLoading: !!key && key !== loaded?.key }
}
function FlagLabel({ value, flags }: { value: string; flags?: FlagImages }) {
  return (
    <>
      {flagParts(value).map((part, i) => {
        if (typeof part === 'string') return part
        const img = flags?.get(part.code)
        return img ? (
          <img
            key={i}
            alt={part.code.toUpperCase()}
            className="border-ink-200 mr-[.22em] inline-block h-[.76em] w-[1.12em] rounded-[2px] border object-cover align-baseline"
            src={img.src}
          />
        ) : (
          part.fallback
        )
      })}
    </>
  )
}
function poster(p: Plan) {
  const i =
    [...p.stars]
      .sort((a, b) => a - b)
      .find(
        (i) => p.moments[i] > p.length * 0.35 && p.tape.trades[i].amount > 0
      ) ?? [...p.stars][0]
  return i == null ? p.length * 0.65 : highlightTime(p, i)
}

function usePreview(
  plan: Plan | undefined,
  style: Style,
  sound: Sound,
  onError: (msg: string) => void
) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const slider = useRef<HTMLInputElement>(null)
  const counter = useRef<HTMLSpanElement>(null)
  const picture = useRef<Picture>()
  const previous = useRef<Plan>()
  const audio = useRef<Player>()
  const raf = useRef(0)
  const at = useRef(0)
  const initial = useRef(true)
  const [playing, setPlaying] = useState(false)
  const redraw = useCallback(() => {
    const frame = picture.current
    if (!frame) return
    frame.draw(at.current)
    if (slider.current) slider.current.value = String(at.current)
    if (counter.current)
      counter.current.textContent =
        clock(at.current) + ' / ' + clock(frame.length)
  }, [])
  const pause = useCallback(() => {
    cancelAnimationFrame(raf.current)
    audio.current?.stop()
    setPlaying(false)
  }, [])
  useEffect(() => {
    if (!plan || !canvas.current) {
      pause()
      previous.current = undefined
      picture.current = undefined
      return
    }
    if (previous.current !== plan) {
      pause()
      const old = previous.current
      if (
        old &&
        !initial.current &&
        (old.chart?.base ?? old) === (plan.chart?.base ?? plan)
      ) {
        const frame = chartFrame(old.chart, at.current)
        const id = old.chart?.events[frame.index]?.id
        const next = plan.chart?.events.findIndex((e) => e.id === id) ?? -1
        at.current =
          next >= 0
            ? plan.chart!.starts[next] + frame.elapsed
            : filmTime(plan, frame.time)
      } else if (
        old?.tape === plan.tape &&
        old.length === plan.length &&
        !initial.current
      ) {
        if (
          old.linger !== plan.linger ||
          old.crowd !== plan.crowd ||
          old.trader !== plan.trader
        ) {
          const i = upper(old.moments, at.current) - 1
          if (i >= 0 && at.current < old.end)
            at.current = highlightTime(plan, i)
        }
      } else {
        initial.current = true
        at.current = poster(plan)
      }
      previous.current = plan
    }
    picture.current = new Picture(canvas.current, plan, style)
    redraw()
  }, [plan, style, pause, redraw])
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current)
      audio.current?.stop()
      picture.current = undefined
    },
    []
  )
  useEffect(() => () => audio.current?.close(), [])
  const seek = (t: number) => {
    if (!plan) return
    pause()
    initial.current = false
    at.current = clamp(t, 0, plan.length)
    redraw()
  }
  const play = () => {
    if (!plan) return
    if (playing) {
      pause()
      return
    }
    if (initial.current || at.current >= plan.length) at.current = 0
    initial.current = false
    const start = performance.now() - at.current * 1000
    setPlaying(true)
    if (sound.track !== 'none' || sound.effects) {
      const player = (audio.current ??= new Player())
      void player
        .begin(
          plan,
          sound,
          () => at.current,
          () => !!picture.current
        )
        .catch(() =>
          onError('Preview sound could not start. Try turning music off.')
        )
    }
    const loop = () => {
      at.current = Math.min((performance.now() - start) / 1000, plan.length)
      redraw()
      if (at.current < plan.length) raf.current = requestAnimationFrame(loop)
      else pause()
    }
    loop()
  }
  return {
    canvas,
    slider,
    counter,
    picture,
    redraw,
    pause,
    playing,
    play,
    seek,
  }
}

function ThemePicker({
  theme,
  onChange,
}: {
  theme: Theme
  onChange: (v: Theme) => void
}) {
  return (
    <div>
      <div className="mb-1.5 font-medium">Theme</div>
      <div
        className="grid grid-cols-4 gap-2"
        role="group"
        aria-label="Choose a replay theme"
      >
        {presets.map((preset) => {
          const selected = preset.palette === theme.palette
          const colors = palette(selected ? theme : preset)
          const classic = (selected ? theme : preset).type === 'Serif'
          return (
            <button
              key={preset.palette}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(preset)}
              className="group min-w-0 text-center text-xs"
            >
              <span
                aria-hidden
                style={{ background: colors.paper, color: colors.ink }}
                className={
                  'group-hover:border-primary-500 mb-1 flex h-11 items-center justify-center gap-2 rounded-lg border ' +
                  (selected
                    ? 'border-primary-600 ring-primary-500 ring-1'
                    : 'border-ink-200')
                }
              >
                <span
                  style={{
                    fontFamily: classic
                      ? 'Georgia,serif'
                      : 'ReplayGeist,sans-serif',
                  }}
                  className={
                    'text-2xl tracking-tight ' +
                    (classic ? '' : 'font-semibold')
                  }
                >
                  Aa
                </span>
                <svg
                  aria-hidden
                  width="28"
                  height="23"
                  viewBox="0 0 28 23"
                  fill="none"
                  className="hidden min-[365px]:block"
                >
                  <path
                    d="M1 19L6 12L11 14L15 9L20 11L26 3V22H1Z"
                    fill={colors.accent}
                    fillOpacity=".14"
                  />
                  <path
                    d="M1 19L6 12L11 14L15 9L20 11L26 3"
                    stroke={colors.accent}
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle cx="26" cy="3" r="2" fill={colors.accent} />
                </svg>
              </span>
              <span
                className={
                  selected ? 'text-primary-600 font-semibold' : 'text-ink-700'
                }
              >
                {preset.palette}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Setting({
  label,
  on,
  setOn,
  hint,
  labelClassName,
}: {
  label: string
  on: boolean
  setOn: (value: boolean) => void
  hint?: string
  labelClassName?: string
}) {
  return (
    <label className="flex min-h-[40px] cursor-pointer items-center justify-between gap-3 py-1.5">
      <span className={labelClassName}>{label}</span>
      {hint && (
        <span className="text-ink-500 ml-auto text-xs tabular-nums">
          {hint}
        </span>
      )}
      <ShortToggle ariaLabel={label} on={on} setOn={setOn} size="sm" />
    </label>
  )
}

function Studio({
  username,
  selfId,
  source,
  notes,
  contract,
  link,
  initialAnswer,
  status,
  importError,
  retry,
}: {
  source?: Source
  username?: string
  selfId?: string
  notes: ChartNote[] | null
  contract: Contract
  link: string
  initialAnswer?: string
  status: string
  importError: string
  retry: () => void
}) {
  const [requested, setAnswer] = useState<string>()
  const pendingAnswers = isMultiCpmm(contract) ? contract.answers : []
  const options = source ? source.options.map((o) => o.a) : pendingAnswers
  const board = source
    ? !!source.data.book
    : contract.outcomeType === 'MULTIPLE_CHOICE' && options.length > 1
  const [mode, setMode] = useState<ReplayMode>('history')
  const canMatch =
    source && hasMatch(source.market, notes ?? [], source.data.loaded)
  const active: ReplayMode =
    mode === 'match' && source && !canMatch ? 'history' : mode
  const single = active === 'turns' || active === 'conviction'
  const whole = active === 'match' || active === 'spotlight'
  const view = replayView(
    options,
    board || whole,
    whole ? '' : requested,
    initialAnswer,
    single
  )
  const answer = view.answer?.id ?? ''
  const [cut, setCut] = useState('37')
  const [theme, setTheme] = useState<Theme>(presets[0])
  const [fps, setFps] = useState(60)
  const [showFeed, setFeed] = useState(true)
  const [linger, setLinger] = useState(true)
  const [smooth, setSmooth] = useState(true)
  const [showEvents, setShowEvents] = useState(true)
  const [hidden, setHidden] = useState<Set<number>>(new Set())
  const [captions, setCaptions] = useState<Record<number, string>>({})
  const [crowd, setCrowd] = useState<Crowd>('all')
  const [tradeFocus, setTradeFocus] = useState(false)
  const [showLastTrade, setShowLastTrade] = useState(false)
  const showPeople = crowd !== 'none' || showFeed || active === 'spotlight'
  const [identities, setIdentities] = useState(true)
  const [enlargeSwitches, setEnlargeSwitches] = useState(true)
  const [sound, setSound] = useState<Sound>({
    track: 'score',
    effects: true,
    followPace: true,
  })
  const sample = useRef<{ pause: () => void }>()
  const [preview, setPreview] = useState<'music' | 'effects'>()
  const listening = preview === 'music'
  const [title, setTitle] = useState(contract.question)
  const [credit, setCredit] = useState(true)
  const [extra, setExtra] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [skipped, setSkipped] = useState(false)
  const [resume, setResume] = useState(0)
  const [loading, setLoading] = useState(true)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<number>()
  const [file, setFile] = useState<File>()
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)
  const [url, setUrl] = useState('')
  const [stats, setStats] = useState({ found: 0, total: 0, remaining: 0 })
  const job = useRef<AbortController>()
  const faces = useRef<AbortController>()
  const rendering = progress !== undefined
  const all = cut === 'all'
  const data = useMemo(
    () =>
      !source
        ? undefined
        : whole &&
          source.data.answer &&
          (source.market.answers?.length ?? 0) > 1
        ? tape(source.market, source.bets)
        : source.data.answer?.id === answer || !answer
        ? source.data
        : tape(
            source.market,
            source.bets,
            source.options.find((v) => v.a.id === answer)?.a
          ),
    [source, answer, whole]
  )
  const trader = useTrader(active === 'spotlight' ? data : undefined, selfId)
  const turns = useMemo(
    () => (active === 'turns' && data ? turningPoints(data.trades) : []),
    [active, data]
  )
  const matchStart =
    active === 'match' && source ? kickoff(source.market) : undefined
  const base = useMemo(
    () =>
      data &&
      makePlan(data, all ? 20 : Number(cut), all, {
        linger,
        crowd,
        story: active !== 'history',
        showFeed,
        turns,
        trader: trader.uid,
        matchStart,
      }),
    [
      data,
      cut,
      all,
      linger,
      crowd,
      active,
      showFeed,
      turns,
      trader.uid,
      matchStart,
    ]
  )
  const events = useMemo(
    () => (base && notes ? chartEvents(base, notes) : []),
    [base, notes]
  )
  const selectedEvents = useMemo(
    () => events.filter((e) => !hidden.has(e.id)),
    [events, hidden]
  )
  const plan = useMemo(
    () => (base && showEvents ? withChartEvents(base, selectedEvents) : base),
    [base, showEvents, selectedEvents]
  )
  const story = useMemo(() => plan && detectStory(plan), [plan])
  const market = source?.market ?? contract
  const trades = data?.trades ?? []
  const flagSetKey = flagKey([
    title,
    market.question,
    ...(source?.market.answers ?? pendingAnswers).flatMap((a) => [
      a.text,
      a.shortText ?? '',
    ]),
    ...selectedEvents.map((e) => captions[e.id] || e.caption),
  ])
  const { flags, flagsLoading } = useFlagImages(flagSetKey)
  const style = useMemo(
    () => ({
      flags,
      mode: active,
      turns,
      profit: trader.profit,
      showLastTrade,
      markers: selectedEvents,
      scores: events,
      tradeFocus:
        active === 'history' && tradeFocus && crowd === 'none' && showFeed,
      noBubbles: crowd === 'none',
      theme,
      smooth: smooth && hasPercent(market),
      captions,
      private: !identities,
      credit: identities && credit ? username : undefined,
      enlargeSwitches: crowd !== 'none' && identities && enlargeSwitches,
      showFeed,
      title: title.trim().replace(/\s+/g, ' '),
    }),
    [
      flags,
      active,
      turns,
      showLastTrade,
      trader.profit,
      selectedEvents,
      events,
      tradeFocus,
      crowd,
      identities,
      credit,
      username,
      enlargeSwitches,
      showFeed,
      title,
      theme,
      smooth,
      market,
      captions,
    ]
  )
  const {
    canvas,
    slider,
    counter,
    picture,
    redraw,
    pause,
    playing,
    play,
    seek,
  } = usePreview(plan, style, sound, setError)
  const previewAt = (time: number) => {
    stopSample()
    seek(time)
    canvas.current?.scrollIntoView({ block: 'nearest' })
  }
  const [switchAt, setSwitchAt] = useState<number>()
  const updateSwitch = useCallback(() => {
    const pic = picture.current
    setSwitchAt(pic?.holders?.previewTime(pic))
  }, [picture])
  const marks = plan ? [...plan.stars].slice(0, 4).sort((a, b) => a - b) : []
  const { question, createdTime, uniqueBettorCount } = contract
  const answerText = view.answer?.text
  useEffect(() => {
    if (plan) return
    let current = true
    const paint = () => {
      if (!current || !canvas.current) return
      new ReplayArt(canvas.current, style).draft(
        question,
        createdTime,
        uniqueBettorCount,
        answerText
      )
    }
    paint()
    void loadTypeface().then(paint, () => undefined)
    return () => {
      current = false
    }
  }, [
    plan,
    style,
    canvas,
    question,
    createdTime,
    uniqueBettorCount,
    answerText,
  ])
  const stopSample = () => {
    sample.current?.pause()
    sample.current = undefined
    setPreview(undefined)
  }
  useEffect(
    () => () => {
      sample.current?.pause()
      sample.current = undefined
    },
    []
  )
  useEffect(() => {
    if (sound.track === 'story') {
      sample.current?.pause()
      sample.current = undefined
      setPreview(undefined)
    }
  }, [plan, sound.track])
  const listen = () => {
    stopSample()
    if (listening) return
    if (sound.track === 'none') return
    pause()
    if (sound.track === 'story') {
      if (!plan) return
      const failed = () => {
        stopSample()
        setError(
          'Could not play this score. Try again or choose a different track.'
        )
      }
      try {
        sample.current = listenStory(plan, stopSample, failed)
        setPreview('music')
      } catch {
        failed()
      }
      return
    }
    const el = new Audio(trackUrl(sound.track))
    sample.current = el
    setPreview('music')
    el.onended = () => {
      if (sample.current === el) stopSample()
    }
    void el.play().catch(() => {
      if (sample.current === el) {
        stopSample()
        setError('Could not play this soundtrack. Please try again.')
      }
    })
  }
  const listenEffects = () => {
    stopSample()
    if (preview === 'effects') return
    pause()
    try {
      sample.current = auditionTrades(
        stopSample,
        plan,
        sound.followPace && sound.effects
      )
      setPreview('effects')
    } catch {
      setError('Could not preview the trade sounds in this browser.')
    }
  }
  const playVideo = () => {
    stopSample()
    play()
  }
  useEffect(() => {
    setFile(undefined)
    setSaved(false)
    setError('')
    setCopied(false)
  }, [plan, style, sound, fps, extra])
  useEffect(() => {
    if (!file) {
      setUrl('')
      return
    }
    const src = URL.createObjectURL(file)
    setUrl(src)
    const a = document.createElement('a')
    a.download = file.name
    a.href = src
    a.click()
    return () => URL.revokeObjectURL(src)
  }, [file])
  useEffect(() => {
    setSwitchAt(undefined)
    setSkipped(false)
    if (!base || !identities || !showPeople) {
      setLoading(false)
      setNote('')
      return
    }
    const control = new AbortController()
    const { signal } = control
    faces.current = control
    setLoading(true)
    setNote('Loading public profiles…')
    setStats({ found: 0, total: 0, remaining: 0 })
    portraits(base, signal, setNote, redraw, extra, enlargeSwitches)
      .then((result) => {
        if (!signal.aborted) setStats(result)
      })
      .catch(() => {
        if (!signal.aborted)
          setError('Some portraits are unavailable. You can still export.')
      })
      .finally(() => {
        if (!signal.aborted) {
          picture.current?.discs.clear()
          picture.current?.smallDiscs.clear()
          updateSwitch()
          redraw()
          setNote('')
          setLoading(false)
        }
      })
    return () => control.abort()
  }, [
    base,
    resume,
    showPeople,
    identities,
    extra,
    enlargeSwitches,
    redraw,
    picture,
    updateSwitch,
  ])
  useEffect(
    () => () => {
      job.current?.abort()
    },
    []
  )
  const skipImages = () => {
    faces.current?.abort()
    setSkipped(true)
    setLoading(false)
    setNote('')
    picture.current?.discs.clear()
    picture.current?.smallDiscs.clear()
    updateSwitch()
    redraw()
  }
  const download = async () => {
    if (job.current || loading || flagsLoading || trader.pending || !plan)
      return
    stopSample()
    pause()
    const task = new AbortController()
    job.current = task
    setProgress(0)
    setError('')
    setFile(undefined)
    setSaved(false)
    try {
      const key = (market.slug + (answer ? '-' + answer : ''))
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 96)
      const mp4 = await encode(
        plan,
        style,
        fps,
        sound,
        'Manifold-' + key + '-' + plan.length + 's.mp4',
        task.signal,
        (pct, shot) => {
          if (task.signal.aborted) return
          setProgress(Math.floor(pct * 100))
          if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches)
            picture.current?.c.drawImage(shot, 0, 0)
        }
      )
      if (!task.signal.aborted) {
        setSaved(true)
        if (mp4) setFile(mp4)
      }
    } catch (e) {
      if (
        !task.signal.aborted &&
        !(e instanceof DOMException && e.name === 'AbortError')
      )
        setError(problem(e))
    } finally {
      job.current = undefined
      setProgress(undefined)
      redraw()
    }
  }
  const copyCaption = () => {
    if (!plan) return
    const s = plan.swing
    const move = s
      ? priceLabel(plan.tape.market, trades[s.from].price) +
        ' to ' +
        priceLabel(plan.tape.market, trades[s.to].price) +
        ' in ' +
        s.duration +
        '.'
      : ''
    const dest = new URL(link)
    if (answer) dest.searchParams.set('answerId', answer)
    copyToClipboard(
      [
        style.title || market.question,
        plan.tape.answer?.text,
        move,
        num(trades.length) +
          (trades.length === 1 ? ' trade' : ' trades') +
          ' on Manifold.',
        dest.toString(),
      ]
        .filter(Boolean)
        .join('\n')
    )
    setCopied(true)
  }
  const share = async () => {
    if (!file) return
    try {
      await navigator.share({ files: [file] })
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError'))
        setError('Sharing unavailable. Save the video to share it manually.')
    }
  }
  const canShare = !!file && !!navigator.canShare?.({ files: [file] })
  return (
    <div className="grid min-w-0 items-start gap-4 md:grid-cols-2 md:gap-7">
      <div className="min-w-0 md:sticky md:top-0">
        <div className="bg-canvas-100 flex justify-center rounded-xl p-3 sm:p-4">
          <canvas
            width={1080}
            height={1350}
            ref={canvas}
            aria-label={
              (plan ? 'Market replay of ' : 'Theme preview of ') +
              (style.title || market.question)
            }
            role="img"
            onClick={rendering || !plan ? undefined : playVideo}
            className={
              'aspect-[4/5] w-full max-w-[min(100%,34dvh)] shadow-lg md:max-w-[min(100%,49dvh)]' +
              (plan ? ' cursor-pointer' : '')
            }
          />
        </div>
        {!plan ? (
          importError ? (
            <div className="mt-3 flex flex-col items-center gap-2 text-sm">
              <p role="alert" className="text-scarlet-600">
                {importError}
              </p>
              <Button onClick={retry} size="sm">
                Try again
              </Button>
            </div>
          ) : (
            <div
              className="text-ink-700 min-h-9 mt-3 flex items-center justify-center gap-2 text-sm tabular-nums"
              role="status"
            >
              <LoadingIndicator
                size="sm"
                spinnerClassName="motion-reduce:animate-none"
              />
              {status}
            </div>
          )
        ) : (
          <>
            <div className={row + ' mt-3 text-sm'}>
              <button
                className="bg-primary-600 hover:bg-primary-700 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white"
                onClick={playVideo}
                disabled={rendering}
                aria-label={playing ? 'Pause replay' : 'Play replay'}
              >
                {playing ? (
                  <PauseIcon className="h-5 w-5" />
                ) : (
                  <PlayIcon className="h-5 w-5" />
                )}
              </button>
              <button
                onClick={() => seek(0)}
                disabled={rendering}
                aria-label="Back to start"
                className="text-ink-600 hover:text-primary-600 p-1"
              >
                <RefreshIcon className="h-4 w-4" />
              </button>
              <input
                className="accent-primary-600 min-w-0 flex-1 cursor-pointer"
                ref={slider}
                aria-label="Replay position"
                type="range"
                min="0"
                max={plan.length}
                step=".01"
                onChange={(e) => seek(Number(e.target.value))}
                disabled={rendering}
              />
              <span
                className="text-ink-700 whitespace-nowrap text-xs tabular-nums"
                ref={counter}
              />
            </div>
          </>
        )}
      </div>
      <div className="min-w-0 text-sm">
        <fieldset disabled={rendering} className="min-w-0 space-y-3">
          <div>
            <label className="hover:bg-canvas-100 focus-within:ring-primary-400 group relative -mx-1 grid cursor-text rounded-lg px-1 py-1 pr-7 text-lg font-semibold leading-snug tracking-tight focus-within:ring-2">
              <span
                aria-hidden
                className="invisible col-start-1 row-start-1 whitespace-pre-wrap break-words"
              >
                {(title || market.question) + ' '}
              </span>
              {hasFlag(title || market.question) && (
                <span
                  aria-hidden
                  className="text-ink-1000 pointer-events-none col-start-1 row-start-1 break-words group-focus-within:invisible"
                >
                  <FlagLabel value={title || market.question} flags={flags} />
                </span>
              )}
              <textarea
                aria-label="Replay title"
                className={
                  'text-ink-1000 placeholder:text-ink-500 col-start-1 row-start-1 h-full min-w-0 resize-none overflow-hidden border-0 bg-transparent p-0 text-lg font-semibold leading-snug tracking-tight focus:ring-0' +
                  (hasFlag(title || market.question)
                    ? ' opacity-0 focus:opacity-100'
                    : '')
                }
                rows={1}
                maxLength={160}
                value={title}
                placeholder={market.question}
                onChange={(e) =>
                  setTitle(e.target.value.replace(/[\n\r]+/g, ' '))
                }
                onBlur={() => {
                  if (!title.trim()) setTitle(market.question)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    e.currentTarget.blur()
                  }
                }}
              />
              <PencilIcon
                aria-hidden
                className="text-ink-400 group-hover:text-primary-600 pointer-events-none absolute right-1.5 top-2 h-4 w-4"
              />
            </label>
            <div className="text-ink-500 mt-0.5 text-xs">
              {plan ? (
                <>
                  {day(trades[0].time)}
                  {day(trades[0].time) !== day(trades.at(-1)!.time)
                    ? ' – ' + day(trades.at(-1)!.time)
                    : ''}{' '}
                  · {num(trades.length)}{' '}
                  {trades.length === 1 ? 'trade' : 'trades'}
                </>
              ) : (
                'Customize your replay while the trades load.'
              )}
            </div>
          </div>
          <div className="space-y-2">
            <label className={row + ' font-medium'}>
              Replay mode
              <select
                aria-label="Replay mode"
                value={active}
                className={field + ' !mt-0 max-w-[65%]'}
                onChange={(e) => {
                  setMode(e.target.value as ReplayMode)
                  setExtra(false)
                }}
              >
                {(Object.keys(modes) as ReplayMode[])
                  .filter((key) =>
                    key === 'match'
                      ? canMatch
                      : key === 'turns' || key === 'conviction'
                      ? hasPercent(market)
                      : true
                  )
                  .map((key) => (
                    <option value={key} key={key}>
                      {modes[key]}
                    </option>
                  ))}
              </select>
            </label>
            {active === 'spotlight' && (
              <TraderChooser
                trader={trader}
                username={username}
                viewSwitch={
                  crowd !== 'none' && switchAt != null && plan
                    ? () => previewAt(filmTime(plan, switchAt))
                    : undefined
                }
              />
            )}
            {active === 'turns' && (
              <p className="text-ink-600 text-xs">
                {data && !turns.length
                  ? 'No distinct price swings in this history. Showing the full chart.'
                  : 'Zoom in on the largest moves within 48 hours.'}
              </p>
            )}
            {active === 'conviction' && (
              <p className="text-ink-600 text-xs">
                Compare the YES price with the share of holders on YES. Each
                trader counts once.
              </p>
            )}
            {active === 'match' && (
              <p className="text-ink-600 text-xs">
                Scores follow recorded goals and VAR. Elapsed time includes
                breaks and starts at scheduled kickoff.
              </p>
            )}
            {!whole && options.length > 0 && (
              <label className={row + ' font-medium'}>
                {board ? 'Replay view' : 'Follow an answer'}
                <select
                  aria-label={board ? 'Replay view' : 'Follow an answer'}
                  value={answer}
                  onChange={(e) => {
                    setAnswer(e.target.value)
                    setExtra(false)
                  }}
                  className={field + ' !mt-0 max-w-[65%]'}
                >
                  {board && !single && (
                    <option value="">All answers · Leaderboard</option>
                  )}
                  {options.map((a) => (
                    <option key={a.id} value={a.id}>
                      {plainLabel(a.text)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {source && view.unavailable && (
              <p role="status" className="text-ink-600 text-xs">
                No public trades for that answer. Showing{' '}
                {view.answer?.text ?? 'all answers'} instead.
              </p>
            )}
            {!whole && !single && board && pendingAnswers.length > capacity && (
              <p className="text-ink-600 text-xs">
                All {pendingAnswers.length} answers are ranked. The top three
                stay on screen while the other ranks rotate.
              </p>
            )}
            <div>
              <ReplayChoices<Crowd>
                label="Trader bubbles"
                value={crowd}
                change={setCrowd}
                options={[
                  ['none', 'None'],
                  ['representative', 'Representative'],
                  ['all', 'All'],
                ]}
              />
              <p className="text-ink-600 mt-1 text-xs">
                {crowd === 'none'
                  ? active === 'history' && board && !answer && !showFeed
                    ? 'Full-height rankings with price history.'
                    : 'More room for the chart.'
                  : active === 'spotlight'
                  ? 'The highlighted portrait follows the selected trader.'
                  : crowd === 'all'
                  ? active === 'match'
                    ? 'Bubbles follow each trader’s leading team or draw.'
                    : board && !answer
                    ? 'Bubbles follow holders between visible answers.'
                    : 'One bubble per holder. Every side change is animated.'
                  : board && !answer
                  ? 'A sample of profiles for each answer.'
                  : 'Up to ' +
                    portraitLimit(showFeed) +
                    ' profiles. Everyone counts toward the totals.'}
              </p>
            </div>
            {active === 'history' && crowd === 'none' && showFeed && (
              <ReplayChoices<'odds' | 'trades'>
                label="Focus"
                value={tradeFocus ? 'trades' : 'odds'}
                change={(v) => setTradeFocus(v === 'trades')}
                options={[
                  ['odds', board && !answer ? 'Rankings' : 'Chart'],
                  ['trades', 'Bet log'],
                ]}
              />
            )}
          </div>
          <ThemePicker theme={theme} onChange={setTheme} />
          <div>
            <div className={row + ' mb-1.5'}>
              <span className="font-medium">Length</span>
              {plan && (
                <span className="text-ink-500 text-xs tabular-nums">
                  {clock(plan.length)} total
                </span>
              )}
            </div>
            <div
              role="group"
              aria-label="Length"
              className="bg-canvas-100 grid grid-cols-[1fr_1fr_1fr_1.55fr] gap-1 rounded-xl p-1"
            >
              {['20', '37', '60', 'all'].map((v) => (
                <button
                  type="button"
                  key={v}
                  aria-pressed={cut === v}
                  onClick={() => {
                    if (cut !== v) {
                      setExtra(false)
                      setCut(v)
                    }
                  }}
                  className={
                    'h-9 whitespace-nowrap rounded-lg px-1 text-sm font-medium tabular-nums transition-colors motion-reduce:transition-none ' +
                    (cut === v
                      ? 'bg-canvas-0 text-primary-600 shadow-sm'
                      : 'text-ink-600 hover:text-ink-1000 hover:bg-canvas-50')
                  }
                >
                  {v === 'all' ? 'Every trade' : v + 's'}
                </button>
              ))}
            </div>
            {plan && plan.length > 150 && (
              <p className="text-ink-600 mt-1 text-xs">
                This replay saves directly to disk.
              </p>
            )}
          </div>
          <div className="border-ink-200 divide-ink-100 divide-y border-y py-0.5">
            {hasPercent(market) && (
              <Setting label="% smoothing" on={smooth} setOn={setSmooth} />
            )}
            <Setting
              label="Linger on large trades"
              on={linger}
              setOn={setLinger}
            />
            <Setting label="Animated bet log" on={showFeed} setOn={setFeed} />
            {data?.status === 'Resolved' && !data.book && plan && (
              <div className="relative">
                <Setting
                  label="Show last traded price"
                  labelClassName="pr-20"
                  on={showLastTrade}
                  setOn={setShowLastTrade}
                />
                <button
                  type="button"
                  className="text-primary-600 absolute inset-y-0 right-12 text-xs font-medium"
                  onClick={() => previewAt(plan.length - 1.5)}
                >
                  View result
                </button>
              </div>
            )}
            {!!events.length && (
              <Setting
                label="Pause for chart events"
                on={showEvents}
                setOn={setShowEvents}
                hint={
                  showEvents && selectedEvents.length
                    ? '+' + selectedEvents.length + 's'
                    : undefined
                }
              />
            )}
          </div>
          {notes === null && (
            <p role="status" className="text-ink-600 text-xs">
              Chart events couldn't load. Reopen the editor to retry, or export
              without them.
            </p>
          )}

          <details
            className="group/advanced"
            onToggle={(e) => {
              setAdvanced(e.currentTarget.open)
              if (!e.currentTarget.open) stopSample()
            }}
          >
            <summary className="bg-canvas-0 text-ink-700 hover:text-primary-600 sticky top-0 z-10 flex cursor-pointer list-none items-center gap-2 py-1.5 font-medium [&::-webkit-details-marker]:hidden">
              <AdjustmentsIcon className="h-4 w-4" /> Advanced
              <ChevronDownIcon className="ml-auto h-4 w-4 transition-transform group-open/advanced:rotate-180 motion-reduce:transition-none" />
            </summary>
            <div className="mt-3 space-y-3">
              <label className="flex items-center justify-between gap-3 font-medium">
                Frame rate
                <select
                  value={fps}
                  className={field + ' !mt-0 max-w-[9rem]'}
                  onChange={(e) => setFps(Number(e.target.value))}
                >
                  <option value="60">60 fps</option>
                  <option value="30">30 fps</option>
                </select>
              </label>

              {!!events.length && plan && (
                <details className="text-sm">
                  <summary className="cursor-pointer font-medium">
                    Edit chart events · {selectedEvents.length} of{' '}
                    {events.length}
                  </summary>
                  <p className="text-ink-600 mt-2 text-xs">
                    {showEvents
                      ? 'Each event adds one second.'
                      : 'Only markers will show.'}{' '}
                    Keep captions short. Edits apply only to this replay.
                  </p>
                  <div className="mt-2 space-y-3 p-1 text-xs">
                    {events.map((event, i) => {
                      const j = selectedEvents.indexOf(event)
                      return (
                        <div key={event.id}>
                          <div className={row}>
                            <label className="flex items-center gap-2">
                              <input
                                className={toggle}
                                type="checkbox"
                                checked={j >= 0}
                                aria-label={'Include event ' + (i + 1)}
                                onChange={(e) => {
                                  const next = new Set(hidden)
                                  if (e.target.checked) next.delete(event.id)
                                  else next.add(event.id)
                                  setHidden(next)
                                }}
                              />
                              {day(event.time)} ·{' '}
                              {formatTime.format(event.time)} {zone(event.time)}
                            </label>
                            <button
                              type="button"
                              aria-label={'View event ' + (i + 1)}
                              disabled={j < 0}
                              className="text-primary-600 font-medium disabled:opacity-40"
                              onClick={() => {
                                stopSample()
                                if (j >= 0) {
                                  seek(
                                    plan.chart
                                      ? plan.chart.starts[j] + 0.5
                                      : event.cursor
                                  )
                                  canvas.current?.scrollIntoView({
                                    block: 'nearest',
                                  })
                                }
                              }}
                            >
                              View
                            </button>
                          </div>
                          {(event.answer || event.price != null) && (
                            <p className="text-ink-600 mt-1 truncate">
                              {[
                                event.answer && plainLabel(event.answer),
                                event.price != null
                                  ? eventOdds(market, event.price)
                                  : undefined,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          )}
                          <input
                            type="text"
                            aria-label={'Event ' + (i + 1) + ' caption'}
                            maxLength={105}
                            className={field}
                            value={captions[event.id] ?? event.caption}
                            placeholder={event.caption}
                            disabled={j < 0}
                            onChange={(e) =>
                              setCaptions({
                                ...captions,
                                [event.id]: e.target.value,
                              })
                            }
                          />
                        </div>
                      )
                    })}
                  </div>
                </details>
              )}
              <div className="border-ink-200 space-y-3 border-t pt-3">
                {showPeople && (
                  <label className={row}>
                    Public names and avatars
                    <input
                      type="checkbox"
                      className={toggle}
                      checked={identities}
                      onChange={(e) => setIdentities(e.target.checked)}
                    />
                  </label>
                )}
                {showPeople &&
                  identities &&
                  (loading || skipped || (!extra && stats.remaining > 0)) && (
                    <div className={row + ' text-xs'}>
                      {loading ? (
                        <>
                          <span className="text-ink-600">{note}</span>
                          <button
                            type="button"
                            className="text-primary-600 shrink-0 font-medium"
                            onClick={skipImages}
                          >
                            Use loaded
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="text-primary-600 bg-canvas-50 border-ink-200 hover:bg-canvas-100 flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 font-medium"
                          onClick={() => {
                            if (skipped) setResume((v) => v + 1)
                            else setExtra(true)
                          }}
                        >
                          <span>Load more portraits</span>
                          <span className="text-ink-600 font-normal">
                            {skipped
                              ? 'Resume'
                              : 'Up to ' + num(stats.remaining)}
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                {crowd !== 'none' && (
                  <div className={row}>
                    <label
                      className={
                        'flex flex-1 items-center gap-2' +
                        (identities ? '' : ' text-ink-500')
                      }
                    >
                      Enlarge avatars on switches
                      <input
                        type="checkbox"
                        className={toggle}
                        checked={style.enlargeSwitches}
                        disabled={!identities}
                        onChange={(e) => setEnlargeSwitches(e.target.checked)}
                      />
                    </label>
                    {active !== 'spotlight' &&
                      identities &&
                      switchAt !== undefined && (
                        <button
                          type="button"
                          className="text-primary-600 hover:bg-canvas-100 h-7 shrink-0 rounded-md px-2 text-xs font-medium"
                          onClick={() => {
                            if (plan) previewAt(filmTime(plan, switchAt))
                          }}
                        >
                          View switch
                        </button>
                      )}
                  </div>
                )}

                {username && identities && (
                  <label className={row}>
                    Credit @{username} at the end
                    <input
                      className={toggle}
                      type="checkbox"
                      checked={credit}
                      onChange={(e) => setCredit(e.target.checked)}
                    />
                  </label>
                )}
              </div>
              <div className="border-ink-200 space-y-3 border-t pt-3">
                <div className="flex items-end gap-2">
                  <label className="min-w-0 flex-1 font-medium">
                    Soundtrack
                    <select
                      className={field}
                      value={sound.track}
                      onChange={(e) => {
                        pause()
                        stopSample()
                        setSound({ ...sound, track: e.target.value as Track })
                      }}
                    >
                      {Object.entries(music).map(([id, name]) => (
                        <option key={id} value={id}>
                          {id === 'story' && story
                            ? 'Story score · ' + story.kind
                            : name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="border-ink-300 text-primary-600 hover:bg-canvas-100 flex h-[38px] w-24 items-center justify-center gap-1 rounded-lg border font-medium disabled:opacity-40"
                    onClick={listen}
                    disabled={
                      sound.track === 'none' ||
                      (sound.track === 'story' && !plan)
                    }
                    aria-label={
                      listening
                        ? 'Stop soundtrack preview'
                        : 'Listen to soundtrack'
                    }
                  >
                    {listening ? (
                      <PauseIcon className="h-4 w-4" />
                    ) : (
                      <PlayIcon className="h-4 w-4" />
                    )}
                    {listening ? 'Stop' : 'Listen'}
                  </button>
                </div>
                {sound.track === 'story' && (
                  <p className="text-ink-600 text-xs">
                    {!story
                      ? 'Your score will be ready to preview once the trades load.'
                      : story.kind === 'Comeback'
                      ? story.subject +
                        ' fell from ' +
                        Math.round(story.high * 100) +
                        '% to ' +
                        Math.round(story.low * 100) +
                        '%. The music lifts when it crosses 50% again at ' +
                        clock(story.at) +
                        '.'
                      : story.kind === 'Market pulse'
                      ? 'The rhythm follows trading activity and builds toward the biggest order.'
                      : 'The score follows the biggest odds swing, with a change at ' +
                        clock(story.at) +
                        '.'}
                  </p>
                )}
                <div className={row}>
                  <label className="flex flex-1 items-center gap-2">
                    Trade sounds
                    <input
                      type="checkbox"
                      className={toggle}
                      checked={sound.effects}
                      onChange={(e) => {
                        pause()
                        if (preview === 'effects') stopSample()
                        setSound({ ...sound, effects: e.target.checked })
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={listenEffects}
                    className="text-primary-600 hover:bg-canvas-100 flex h-7 w-24 items-center justify-center gap-1 rounded-md text-xs font-medium"
                    aria-label={
                      preview === 'effects'
                        ? 'Stop trade sound preview'
                        : 'Preview trade sounds'
                    }
                  >
                    {preview === 'effects' ? (
                      <PauseIcon className="h-4 w-4" />
                    ) : (
                      <PlayIcon className="h-4 w-4" />
                    )}
                    {preview === 'effects' ? 'Stop' : 'Preview'}
                  </button>
                </div>
                <label className={row + (sound.effects ? '' : ' text-ink-500')}>
                  Match sounds to trade pace
                  <input
                    type="checkbox"
                    className={toggle}
                    disabled={!sound.effects}
                    checked={sound.effects && sound.followPace}
                    onChange={(e) => {
                      pause()
                      if (preview === 'effects') stopSample()
                      setSound({ ...sound, followPace: e.target.checked })
                    }}
                  />
                </label>
              </div>
              {plan && (marks.length > 0 || plan.swing) && (
                <details className="border-ink-200 border-t pt-3">
                  <summary className="cursor-pointer font-medium">
                    Jump to a moment
                  </summary>
                  <div className="text-ink-600 mb-1 flex items-center justify-between text-xs font-medium">
                    <span>Largest trades</span>
                    <span>Pacific time</span>
                  </div>
                  {marks.map((i) => {
                    const trade = trades[i]
                    const side = trade.side > 0
                    const option = plan.tape.book?.answers.find(
                      (a) => a.id === trade.answerId
                    )
                    const label =
                      market.outcomeType === 'STONK'
                        ? side
                          ? 'Long'
                          : 'Short'
                        : market.outcomeType === 'PSEUDO_NUMERIC'
                        ? side
                          ? 'High'
                          : 'Low'
                        : side
                        ? 'YES'
                        : 'NO'
                    return (
                      <button
                        key={i}
                        onClick={() => seek(highlightTime(plan, i))}
                        className="hover:bg-canvas-100 flex w-full items-center justify-between gap-2 rounded-md py-1.5 text-xs tabular-nums md:text-sm"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <PlayIcon className="text-ink-400 h-4 w-4" />
                          <span className="font-medium">
                            {amount(trade.amount)}
                          </span>
                          <span
                            className={
                              tradeRaisesYes(trade)
                                ? 'text-teal-600'
                                : 'text-scarlet-600'
                            }
                          >
                            {trade.amount < 0 ? 'Sold ' : ''}
                            {label}
                          </span>
                          {option && (
                            <span className="truncate" title={option.text}>
                              <FlagLabel
                                value={answerLabel(option)}
                                flags={flags}
                              />
                            </span>
                          )}
                        </span>
                        <time
                          className="text-ink-700 shrink-0"
                          dateTime={new Date(trade.time).toISOString()}
                        >
                          {day(trade.time)} · {formatTime.format(trade.time)}{' '}
                          {zone(trade.time)}
                        </time>
                      </button>
                    )
                  })}
                  {plan.swing && (
                    <button
                      aria-label="Price swing"
                      className="text-primary-600 hover:bg-primary-50 flex w-full items-center justify-between gap-1 rounded-md py-1.5 font-medium tabular-nums"
                      onClick={() => seek(plan.moments[plan.swing!.from] + 0.1)}
                    >
                      <span className="flex items-center gap-2">
                        <PlayIcon className="h-4 w-4" />
                        Price swing
                      </span>
                      <span>
                        {priceLabel(
                          plan.tape.market,
                          trades[plan.swing.from].price
                        )}{' '}
                        →{' '}
                        {priceLabel(
                          plan.tape.market,
                          trades[plan.swing.to].price
                        )}{' '}
                        in {plan.swing.duration}
                      </span>
                    </button>
                  )}
                </details>
              )}

              <details className="border-ink-200 space-y-2 border-t pt-3">
                <summary className="text-ink-700 cursor-pointer font-medium">
                  Replay details
                </summary>
                <p className="text-ink-600 text-xs">
                  {!plan
                    ? all
                      ? 'Runtime depends on the number of trades.'
                      : 'Highlights follow the full market history.'
                    : all
                    ? 'Every trade gets screen time. ' +
                      clock(plan.length) +
                      ' runtime.' +
                      (plan.length > 150 ? ' Saves directly to disk.' : '')
                    : showFeed
                    ? 'Showing ' +
                      num(plan.feed.length) +
                      ' of ' +
                      num(trades.length) +
                      ' bet log entries.'
                    : 'All trades count toward the replay.'}
                  {base &&
                    !all &&
                    base.length > Number(cut) &&
                    ' Extended to ' +
                      clock(base.length) +
                      ' to fit all switches and visible answers.'}
                </p>
                <p className="text-ink-600 mt-2 text-xs">
                  All times are Pacific.{' '}
                  {board && !answer
                    ? 'Each holder follows their largest positive YES position by shares.'
                    : 'Side counts include every account with a net position from public trades.'}{' '}
                  Positions are estimates. Trades at the same instant can share
                  a quote.
                </p>
                {identities && showPeople && (
                  <p className="text-ink-600 mt-2 text-xs">
                    {stats.total
                      ? num(stats.found) +
                        ' current avatars loaded for ' +
                        num(stats.total) +
                        ' accounts. '
                      : ''}
                    Missing images use initials, numbers or colored dots.
                  </p>
                )}
              </details>
            </div>
          </details>
        </fieldset>
        {error && (
          <div className="text-scarlet-600 mt-3" role="alert">
            {error}
          </div>
        )}
        {trader.pending && (
          <p role="status" className="text-ink-600 mt-3 text-xs">
            Checking market profit…
          </p>
        )}
        {plan && flagsLoading && !loading && (
          <p className="text-ink-600 mt-3 text-xs" role="status">
            Loading flags…
          </p>
        )}
        {plan && loading && !advanced && (
          <div role="status" className={row + ' text-ink-600 mt-3 text-xs'}>
            <span>{note}</span>
            <button className="text-primary-600 shrink-0" onClick={skipImages}>
              Use loaded
            </button>
          </div>
        )}
        <div className="mt-4">
          {rendering ? (
            <div className="flex flex-col gap-2" role="status">
              <div className={row}>
                <span>Creating MP4 · {progress}%</span>
                <button
                  className="text-primary-600"
                  onClick={() => job.current?.abort()}
                >
                  Cancel
                </button>
              </div>
              <progress
                className="accent-primary-600 h-2 w-full"
                value={progress}
                max={100}
              />
            </div>
          ) : (
            <Button
              className="w-full gap-2"
              disabled={!plan || loading || flagsLoading || trader.pending}
              color="indigo"
              onClick={download}
            >
              <DownloadIcon className="h-5 w-5" />
              Export MP4
            </Button>
          )}
          {saved && (
            <div className="text-primary-600 mt-3 flex flex-wrap items-center justify-center gap-4 font-medium">
              {file && url ? (
                <a download={file.name} href={url}>
                  Save again
                </a>
              ) : (
                <span role="status">Saved to disk</span>
              )}
              <button className="flex items-center gap-1" onClick={copyCaption}>
                <LinkIcon className="h-4 w-4" />
                {copied ? 'Copied' : 'Copy caption'}
              </button>
              {canShare && (
                <button onClick={share} className="flex items-center gap-1">
                  <ShareIcon className="h-4 w-4" />
                  Share video
                </button>
              )}
            </div>
          )}
          <p className="text-ink-500 mt-2 text-center text-xs">
            1080 × 1350 ·{' '}
            {plan
              ? clock(plan.length)
              : all
              ? 'Every trade'
              : clock(Number(cut))}{' '}
            · {rendering ? 'Keep this window open' : 'Rendered in your browser'}
          </p>
        </div>
      </div>
    </div>
  )
}
