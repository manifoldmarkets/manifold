import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import {
  DownloadIcon,
  PencilIcon,
  ChevronDownIcon,
  AdjustmentsIcon,
  FilmIcon,
  LinkIcon,
  RefreshIcon,
  ShareIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from '@heroicons/react/outline'
import { TbPencilPlus } from 'react-icons/tb'
import { PauseIcon, PlayIcon } from '@heroicons/react/solid'
import { isMultiCpmm, type Contract } from 'common/contract'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Button } from 'web/components/buttons/button'
import { TraderChooser, useTrader } from './trader-chooser'
import { TemplatePicker } from './template-picker'
import { LabelHeight, ReplayMarkers, useReplayMarkers } from './replay-markers'
import {
  defaultSettings,
  replayTemplates,
  type ReplaySettings,
  type ReplayTemplate,
} from './templates'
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
import { loadReplayNotes } from './market-notes'
import {
  chartFrame,
  markerPreview,
  markerTimeAt,
  filmTime,
  type ChartNote,
} from './chart-events'
import { copyToClipboard } from 'web/lib/util/copy'
import { defaultTheme, palette, presets, type Theme } from './themes'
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
  checkExport,
  encode,
  listenStory,
  Player,
  music,
  savesToDisk,
  touchDevice,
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
  captionUrl,
} from './market'
import { auditionTrades } from './sound'
import { replaySignal } from './requests'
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
const hasWebAudio = typeof AudioContext !== 'undefined'
function runtime(plan: Plan, cut: string) {
  const total = clock(plan.length) + ' total'
  if (plan.chart && plan.length > plan.chart.base.length)
    return (
      total + ' · ' + (plan.length - plan.chart.base.length) + 's for markers'
    )
  if (!plan.all && plan.length > Number(cut))
    return total + ' · includes extra transitions'
  return total
}
const problem = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong. Please try again.'
const field =
  'bg-canvas-0 border-ink-300 text-ink-900 mt-1 block w-full min-w-0 rounded-lg border px-2 py-2 text-sm font-normal'
const row = 'flex items-center justify-between gap-2'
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
  const scroller = useRef<HTMLDivElement>(null)
  const controls = useRef<HTMLFieldSetElement>(null)
  const [showPreviewLink, setShowPreviewLink] = useState(false)
  const [source, setSource] = useState<Source>()
  const [notes, setNotes] = useState<ChartNote[] | null>([])
  const [status, setStatus] = useState('Reading trades…')
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const { id } = contract
  const user = useUser()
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
      loadReplayNotes(db, id, signal).catch(() => null),
    ])
      .then(([s, , annotations]) => {
        if (!signal.aborted) {
          setNotes(annotations)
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
    <section className="flex h-[calc(100dvh-5rem)] flex-col md:max-h-[53rem]">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-3 pt-4 sm:px-6 sm:pt-5">
        <FilmIcon className="text-primary-600 h-6 w-6" aria-hidden />
        <h2 className="text-ink-1000 text-xl font-semibold">Create replay</h2>
        <button
          type="button"
          className="text-primary-600 -my-2 ml-auto mr-8 min-h-[44px] px-1 text-sm font-medium md:hidden"
          onClick={() => {
            if (showPreviewLink) scroller.current?.scrollTo({ top: 0 })
            else controls.current?.scrollIntoView({ block: 'start' })
          }}
        >
          {showPreviewLink ? 'Preview' : 'Templates'}
        </button>
      </div>
      <div
        ref={scroller}
        onScroll={(e) =>
          setShowPreviewLink(
            e.currentTarget.scrollTop > e.currentTarget.clientHeight * 0.25
          )
        }
        className="sidebar-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 pt-1 sm:px-6 sm:pb-6 md:[scrollbar-gutter:auto]"
      >
        <Studio
          controls={controls}
          contract={contract}
          source={source}
          notes={notes}
          username={user?.username}
          selfId={user?.id}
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
  hint,
  options,
  value,
  change,
}: {
  label: string
  hint?: string
  options: readonly (readonly [T, string])[]
  value: T
  change: (next: T) => void
}) {
  const columns =
    options.length === 4
      ? 'grid-cols-[1fr_1fr_1fr_1.55fr]'
      : options.length === 3
      ? 'grid-cols-[1fr_minmax(max-content,1.65fr)_1fr]'
      : 'grid-cols-2'
  return (
    <div>
      <div className={row + ' mb-1.5'}>
        <span className="shrink-0 font-medium">{label}</span>
        {hint && (
          <span className="text-ink-600 text-right text-xs tabular-nums">
            {hint}
          </span>
        )}
      </div>
      <div
        role="group"
        aria-label={label}
        className={'bg-canvas-100 grid gap-1 rounded-xl p-1 ' + columns}
      >
        {options.map(([mode, text]) => (
          <button
            key={mode}
            type="button"
            aria-pressed={mode === value}
            onClick={() => change(mode)}
            className={
              'min-h-[36px] whitespace-nowrap rounded-lg px-1 text-xs font-medium tabular-nums transition-colors motion-reduce:transition-none min-[365px]:text-sm ' +
              (mode === value
                ? 'bg-canvas-0 text-primary-600 shadow-sm'
                : 'text-ink-600 hover:text-ink-1000 hover:bg-canvas-50')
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
    const signal = replaySignal(controller.signal, 6500)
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
  const [player] = useState(() => new Player())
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
    player.stop()
    setPlaying(false)
  }, [player])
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
        const next = plan.chart?.events.find((e) => e.id === id)
        at.current = next
          ? markerPreview(plan, next)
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
      player.close()
      picture.current = undefined
    },
    [player]
  )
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
    if (hasWebAudio && (sound.track !== 'none' || sound.effects)) {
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
    player,
    at,
    canvas,
    slider,
    counter,
    picture,
    redraw,
    pause,
    playing,
    play,
    seek,
    resetPreview: () => {
      pause()
      previous.current = undefined
      initial.current = true
    },
  }
}

function PreviewVolume({
  player,
  disabled,
}: {
  player: Player
  disabled: boolean
}) {
  const [level, setLevel] = useState(100)
  const previous = useRef(100)
  // Dragging and key repeat are single gestures. Direct changes (e.g. from
  // assistive technology) can arrive without any pointer or keyboard events.
  const gestureStart = useRef<number>()
  const beginGesture = () => {
    gestureStart.current = level
  }
  const endGesture = () => {
    gestureStart.current = undefined
  }
  const change = (percent: number) => {
    if (percent === 0 && level > 0) {
      previous.current = (gestureStart.current ?? level) || previous.current
    }
    setLevel(percent)
    player.setVolume(percent / 100)
  }
  const action = level ? 'Mute preview' : 'Unmute preview'
  const Icon = level ? VolumeUpIcon : VolumeOffIcon
  return (
    <Popover className="shrink-0">
      <PopoverButton
        className="text-ink-600 hover:text-primary-600 hover:bg-primary-50 data-[open]:bg-primary-50 data-[open]:text-primary-600 flex h-9 w-9 items-center justify-center rounded-full"
        aria-label="Preview volume"
        onClick={endGesture}
        disabled={disabled}
        title={level ? `Preview volume: ${level}%` : 'Preview muted'}
      >
        <Icon className="h-5 w-5" aria-hidden />
      </PopoverButton>
      <PopoverPanel
        focus
        anchor={{ to: 'top end', gap: 6 }}
        className="bg-canvas-0 border-ink-200 text-ink-700 z-[60] w-52 rounded-xl border px-3 pb-1.5 pt-3 shadow-lg"
      >
        <div className="flex justify-between text-xs font-medium">
          Preview volume
          <span className="tabular-nums">{level}%</span>
        </div>
        <div className="-mr-2 flex items-center gap-1">
          <input
            type="range"
            aria-label="Preview volume"
            disabled={disabled}
            min={0}
            max={100}
            value={level}
            aria-valuetext={level + '%'}
            onPointerDown={beginGesture}
            onPointerUp={endGesture}
            onPointerCancel={endGesture}
            onKeyDown={(e) => {
              if (!e.repeat) beginGesture()
            }}
            onKeyUp={endGesture}
            onBlur={endGesture}
            onChange={(e) => change(e.currentTarget.valueAsNumber)}
            className="accent-primary-600 h-9 w-0 min-w-0 flex-1 cursor-pointer"
          />
          <button
            type="button"
            className="hover:text-primary-600 hover:bg-primary-50 flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
            onClick={() => {
              endGesture()
              change(level ? 0 : previous.current)
            }}
            aria-label={action}
            disabled={disabled}
            title={action}
          >
            <Icon className="h-5 w-5" aria-hidden />
          </button>
        </div>
      </PopoverPanel>
    </Popover>
  )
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
  disabled,
  action,
}: {
  label: string
  on: boolean
  setOn: (value: boolean) => void
  hint?: string
  disabled?: boolean
  action?: { text: string; onClick: () => void; ariaLabel?: string }
}) {
  return (
    <div className="relative">
      <label
        className={
          'flex min-h-[44px] items-center justify-between gap-3 py-1.5 md:min-h-[40px] ' +
          (disabled ? 'text-ink-500 cursor-not-allowed' : 'cursor-pointer')
        }
      >
        <span
          className={
            action ? 'min-w-0 break-words pr-20' : 'min-w-0 break-words'
          }
        >
          {label}
        </span>
        {hint && (
          <span className="text-ink-500 ml-auto text-xs tabular-nums">
            {hint}
          </span>
        )}
        <ShortToggle
          ariaLabel={label}
          disabled={disabled}
          on={on}
          setOn={setOn}
          size="sm"
        />
      </label>
      {action && (
        <button
          type="button"
          className="text-primary-600 absolute inset-y-0 right-12 text-xs font-medium hover:underline"
          aria-label={action.ariaLabel}
          onClick={action.onClick}
        >
          {action.text}
        </button>
      )}
    </div>
  )
}

function Studio({
  controls,
  username,
  selfId,
  source,
  notes,
  contract,
  initialAnswer,
  status,
  importError,
  retry,
}: {
  controls: React.Ref<HTMLFieldSetElement>
  source?: Source
  username?: string
  selfId?: string
  notes: ChartNote[] | null
  contract: Contract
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
  const [theme, setTheme] = useState(defaultTheme)
  const [settings, setSettings] = useState<ReplaySettings>(defaultSettings)
  const { mode, cut, showFeed, linger, crowd, tradeFocus, profitFocus } =
    settings
  const adjust = (patch: Partial<ReplaySettings>) =>
    setSettings((current) => ({ ...current, ...patch }))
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
  const [fps, setFps] = useState<number>(() => (touchDevice() ? 30 : 60))
  const [smooth, setSmooth] = useState(true)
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
  const job = useRef<{ cancel?: () => void }>()
  const [saving, setSaving] = useState(false)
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
  const markers = useReplayMarkers(base, notes)
  const { plan, scores, selected: selectedEvents, captions, labels } = markers
  const { labelHeights, position } = markers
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
    ...selectedEvents.flatMap((e) => [
      captions[e.id] || e.caption,
      labels[e.id] || '',
    ]),
  ])
  const { flags, flagsLoading } = useFlagImages(flagSetKey)
  const style = useMemo(
    () => ({
      flags,
      mode: active,
      turns,
      profit: trader.profit,
      profitFocus: active === 'spotlight' && profitFocus,
      showLastTrade,
      markers: selectedEvents,
      scores,
      tradeFocus:
        active === 'history' && tradeFocus && crowd === 'none' && showFeed,
      noBubbles: crowd === 'none',
      theme,
      smooth: smooth && hasPercent(market),
      captions,
      labels,
      labelHeights,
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
      profitFocus,
      selectedEvents,
      scores,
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
      labels,
      labelHeights,
    ]
  )
  const {
    player,
    at,
    canvas,
    slider,
    counter,
    picture,
    redraw,
    pause,
    playing,
    play,
    seek,
    resetPreview,
  } = usePreview(plan, style, sound, setError)
  const previewAt = (time: number) => {
    stopSample()
    seek(time)
    canvas.current?.scrollIntoView({ block: 'nearest' })
  }
  // Repaint only the current frame during a drag. Rebuilding all the
  // participant paths and chart data per pointer event is expensive.
  useEffect(() => {
    const frame = picture.current
    if (!frame || (!position && !frame.movingLabel)) return
    frame.movingLabel = position
    redraw()
  }, [position, picture, plan, style, redraw])
  const playhead = () => {
    stopSample()
    pause()
    return markerTimeAt(plan!, at.current, selectedEvents)
  }
  // Seek after usePreview has rebuilt the frame using the new marker list.
  useEffect(() => {
    if (markers.jump.current == null || !plan) return
    const event = selectedEvents.find((e) => e.id === markers.jump.current)
    markers.jump.current = undefined
    if (event) previewAt(markerPreview(plan, event))
  })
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
        sample.current = listenStory(
          plan,
          player.sampleOutput().gain,
          stopSample,
          failed
        )
        setPreview('music')
      } catch {
        failed()
      }
      return
    }
    const { el, disconnect } = player.musicSample(trackUrl(sound.track))
    const playback = {
      pause: () => {
        el.onended = null
        el.pause()
        disconnect()
      },
    }
    sample.current = playback
    setPreview('music')
    el.onended = () => {
      if (sample.current === playback) stopSample()
    }
    void el.play().catch(() => {
      if (sample.current === playback) {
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
        player.sampleOutput().gain,
        stopSample,
        plan,
        sound.followPace && sound.effects
      )
      setPreview('effects')
    } catch {
      setError('Could not preview the trade sounds in this browser.')
    }
  }
  const templates = replayTemplates({
    board,
    percent: hasPercent(market),
    match: !!canMatch,
  })
  const chooseTemplate = ({ settings: next }: ReplayTemplate) => {
    if (settings === next && !(board && next.mode === 'history' && requested))
      return
    stopSample()
    resetPreview()
    setExtra(false)
    if (board && next.mode === 'history') setAnswer(undefined)
    setSettings(next)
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
    // In spotlight the choice of crossing is fixed to one trader. It can
    // be previewed even while the rest of the portraits are loading.
    if (base?.trader && identities) updateSwitch()
    else setSwitchAt(undefined)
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
      job.current?.cancel?.()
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
    job.current = { cancel: () => task.abort() }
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
        },
        () => {
          // Block clicks even before React renders the saving state.
          job.current = {}
          setSaving(true)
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
      setSaving(false)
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
    copyToClipboard(
      [
        style.title || market.question,
        plan.tape.answer?.text,
        move,
        num(trades.length) +
          (trades.length === 1 ? ' trade' : ' trades') +
          ' on Manifold.',
        captionUrl(contract, style, answer),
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
  const audible = sound.track !== 'none' || sound.effects
  const direct = savesToDisk(plan?.length ?? 0)
  const [exportWarning, setExportWarning] = useState<string>()
  useEffect(() => {
    let active = true
    setExportWarning(undefined)
    checkExport(fps, audible, direct).then(
      () => {
        if (active) setExportWarning('')
      },
      (e: unknown) => {
        if (active) setExportWarning(problem(e))
      }
    )
    return () => {
      active = false
    }
  }, [fps, audible, direct])
  return (
    <div className="grid min-w-0 items-start gap-4 md:h-full md:grid-cols-2 md:grid-rows-[auto_minmax(0,1fr)] md:gap-x-7">
      <div className="min-w-0">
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
            onClick={rendering || !plan || position ? undefined : playVideo}
            className={
              'aspect-[4/5] w-full max-w-[min(100%,34dvh)] shadow-lg md:max-w-[clamp(12rem,calc(80dvh-18rem),100%)]' +
              (plan && !position ? ' cursor-pointer' : '')
            }
          />
        </div>
        {position && <LabelHeight markers={markers} />}
        <div
          className={
            position ? 'hidden' : 'mt-3 flex items-center gap-1 text-sm'
          }
        >
          {!plan ? (
            importError ? (
              <div className="flex min-w-0 flex-1 flex-col items-center gap-2">
                <p role="alert" className="text-scarlet-600">
                  {importError}
                </p>
                <Button onClick={retry} size="sm">
                  Try again
                </Button>
              </div>
            ) : (
              <div
                className="text-ink-700 min-h-9 flex min-w-0 flex-1 items-center justify-center gap-2 tabular-nums"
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
            <div className="flex min-w-0 flex-1 items-center gap-1 sm:gap-2">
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
              <button
                type="button"
                className="text-primary-600 hover:bg-primary-50 flex h-9 w-8 shrink-0 items-center justify-center rounded-lg"
                title="Add marker at playhead"
                aria-label="Add marker at playhead"
                disabled={rendering}
                onClick={() => {
                  if (markers.draft) markers.setOpen(true)
                  else markers.edit(playhead())
                }}
              >
                <TbPencilPlus className="h-5 w-5" aria-hidden />
              </button>
            </div>
          )}
          {hasWebAudio && (
            <PreviewVolume player={player} disabled={rendering} />
          )}
        </div>
        {plan &&
          !position &&
          !hasWebAudio &&
          (sound.track !== 'none' || sound.effects) && (
            <p className="text-ink-600 mt-1 text-center text-xs">
              This browser only supports silent previews.
            </p>
          )}
      </div>
      <div className="sidebar-scroll -mx-1 min-w-0 px-1 text-sm md:col-start-2 md:row-span-2 md:row-start-1 md:h-full md:overflow-y-auto md:overscroll-contain md:pt-0.5">
        <div className="mb-4 md:mb-3">
          <div
            className="text-ink-1000 line-clamp-2 break-words text-lg font-semibold leading-snug tracking-tight"
            title={style.title || market.question}
          >
            <FlagLabel value={style.title || market.question} flags={flags} />
          </div>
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
              'Pick a template while the trades load.'
            )}
          </div>
        </div>
        <fieldset
          ref={controls}
          disabled={rendering || !!position}
          className="min-w-0 scroll-mt-1 space-y-3"
        >
          <TemplatePicker
            choices={templates}
            settings={settings}
            board={board}
            singleAnswer={board && !!answer}
            choose={chooseTemplate}
          />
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
          <ReplayChoices
            label="Length"
            hint={plan && runtime(plan, cut)}
            value={cut}
            change={(v) => {
              if (cut !== v) {
                setExtra(false)
                adjust({ cut: v })
              }
            }}
            options={[
              ['20', '20s'],
              ['37', '37s'],
              ['60', '60s'],
              ['all', 'Every trade'],
            ]}
          />
          {direct && exportWarning === '' && (
            <p className="text-ink-600 text-xs">
              This replay saves directly to disk.
            </p>
          )}
          <ReplayChoices<Crowd>
            label="Trader bubbles"
            hint={
              crowd === 'none'
                ? active === 'history' && showFeed && tradeFocus
                  ? 'Larger bet log'
                  : board && !answer && active === 'history'
                  ? 'Larger rankings'
                  : 'Larger chart'
                : crowd === 'all'
                ? 'One per holder'
                : board && !answer
                ? 'Sample per answer'
                : 'Up to ' + portraitLimit(showFeed) + ' profiles'
            }
            value={crowd}
            change={(crowd) => adjust({ crowd })}
            options={[
              ['none', 'None'],
              ['representative', 'Representative'],
              ['all', 'All'],
            ]}
          />
          <ThemePicker theme={theme} onChange={setTheme} />
          <div>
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
                className="border-ink-300 text-primary-600 hover:bg-canvas-100 flex h-[38px] w-24 shrink-0 items-center justify-center gap-1 rounded-lg border font-medium disabled:opacity-40"
                onClick={listen}
                disabled={
                  sound.track === 'none' ||
                  (sound.track === 'story' && (!plan || !hasWebAudio))
                }
                aria-label={
                  listening ? 'Stop soundtrack preview' : 'Listen to soundtrack'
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
              <p className="text-ink-600 mt-2 text-xs">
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
          </div>
          <div className="border-ink-200 divide-ink-100 divide-y border-y">
            <Setting
              label="Animated bet log"
              on={showFeed}
              setOn={(showFeed) => adjust({ showFeed })}
            />
            <Setting
              label="Linger on large trades"
              on={linger}
              setOn={(linger) => adjust({ linger })}
            />
          </div>
          {plan && (
            <ReplayMarkers
              markers={markers}
              plan={plan}
              playhead={playhead}
              preview={previewAt}
              showLabels={
                !plan.board ||
                active !== 'history' ||
                (crowd === 'none' &&
                  !showFeed &&
                  (plan.tape.book?.answers.length ?? 0) <= 3)
              }
            />
          )}
          {notes === null && (
            <p role="status" className="text-ink-600 text-xs">
              Market notes couldn’t load. You can still add replay markers.
            </p>
          )}

          <details
            className="group/advanced"
            onToggle={(e) => {
              if (!e.currentTarget.open && preview === 'effects') stopSample()
            }}
          >
            <summary className="bg-canvas-0 text-primary-600 hover:text-primary-700 focus-visible:ring-primary-500 sticky top-0 z-10 flex min-h-[44px] cursor-pointer list-none items-center gap-2 py-2 font-semibold focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
              <AdjustmentsIcon className="h-5 w-5" aria-hidden />
              Advanced
              <ChevronDownIcon
                aria-hidden
                className="ml-auto h-4 w-4 transition-transform group-open/advanced:rotate-180 motion-reduce:transition-none"
              />
            </summary>
            <div className="mt-3 space-y-3">
              <div>
                <div className="text-ink-600 mb-1 text-xs font-medium">
                  Replay title
                </div>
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
                      <FlagLabel
                        value={title || market.question}
                        flags={flags}
                      />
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
              </div>
              <div className="space-y-2">
                <label className={row + ' font-medium'}>
                  Replay mode
                  <select
                    aria-label="Replay mode"
                    value={active}
                    className={
                      field + ' !mt-0 min-h-[40px] max-w-[65%] truncate !pr-8'
                    }
                    onChange={(e) => {
                      adjust({ mode: e.target.value as ReplayMode })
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
                      className={
                        field + ' !mt-0 min-h-[40px] max-w-[65%] truncate !pr-8'
                      }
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
                {!whole &&
                  !single &&
                  board &&
                  pendingAnswers.length > capacity && (
                    <p className="text-ink-600 text-xs">
                      All {pendingAnswers.length} answers are ranked. The top
                      three stay on screen while the other ranks rotate.
                    </p>
                  )}
              </div>
              {active === 'history' && crowd === 'none' && showFeed && (
                <ReplayChoices<'odds' | 'trades'>
                  label="Focus"
                  value={tradeFocus ? 'trades' : 'odds'}
                  change={(v) => adjust({ tradeFocus: v === 'trades' })}
                  options={[
                    ['odds', board && !answer ? 'Rankings' : 'Chart'],
                    ['trades', 'Bet log'],
                  ]}
                />
              )}
              <div className="border-ink-200 divide-ink-100 divide-y border-y py-0.5">
                {active === 'spotlight' && (
                  <Setting
                    label="Make P&L the main chart"
                    on={profitFocus}
                    setOn={(profitFocus) => adjust({ profitFocus })}
                  />
                )}
                {hasPercent(market) && (
                  <Setting label="% smoothing" on={smooth} setOn={setSmooth} />
                )}
                {data?.status === 'Resolved' && !data.book && plan && (
                  <Setting
                    label="Show last traded price"
                    on={showLastTrade}
                    setOn={setShowLastTrade}
                    action={{
                      text: 'View result',
                      onClick: () => previewAt(plan.length - 1.5),
                    }}
                  />
                )}
              </div>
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

              {showPeople && (
                <div className="border-ink-200 border-t pt-1">
                  <Setting
                    label="Public names and avatars"
                    on={identities}
                    setOn={setIdentities}
                  />
                  {identities &&
                    !loading &&
                    (skipped || (!extra && stats.remaining > 0)) && (
                      <div className={row + ' mb-1 text-xs'}>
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
                      </div>
                    )}
                  {crowd !== 'none' && (
                    <Setting
                      label="Enlarge avatars on switches"
                      on={style.enlargeSwitches}
                      setOn={setEnlargeSwitches}
                      disabled={!identities}
                      action={
                        active !== 'spotlight' &&
                        identities &&
                        switchAt !== undefined &&
                        plan
                          ? {
                              text: 'View switch',
                              onClick: () =>
                                previewAt(filmTime(plan, switchAt)),
                            }
                          : undefined
                      }
                    />
                  )}
                </div>
              )}
              {username && identities && (
                <Setting
                  label={'Credit @' + username + ' at the end'}
                  on={credit}
                  setOn={setCredit}
                />
              )}
              <div className="border-ink-200 border-t pt-3">
                <Setting
                  label="Trade sounds"
                  on={sound.effects}
                  setOn={(effects) => {
                    pause()
                    if (preview === 'effects') stopSample()
                    setSound({ ...sound, effects })
                  }}
                  action={
                    hasWebAudio
                      ? {
                          text: preview === 'effects' ? 'Stop' : 'Preview',
                          ariaLabel:
                            preview === 'effects'
                              ? 'Stop trade sound preview'
                              : 'Preview trade sounds',
                          onClick: listenEffects,
                        }
                      : undefined
                  }
                />
                <Setting
                  label="Match sounds to trade pace"
                  on={sound.effects && sound.followPace}
                  disabled={!sound.effects}
                  setOn={(followPace) => {
                    pause()
                    if (preview === 'effects') stopSample()
                    setSound({ ...sound, followPace })
                  }}
                />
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
                      (direct && exportWarning === ''
                        ? ' Saves directly to disk.'
                        : '')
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
      </div>
      <div className="min-w-0 space-y-2 text-sm md:col-start-1 md:row-start-2">
        {error && (
          <div className="text-scarlet-600 mt-3" role="alert">
            {error}
          </div>
        )}
        {exportWarning && (
          <p className="text-ink-600 mt-2 text-xs" role="status">
            {exportWarning}
          </p>
        )}
        {trader.pending && (
          <p role="status" className="text-ink-600 mt-3 text-xs">
            Checking market profit…
          </p>
        )}
        {markers.draft && (
          <p className="text-ink-600 mt-2 text-xs" role="status">
            Save or cancel your marker before exporting.
          </p>
        )}
        {plan && flagsLoading && !loading && (
          <p className="text-ink-600 mt-3 text-xs" role="status">
            Loading flags…
          </p>
        )}
        {plan && loading && (
          <div role="status" className={row + ' text-ink-600 mt-3 text-xs'}>
            <span>{note}</span>
            <button className="text-primary-600 shrink-0" onClick={skipImages}>
              Use loaded
            </button>
          </div>
        )}
        <div>
          {rendering ? (
            <div className="flex flex-col gap-2" role="status">
              <div className={row}>
                {saving ? (
                  <span>Saving MP4 to disk…</span>
                ) : (
                  <>
                    <span>Creating MP4 · {progress}%</span>
                    <button
                      className="text-primary-600"
                      onClick={() => job.current?.cancel?.()}
                    >
                      Cancel
                    </button>
                  </>
                )}
              </div>
              <progress
                className="accent-primary-600 h-2 w-full"
                value={progress}
                max={100}
              />
            </div>
          ) : (
            <Button
              className="min-h-[44px] w-full gap-2"
              disabled={
                !plan ||
                exportWarning !== '' ||
                loading ||
                flagsLoading ||
                trader.pending ||
                !!position ||
                !!markers.draft
              }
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
