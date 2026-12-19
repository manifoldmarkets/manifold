import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  InformationCircleIcon,
  RefreshIcon,
  XIcon,
} from '@heroicons/react/outline'
import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'

import {
  FIRST_WRAPPED_YEAR,
  WRAPPED_TIME_ZONE,
  wrappedCurrentYear,
  wrappedYearStart,
  hasWrappedActivity,
  WrappedStats,
} from 'common/wrapped'
import { LogoIcon } from '../icons/logo-icon'
import { Flight, NightSky } from './sky'
import { stories } from './stories'
import { Finale } from './share-card'

const palettes = [
  ['#e0ff82', '#5528ad'],
  ['#ffba85', '#cc3964'],
  ['#c2adff', '#6244e6'],
  ['#74f8cb', '#097c82'],
  ['#ffc3ea', '#bc3385'],
]

type Props = {
  year: number
  setYear: (year: number) => void
  username: string | null | undefined
  currentBettingStreak?: number
  data: WrappedStats | null | undefined
  login: () => void
  retryDisabled?: boolean
  retry: () => void
}

export function Wrapped({
  year,
  setYear,
  username,
  currentBettingStreak,
  data,
  login,
  retry,
  retryDisabled,
}: Props) {
  const [index, setIndex] = useState(0)
  const touch = useRef<{ x: number; y: number }>()
  const info = useRef<HTMLDialogElement>(null)
  const now = wrappedCurrentYear()
  const active = data && hasWrappedActivity(data)
  const slides = [
    { label: 'Your year in predictions', content: null },
    ...(active
      ? [
          ...stories(
            data,
            data.year === now ? currentBettingStreak : undefined
          ),
          {
            label: 'Your forecasting style',
            content: <Finale s={data} username={username ?? ''} />,
          },
        ]
      : []),
  ]
  const last = slides.length - 1
  const next = () => setIndex((i) => Math.min(last, i + 1))
  const previous = () => setIndex((i) => Math.max(0, i - 1))
  const [pop, bloom] =
    index === last ? palettes[0] : palettes[index % palettes.length]
  const { label, content } = slides[index]
  const home = username ? '/home' : '/'
  const loading = username === undefined || (!!username && data === undefined)
  const empty = !!data && !active

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        info.current?.open ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.target instanceof HTMLSelectElement
      )
        return
      if (event.key === 'ArrowRight') setIndex((i) => Math.min(last, i + 1))
      if (event.key === 'ArrowLeft') setIndex((i) => Math.max(0, i - 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [last])

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [index])

  return (
    <div
      className="wrapped relative isolate flex min-h-screen flex-col overflow-hidden bg-[#0d0a21] text-white"
      style={{
        backgroundImage: `radial-gradient(ellipse at 77% 48%, ${bloom}66, transparent 56%),radial-gradient(ellipse at 14% 105%, #44257a52, transparent 56%)`,
      }}
    >
      <style>{`
      .wrapped { --pop: ${pop}; --bloom: ${bloom}; }
      .wrapped :focus-visible {outline: 3px solid white; outline-offset: 3px}
      .wrapped .wrapped-action {background: var(--pop); color:#110d29; padding: 1rem 1.6rem; display:inline-flex; align-items:center; justify-content:center; gap:.75rem; font-weight:700; font-size:1.125rem; border-radius:999px; line-height:1.3; transition: transform .2s}
      .wrapped-action:enabled:hover {transform: translateY(-3px)}
      .wrapped-action:disabled {opacity:.7}
      @media (prefers-reduced-motion:no-preference) {
        .wrapped-float {animation:wrapped-drift 5.5s ease-in-out infinite}
        .wrapped-in {animation:wrapped-rise .45s cubic-bezier(.2,.65,.25,1) both}
        .wrapped-bar {animation:wrapped-grow .55s ease-out; transform-origin:bottom}
      }
      @media (max-height: 700px) and (max-width: 767px) {
        .wrapped header {padding-top:.5rem}
        .wrapped nav button {height:1.8rem}
        .wrapped footer {padding-bottom:.5rem}
        .wrapped main .wrapped-art {width: min(74vw, 32vh)}
        .wrapped main .wrapped-intro {margin: .85rem auto; font-size: 1rem}
        .wrapped main .wrapped-stats {gap:1rem; padding:.5rem 0}
        .wrapped main .wrapped-stats h1 {font-size:2rem}
        .wrapped main .wrapped-copy {font-size:1rem; margin-top:.8rem}
        .wrapped main .wrapped-world {max-width: min(62vw, 35vh)}
        .wrapped main .wrapped-stats dl > div {padding:.65rem 0}
      }
      @keyframes wrapped-rise {from {opacity:0;transform:translateY(16px)}}
      @keyframes wrapped-drift {50% {transform:translateY(-10px)}}
      @keyframes wrapped-grow {from {transform:scaleY(0)}}
    `}</style>
      <NightSky />
      <header className="relative mx-auto flex w-full max-w-[1600px] flex-wrap items-center justify-between gap-x-6 px-[5%] pt-4 md:flex-nowrap md:pt-8">
        <a
          className="flex items-center gap-1 text-xl font-bold tracking-tight"
          href={home}
        >
          <LogoIcon className="h-9 w-9" strokeWidth={1.05} />
          Manifold
        </a>
        {last > 0 && (
          <nav
            aria-label="Recap chapters"
            className="order-last flex w-full max-w-xl items-center md:order-none md:w-[44%]"
          >
            {slides.map((slide, i) => (
              <button
                key={slide.label}
                aria-label={slide.label}
                title={slide.label}
                aria-current={index === i ? 'step' : undefined}
                onClick={() => setIndex(i)}
                className="group flex h-10 min-w-0 flex-1 items-center px-0.5"
              >
                <span
                  className={clsx(
                    'h-1 w-full rounded-full group-hover:bg-white',
                    i < index
                      ? 'bg-white'
                      : i === index
                      ? 'bg-[var(--pop)]'
                      : 'bg-white/20'
                  )}
                />
              </button>
            ))}
          </nav>
        )}
        <div className="flex items-center gap-3 md:gap-6">
          <label className="relative">
            <select
              aria-label="Recap year"
              value={year}
              onChange={(event) => {
                setIndex(0)
                setYear(Number(event.target.value))
              }}
              className="cursor-pointer appearance-none rounded-full border border-white/25 bg-transparent bg-none py-2 pl-4 pr-9 text-sm font-semibold text-white"
            >
              {Array.from({ length: now - FIRST_WRAPPED_YEAR + 1 }, (_, i) => (
                <option
                  key={i}
                  className="bg-[#171330] text-white"
                  value={now - i}
                >
                  {now - i}
                </option>
              ))}
            </select>
            <ChevronDownIcon className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2" />
          </label>
          <a
            href={home}
            aria-label="Close Wrapped"
            className="rounded-full p-2 hover:bg-white/10"
          >
            <XIcon className="h-6 w-6" />
          </a>
        </div>
      </header>
      <main
        id="main-content"
        className="relative mx-auto flex w-full max-w-[1390px] flex-1 touch-pan-y touch-pinch-zoom flex-col justify-center px-[7%]"
        onTouchStart={(e) => {
          const t = e.touches[0]
          touch.current =
            e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : undefined
        }}
        onTouchCancel={() => {
          touch.current = undefined
        }}
        onTouchEnd={(e) => {
          const start = touch.current
          touch.current = undefined
          if (!start) return
          const t = e.changedTouches[0]
          const dx = t.clientX - start.x
          if (
            Math.abs(dx) > 55 &&
            Math.abs(dx) > 1.5 * Math.abs(t.clientY - start.y)
          ) {
            if (dx < 0) next()
            else previous()
          }
        }}
      >
        <span className="sr-only" role="status">
          {label} · {index + 1} of {slides.length}
        </span>
        <div key={`${year}-${index}`} className="wrapped-in">
          {index === 0 ? (
            <div className="flex flex-col-reverse items-center justify-center md:grid md:grid-cols-[48%_52%]">
              <div className="relative z-10 w-full pb-5 text-center md:py-12 md:text-left">
                <h1 className="inline-block text-left text-[clamp(3.5rem,min(17.8vw,10vh),7rem)] font-bold leading-[.89] tracking-[-.055em] md:text-[clamp(4.1rem,8.45vw,8.45rem)]">
                  <span className="relative">
                    Manifold
                    <span className="absolute -right-[.66em] -top-[.55em] rotate-[12deg] rounded-[50%] bg-[var(--pop)] px-[.45em] py-[.27em] text-[.31em] leading-none tracking-[-.055em] text-[#18102d]">
                      {year}
                    </span>
                  </span>
                  <br />
                  <span className="text-[#c4a6ff]">Wrapped</span>
                </h1>
                <div
                  role="status"
                  className="wrapped-intro mx-auto mb-6 mt-5 max-w-sm break-words text-lg leading-snug text-white/[0.85] md:mx-0 md:mb-9 md:mt-8 md:text-2xl"
                >
                  {loading ? (
                    <>We’re putting your {year} recap together.</>
                  ) : data === null ? (
                    'We couldn’t load your year. Give it another try.'
                  ) : empty ? (
                    `No activity to recap for ${year}. Pick another year or explore the markets.`
                  ) : (
                    <>
                      Your year in predictions
                      {username && (
                        <>
                          , <b className="text-white">@{username}</b>
                        </>
                      )}
                      .
                    </>
                  )}
                </div>
                {loading ? (
                  <div
                    className="inline-flex h-14 items-center gap-3"
                    aria-hidden
                  >
                    {[0, 1, 2].map((i) => (
                      <span
                        key={i}
                        style={{ animationDelay: `${i * 200}ms` }}
                        className="h-3 w-3 rounded-full bg-[var(--pop)] motion-safe:animate-bounce"
                      />
                    ))}
                  </div>
                ) : empty ? (
                  <a href={home} className="wrapped-action">
                    Explore markets
                    <ArrowRightIcon className="h-5 w-5" />
                  </a>
                ) : (
                  <button
                    disabled={retryDisabled}
                    className="wrapped-action"
                    onClick={
                      username === null ? login : data === null ? retry : next
                    }
                  >
                    {username === null
                      ? 'Sign in to see yours'
                      : data === null
                      ? 'Try again'
                      : 'Start my recap'}
                    <ArrowRightIcon className="h-5 w-5" strokeWidth={2.5} />
                  </button>
                )}
              </div>
              <div className="wrapped-art relative -mt-3 mb-3 w-[min(86vw,39vh)] md:my-0 md:-ml-[4%] md:w-[116%] md:max-w-[76vh]">
                <Flight />
              </div>
            </div>
          ) : (
            <>
              <p className="mt-2 text-sm font-bold uppercase tracking-[.17em] text-[var(--pop)]">
                {label}
              </p>
              {content}
            </>
          )}
        </div>
      </main>
      <footer className="relative mx-auto flex w-full max-w-[1600px] items-center justify-between gap-2 px-[5%] pb-5 pt-2 md:pb-8">
        <button
          onClick={() => info.current?.showModal()}
          className="flex items-center gap-2 py-3 text-sm text-white/70 hover:text-white"
          aria-label="How we counted"
        >
          <InformationCircleIcon className="h-5 w-5" />
          <span className="hidden sm:inline">How we counted</span>
        </button>
        {last > 0 && (
          <div className="flex items-center gap-3">
            <span className="mr-3 font-mono text-sm tabular-nums">
              {String(index + 1).padStart(2, '0')}{' '}
              <span className="text-white/60">
                / {String(slides.length).padStart(2, '0')}
              </span>
            </span>
            <button
              aria-label="Previous chapter"
              disabled={!index}
              onClick={previous}
              className="rounded-full border border-white/40 p-3 enabled:hover:bg-white/10 disabled:opacity-30"
            >
              <ArrowLeftIcon className="h-5 w-5" />
            </button>
            <button
              aria-label={index === last ? 'Replay recap' : 'Next chapter'}
              onClick={index === last ? () => setIndex(0) : next}
              className="rounded-full border border-white/40 p-3 hover:bg-white/10"
            >
              {index === last ? (
                <RefreshIcon className="h-5 w-5" />
              ) : (
                <ArrowRightIcon className="h-5 w-5" />
              )}
            </button>
          </div>
        )}
      </footer>
      <dialog
        ref={info}
        aria-labelledby="counts-heading"
        className="m-auto max-h-[85vh] w-[90vw] max-w-lg space-y-4 overflow-auto rounded-2xl border border-white/20 bg-[#191332] p-6 text-white backdrop:bg-black/70"
      >
        <div className="flex items-center justify-between">
          <h2 id="counts-heading" className="text-2xl font-bold">
            How we counted
          </h2>
          <button
            aria-label="Close details"
            onClick={() => info.current?.close()}
            className="p-2"
          >
            <XIcon className="h-5 w-5" />
          </button>
        </div>
        <p>
          Dates use Pacific time, from January 1
          {data
            ? ' through ' +
              new Date(
                Math.max(wrappedYearStart(year), Date.parse(data.end) - 1)
              ).toLocaleDateString('en-US', {
                month: 'long',
                day: 'numeric',
                year: 'numeric',
                timeZone: WRAPPED_TIME_ZONE,
              })
            : ''}
          . Comparisons use the same period a year earlier.
        </p>
        <p>
          Trades count filled or partly filled orders on public mana markets by
          placement date. We exclude API orders and redemptions. Volume adds
          buys and sells. We count one trading day for each Pacific date with at
          least one qualifying trade. Your prediction streak is separate, and
          streak freezes keep it going on days you miss.
        </p>
        <p>
          YES and NO count buys, including individual answers. Underdogs use the
          probability recorded before the order. Long shots use the lowest price
          paid for a winning side on a profitable binary market that settled
          this year.
        </p>
        <p>
          First picks use your first buy of the year on each binary market
          resolved YES or NO that year. We compare the result to the quoted
          chance of your side before the order, even if you later sold. Orders
          without a recorded probability are excluded.
        </p>
        <p>
          Market results count whole positions on public markets resolved during
          the year, even if you traded earlier. Flat and cancelled markets drop
          out. Portfolio change uses the last available account snapshots at
          each boundary and includes open positions.
        </p>
        <p>
          For public binary markets that resolved YES or NO, we use the side
          where each trader held more shares at resolution. Allies took your
          side more often than they opposed you. Rivals did the reverse. We rank
          by the difference and require at least ten markets on the relevant
          side. Wins count correct sides, regardless of profit.
        </p>
        <p>
          League ranks compare scores across divisions for your highest scoring
          season that ended during the year. Tied scores and profits share rank.
          Audience, likes and follows reflect the last update. Bonuses count
          streak, unique trader and referral mana paid during the year.
        </p>
      </dialog>
    </div>
  )
}
