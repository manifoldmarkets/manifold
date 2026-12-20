import {
  DownloadIcon,
  FilmIcon,
  LinkIcon,
  RefreshIcon,
  ShareIcon,
} from '@heroicons/react/outline'
import { PauseIcon, PlayIcon } from '@heroicons/react/solid'
import type { Contract } from 'common/contract'
import { getShareUrl } from 'common/util/share'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'web/components/buttons/button'
import { useUser } from 'web/hooks/use-user'
import { copyToClipboard } from 'web/lib/util/copy'
import { palette, presets, type Theme } from './themes'
import { answerLabel, capacity } from './leaderboard'
import { encode, Player } from './film'
import { clearPortraits, loadMarket, portraits, type Source } from './market'
import { clamp, makePlan, num, priceLabel, tape, type Plan } from './model'
import { amount, day, formatTime, Picture, type Style } from './picture'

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
    setStatus('Reading trades…')
    setError('')
    Promise.all([
      loadMarket(id, initialAnswer, signal, setStatus),
      loadTypeface().catch(() => undefined),
    ])
      .then(([s]) => {
        if (!signal.aborted) setSource(s)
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
    <section className="max-h-[calc(100dvh-5rem)] overflow-y-auto overscroll-contain p-4 sm:p-6">
      <div className="mb-4 flex items-center gap-2 pr-8">
        <FilmIcon className="text-primary-600 h-6 w-6" aria-hidden />
        <h2 className="text-ink-1000 text-xl font-semibold">Create replay</h2>
      </div>
      {source ? (
        <Studio source={source} link={link} />
      ) : (
        <div className="flex min-h-[18rem] flex-col items-center justify-center gap-3 px-4 text-center">
          <h3 className="max-w-md font-medium">{contract.question}</h3>
          {error ? (
            <>
              <p role="alert" className="text-scarlet-600 text-sm">
                {error}
              </p>
              <Button onClick={() => retry((n) => n + 1)} size="sm">
                Try again
              </Button>
            </>
          ) : (
            <p role="status" className="text-ink-600 text-sm">
              {status}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

function poster(p: Plan) {
  const i =
    [...p.stars]
      .sort((a, b) => a - b)
      .find(
        (i) => p.moments[i] > p.length * 0.35 && p.tape.trades[i].amount > 0
      ) ?? [...p.stars][0]
  return i == null
    ? p.length * 0.65
    : Math.min(p.end - 0.08, p.moments[i] + 0.48)
}

function usePreview(
  plan: Plan,
  style: Style,
  sound: boolean,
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
        clock(at.current) + ' / ' + clock(frame.p.length)
  }, [])
  const pause = useCallback(() => {
    cancelAnimationFrame(raf.current)
    audio.current?.stop()
    setPlaying(false)
  }, [])
  useEffect(() => {
    if (!canvas.current) return
    if (previous.current !== plan) {
      pause()
      initial.current = true
      at.current = poster(plan)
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
    pause()
    initial.current = false
    at.current = clamp(t, 0, plan.length)
    redraw()
  }
  const play = () => {
    if (playing) {
      pause()
      return
    }
    if (initial.current || at.current >= plan.length) at.current = 0
    initial.current = false
    const start = performance.now() - at.current * 1000
    setPlaying(true)
    if (sound) {
      const player = (audio.current ??= new Player())
      void player
        .begin(
          plan,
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
      <div className="mb-1.5 flex items-center justify-between">
        <span className="font-medium">Theme</span>
        <button
          type="button"
          className="text-primary-600 text-xs hover:underline"
          onClick={() =>
            onChange(presets.find((v) => v.palette === theme.palette)!)
          }
        >
          Reset theme
        </button>
      </div>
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
                <span className="flex flex-col gap-1">
                  {[colors.accent, colors.yes, colors.no].map((color, i) => (
                    <span
                      key={color}
                      className="block h-0.5 rounded-full"
                      style={{ background: color, width: 17 - i * 4 }}
                    />
                  ))}
                </span>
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
      <details className="text-ink-700 mt-2 text-xs">
        <summary className="cursor-pointer font-medium">
          Customize theme
        </summary>
        <div className="mt-2 grid grid-cols-3 gap-2">
          <label>
            Accent
            <select
              value={theme.accent}
              className={field}
              onChange={(e) =>
                onChange({
                  ...theme,
                  accent: e.target.value as Theme['accent'],
                })
              }
            >
              {['Indigo', 'Ocean', 'Amber', 'Rose'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label>
            Title style
            <select
              value={theme.type}
              className={field}
              onChange={(e) =>
                onChange({ ...theme, type: e.target.value as Theme['type'] })
              }
            >
              {['Modern', 'Serif'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label>
            Backdrop
            <select
              value={theme.backdrop}
              className={field}
              onChange={(e) =>
                onChange({
                  ...theme,
                  backdrop: e.target.value as Theme['backdrop'],
                })
              }
            >
              {['Plain', 'Glow', 'Grid'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
        </div>
      </details>
    </div>
  )
}

function Studio({ source, link }: { source: Source; link: string }) {
  const [answer, setAnswer] = useState(source.data.answer?.id ?? '')
  const [cut, setCut] = useState('37')
  const [theme, setTheme] = useState<Theme>(presets[0])
  const [fps, setFps] = useState(60)
  const [showFeed, setFeed] = useState(true)
  const [identities, setIdentities] = useState(true)
  const [sound, setSound] = useState(true)
  const [title, setTitle] = useState('')
  const [extra, setExtra] = useState(false)
  const [loading, setLoading] = useState(true)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<number>()
  const [file, setFile] = useState<File>()
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)
  const [url, setUrl] = useState('')
  const [stats, setStats] = useState({ found: 0, total: 0 })
  const job = useRef<AbortController>()
  const faces = useRef<AbortController>()
  const rendering = progress !== undefined
  const all = cut === 'all'
  const data = useMemo(
    () =>
      source.data.answer?.id === answer || !answer
        ? source.data
        : tape(
            source.market,
            source.bets,
            source.options.find((v) => v.a.id === answer)?.a
          ),
    [source, answer]
  )
  const plan = useMemo(
    () => makePlan(data, all ? 20 : Number(cut), all),
    [data, cut, all]
  )
  const { market, trades } = data
  const style = useMemo(
    () => ({
      theme,
      private: !identities,
      showFeed: all || showFeed,
      title: title.trim().replace(/\s+/g, ' '),
    }),
    [all, identities, showFeed, title, theme]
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
  const marks = [...plan.stars].slice(0, 4).sort((a, b) => a - b)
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
    if (!identities) {
      setLoading(false)
      setNote('')
      return
    }
    const control = new AbortController()
    const { signal } = control
    faces.current = control
    setLoading(true)
    setNote('Loading public profiles…')
    setStats({ found: 0, total: 0 })
    portraits(plan, signal, setNote, redraw, extra)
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
          redraw()
          setNote('')
          setLoading(false)
        }
      })
    return () => control.abort()
  }, [plan, identities, extra, redraw, picture])
  useEffect(
    () => () => {
      job.current?.abort()
    },
    []
  )
  const skipImages = () => {
    faces.current?.abort()
    setLoading(false)
    setNote('')
    picture.current?.discs.clear()
    redraw()
  }
  const download = async () => {
    if (job.current || loading) return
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
    const s = plan.swing
    const move = s
      ? priceLabel(market, trades[s.from].price) +
        ' to ' +
        priceLabel(market, trades[s.to].price) +
        ' in ' +
        s.duration +
        '.'
      : ''
    const dest = new URL(link)
    if (answer) dest.searchParams.set('answerId', answer)
    copyToClipboard(
      [
        market.question,
        data.answer?.text,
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
            aria-label={'Market replay of ' + market.question}
            role="img"
            onClick={rendering ? undefined : play}
            className="aspect-[4/5] w-full max-w-[min(100%,34dvh)] cursor-pointer shadow-lg md:max-w-[min(100%,49dvh)]"
          />
        </div>
        <div className={row + ' mt-3 text-sm'}>
          <button
            className="bg-primary-600 hover:bg-primary-700 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white"
            onClick={play}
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
        {(marks.length > 0 || plan.swing) && (
          <div className="text-ink-500 mt-3 flex flex-wrap items-center gap-1.5 text-xs md:hidden">
            Jump to
            {marks.map((i) => (
              <button
                className="bg-canvas-100 text-ink-800 hover:bg-canvas-200 rounded px-2 py-1"
                key={i}
                disabled={rendering}
                title={day(trades[i].time)}
                onClick={() => seek(plan.moments[i] + 0.45)}
              >
                {amount(trades[i].amount)}
              </button>
            ))}
            {plan.swing && (
              <button
                className="bg-primary-50 text-primary-700 hover:bg-primary-100 rounded px-2 py-1"
                disabled={rendering}
                onClick={() => seek(plan.moments[plan.swing!.from] + 0.1)}
              >
                Price swing
              </button>
            )}
          </div>
        )}
      </div>
      <div className="min-w-0 text-sm">
        <h3 className="text-ink-1000 mb-1 hidden text-base font-semibold leading-snug md:block">
          {market.question}
        </h3>
        <div className="text-ink-600 hidden text-xs md:block">
          {day(trades[0].time)}
          {day(trades[0].time) !== day(trades.at(-1)!.time)
            ? ' – ' + day(trades.at(-1)!.time)
            : ''}{' '}
          · {num(trades.length)} {trades.length === 1 ? 'trade' : 'trades'}
        </div>
        <fieldset disabled={rendering} className="min-w-0 space-y-3 md:mt-4">
          <ThemePicker theme={theme} onChange={setTheme} />
          {source.options.length > 0 && (
            <label className="block font-medium">
              {source.data.book ? 'Replay view' : 'Follow an answer'}
              <select
                value={answer}
                onChange={(e) => {
                  setAnswer(e.target.value)
                  setExtra(false)
                }}
                className={field}
              >
                {source.data.book && (
                  <option value="">All answers · Leaderboard</option>
                )}
                {source.options.map(({ a }) => (
                  <option key={a.id} value={a.id}>
                    {a.text}
                  </option>
                ))}
              </select>
            </label>
          )}
          {data.book && data.book.answers.length > capacity && (
            <p className="text-ink-600 text-xs">
              All {data.book.answers.length} answers are ranked. The top three
              stay on screen while the other ranks rotate.
              {!all &&
                plan.length > Number(cut) &&
                ' Extended to ' +
                  clock(plan.length) +
                  ' so every answer appears.'}
            </p>
          )}
          {(marks.length > 0 || plan.swing) && (
            <details
              className="border-ink-200 hidden border-y py-2 md:block"
              open={!data.book}
            >
              <summary className="cursor-pointer font-medium">
                Jump to a moment
              </summary>
              <div className="text-ink-600 mb-1 flex items-center justify-between text-xs font-medium">
                <span>Largest trades</span>
                <span>UTC</span>
              </div>
              {marks.map((i) => {
                const trade = trades[i]
                const side = trade.side > 0
                const option = data.book?.answers.find(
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
                    onClick={() => seek(plan.moments[i] + 0.45)}
                    className="hover:bg-canvas-100 flex w-full items-center justify-between gap-2 rounded-md py-1.5 text-sm tabular-nums"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <PlayIcon className="text-ink-400 h-4 w-4" />
                      <span className="font-medium">
                        {amount(trade.amount)}
                      </span>
                      <span
                        className={side ? 'text-teal-600' : 'text-scarlet-600'}
                      >
                        {trade.amount < 0 ? 'Sold ' : ''}
                        {label}
                      </span>
                      {option && (
                        <span className="truncate" title={option.text}>
                          {answerLabel(option)}
                        </span>
                      )}
                    </span>
                    <time
                      className="text-ink-700 shrink-0"
                      dateTime={new Date(trade.time).toISOString()}
                    >
                      {day(trade.time)} · {formatTime.format(trade.time)}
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
                    {priceLabel(market, trades[plan.swing.from].price)} →{' '}
                    {priceLabel(market, trades[plan.swing.to].price)} in{' '}
                    {plan.swing.duration}
                  </span>
                </button>
              )}
            </details>
          )}
          <div className="grid grid-cols-5 gap-3">
            <label className="col-span-3 font-medium">
              Length
              <select
                className={field}
                value={cut}
                onChange={(e) => {
                  setExtra(false)
                  setCut(e.target.value)
                }}
              >
                {[20, 37, 60].map((n) => (
                  <option value={n} key={n}>
                    {n}s highlights
                  </option>
                ))}
                <option value="all">Every trade</option>
              </select>
            </label>
            <label className="col-span-2 font-medium">
              Frame rate
              <select
                value={fps}
                className={field}
                onChange={(e) => setFps(Number(e.target.value))}
              >
                <option value="60">60 fps</option>
                <option value="30">30 fps</option>
              </select>
            </label>
          </div>
          <p className="text-ink-600 text-xs">
            {all
              ? 'Every trade gets screen time. ' +
                clock(plan.length) +
                ' runtime.' +
                (plan.length > 150 ? ' Saves directly to disk.' : '')
              : showFeed
              ? 'Showing ' +
                num(plan.feed.length) +
                ' of ' +
                num(trades.length) +
                ' entries. Large trades linger.'
              : 'All trades count toward the replay.'}
          </p>
          <label className={row}>
            Animated bet log
            <input
              type="checkbox"
              className={toggle}
              disabled={all}
              checked={style.showFeed}
              onChange={(e) => setFeed(e.target.checked)}
            />
          </label>
          <label className={row}>
            Public names and avatars
            <input
              type="checkbox"
              className={toggle}
              checked={identities}
              onChange={(e) => setIdentities(e.target.checked)}
            />
          </label>
          <label className={row}>
            Music and trade sounds
            <input
              type="checkbox"
              className={toggle}
              checked={sound}
              onChange={(e) => {
                pause()
                setSound(e.target.checked)
              }}
            />
          </label>
          <details className="border-ink-200 border-t pt-3">
            <summary className="text-ink-700 cursor-pointer font-medium">
              Customize title and view details
            </summary>
            <label className="mt-3 block">
              Film title
              <input
                className={field}
                maxLength={160}
                placeholder={market.question}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <p className="text-ink-600 mt-2 text-xs">
              All times are UTC.{' '}
              {data.book
                ? 'Each profile follows its largest net YES position by shares. NO trades appear in the log. Up to ' +
                  (identities ? 'seven' : 'five') +
                  ' profiles fit per row.'
                : 'Side counts include every account with a net position from public trades. Up to ' +
                  plan.selected.length +
                  ' profiles are shown.'}{' '}
              Positions are estimates. Trades at the same instant can share a
              quote.
            </p>
            {identities && (
              <p className="text-ink-600 mt-2 text-xs">
                {stats.total
                  ? num(stats.found) +
                    ' current avatars loaded for ' +
                    num(stats.total) +
                    ' accounts. '
                  : ''}
                Missing images use initials or numbers.
              </p>
            )}
            {identities && stats.total > 280 && !loading && !extra && (
              <button
                className="text-primary-600 mt-2"
                onClick={() => setExtra(true)}
              >
                Load more portraits (up to {num(stats.total - stats.found)})
              </button>
            )}
          </details>
        </fieldset>
        {error && (
          <div className="text-scarlet-600 mt-3" role="alert">
            {error}
          </div>
        )}
        {loading && (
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
              disabled={loading}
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
            1080 × 1350 · {clock(plan.length)} ·{' '}
            {rendering ? 'Keep this window open' : 'Rendered in your browser'}
          </p>
        </div>
      </div>
    </div>
  )
}
