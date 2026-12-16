import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import { LuActivity, LuBarChart3, LuMessagesSquare } from 'react-icons/lu'
import {
  WelcomeActivity,
  WelcomeDay,
  isWelcomeActivity,
  nextTrades,
  startingTrades,
} from 'common/welcome-activity'
import { usePrefersReducedMotion } from 'web/hooks/use-prefers-reduced-motion'
import styles from './welcome-social.module.css'

const format = new Intl.NumberFormat('en-US')
const date = (day: string) =>
  new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })

// Only poll while comparing copy or viewing an intro with data. A failed or
// malformed response must never block the name field or show imagined activity.
function useActivity(enabled: boolean) {
  const [activity, setActivity] = useState<WelcomeActivity | null>()
  const retryAt = useRef(0)
  useEffect(() => {
    if (!enabled) return
    let timeout: number | undefined
    let request: AbortController | undefined
    let closed = false
    const update = async () => {
      if (closed || document.hidden || request) return
      if (retryAt.current === Infinity) return
      const remaining = retryAt.current - Date.now()
      if (remaining > 0) {
        timeout = window.setTimeout(update, remaining)
        return
      }
      const controller = new AbortController()
      const deadline = window.setTimeout(() => controller.abort(), 15000)
      request = controller
      try {
        const response = await fetch('/api/welcome/activity', {
          signal: controller.signal,
          credentials: 'omit',
          cache: 'no-store',
        })
        if (closed) return
        if (response.status === 404) {
          retryAt.current = Infinity
          setActivity(null)
          return
        }
        if (!response.ok) throw new Error('Activity unavailable')
        const data: unknown = await response.json()
        if (!isWelcomeActivity(data)) throw new Error('Invalid totals')
        if (!closed) setActivity(data)
      } catch {
        if (!closed) {
          retryAt.current = Date.now() + 60_000
          setActivity(null)
        }
      } finally {
        window.clearTimeout(deadline)
        request = undefined
        if (!closed && !document.hidden && retryAt.current !== Infinity)
          timeout = window.setTimeout(
            update,
            Math.max(7000, retryAt.current - Date.now())
          )
      }
    }
    const visibility = () => {
      window.clearTimeout(timeout)
      if (!document.hidden) void update()
    }
    document.addEventListener('visibilitychange', visibility)
    void update()
    return () => {
      closed = true
      window.clearTimeout(timeout)
      request?.abort()
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [enabled])
  return activity
}

// Only changed digits animate.
function Count({ n, plus = false }: { n: number; plus?: boolean }) {
  const value = format.format(n) + (plus ? '+' : '')
  return (
    <span className="inline-block whitespace-nowrap font-semibold tabular-nums">
      <span className="sr-only">
        {plus ? 'At least ' : ''}
        {format.format(n)}
      </span>
      <span aria-hidden>
        {Array.from(value, (digit, i) => (
          <span key={String(value.length - i) + digit} className={styles.digit}>
            {digit}
          </span>
        ))}
      </span>
    </span>
  )
}

const title = 'text-ink-1000 text-2xl font-semibold tracking-tight'
const sub =
  'text-ink-800 [text-wrap:balance] [@media(max-height:630px)]:text-sm'
const basic = 'Bet on anything with mana, or create your own markets.'
const full =
  'Bet on anything with mana, our play-money currency. Or create your own markets!'
const standard = 'The largest play-money prediction market.'
const world = 'The world’s largest play-money prediction market.'
const heading = 'Welcome to Manifold!'

function Cells({
  markets,
  trades,
  daily = false,
}: {
  markets: number
  trades: number
  daily?: boolean
}) {
  return (
    <div className="bg-primary-500/5 divide-primary-500/20 grid grid-cols-2 divide-x rounded-2xl py-3 [@media(max-height:630px)]:py-2">
      {([markets, trades] as const).map((n, i) => {
        const Icon = i === 0 ? LuMessagesSquare : LuBarChart3
        return (
          <div className="flex min-w-0 flex-col gap-1 px-3 sm:px-4" key={i}>
            <span className="text-ink-700 flex items-center gap-1.5 text-xs font-medium">
              <Icon aria-hidden className="text-primary-600 h-4 w-4" />
              {i === 0
                ? daily
                  ? 'New markets'
                  : 'Markets created'
                : daily
                ? 'Public trades'
                : 'Trades'}
            </span>
            <span className="text-ink-1000 text-base tracking-tight min-[365px]:text-xl sm:text-2xl">
              <Count n={n} plus={!daily && i === 1} />
            </span>
          </div>
        )
      })}
    </div>
  )
}

function LiveTotals({
  activity,
  active,
}: {
  activity: WelcomeActivity
  active: boolean
}) {
  const reduced = usePrefersReducedMotion()
  const { markets, trades } = activity.total
  const [shown, setShown] = useState(() => startingTrades(activity))
  useEffect(() => {
    if (!active || reduced || shown >= trades) {
      if (shown !== trades) setShown(trades)
      return
    }
    const timer = window.setTimeout(
      () => setShown(nextTrades(shown, trades)),
      1050
    )
    return () => window.clearTimeout(timer)
  }, [active, reduced, shown, trades])
  return (
    <Cells
      markets={markets}
      trades={reduced ? trades : Math.min(shown, trades)}
    />
  )
}

function Week({ days }: { days: WelcomeDay[] }) {
  const peak = Math.max(...days.map((d) => d.trades), 1)
  return (
    <div
      className="flex items-end gap-1.5"
      aria-label="Daily trades"
      role="list"
    >
      {days.map((d) => (
        <div
          key={d.day}
          role="listitem"
          className="flex flex-1 flex-col items-center gap-1"
          title={date(d.day) + ' · ' + format.format(d.trades) + ' trades'}
        >
          <span className="sr-only">
            {date(d.day)} · {format.format(d.trades)} trades
          </span>
          <div
            className={clsx(
              'w-full rounded-t-md',
              d.trades === peak ? 'bg-primary-600' : 'bg-primary-500/40'
            )}
            style={{ height: Math.round((50 * d.trades) / peak) }}
          />
          <div aria-hidden className="text-ink-600 text-xs">
            {Number(d.day.slice(-2))}
          </div>
        </div>
      ))}
    </div>
  )
}

export function WelcomePitch({
  variant,
  active,
  review,
}: {
  variant: number
  active: boolean
  review: boolean
}) {
  const data = useActivity(active && (variant > 1 || review))
  const welcome = <h2 className={title}>{heading}</h2>
  const intro = (text: string) => (
    <div className="space-y-1.5">
      {welcome}
      <p className={sub}>{text}</p>
    </div>
  )
  const note = <p className={sub}>{basic}</p>
  if (variant === 3)
    return (
      <>
        {intro('A play-money prediction market, built by its users.')}
        {data ? (
          <LiveTotals activity={data} active={active} />
        ) : data === undefined ? (
          <div
            className="bg-primary-500/5 h-[72px] rounded-2xl motion-safe:animate-pulse min-[365px]:h-[76px] sm:h-20 [@media(max-height:630px)]:!h-[64px]"
            role="status"
          >
            <span className="sr-only">Loading Manifold activity</span>
          </div>
        ) : null}
        {note}
      </>
    )
  if (variant !== 1 && data === undefined)
    return (
      <>
        {welcome}
        <div className="space-y-2 py-1" role="status">
          <span className="sr-only">Loading Manifold activity</span>
          <div className="bg-ink-100 h-4 w-5/6 rounded motion-safe:animate-pulse" />
          <div className="bg-ink-100 h-4 w-3/5 rounded motion-safe:animate-pulse" />
        </div>
        {note}
      </>
    )
  if (variant === 1 || !data)
    return (
      <>
        {intro(standard)}
        {note}
        {review && variant !== 1 && (
          <p role="status" className="text-ink-600 text-sm">
            Activity is temporarily unavailable. Showing version 01.
          </p>
        )}
      </>
    )
  const { total, today, week } = data
  const trades = <Count n={total.trades} plus />
  const markets = <Count n={total.markets} />
  const weekTrades = week.reduce((n, d) => n + d.trades, 0)
  const weekMarkets = week.reduce((n, d) => n + d.markets, 0)
  const windowLabel = date(week[0].day) + ' – ' + date(week[6].day)
  const todayLabel = (
    <span className="text-ink-600 inline-flex items-center gap-1.5 text-xs font-medium">
      <LuActivity aria-hidden className="h-4 w-4 text-teal-600" /> Today ·
      Pacific time
    </span>
  )
  switch (variant) {
    case 2:
      return (
        <>
          <div className="space-y-1.5">
            {welcome}
            <p className={sub}>{world}</p>
            <p className="text-ink-900">
              {markets} markets and {trades} trades.
            </p>
          </div>
          <p className={sub}>{full}</p>
        </>
      )
    case 4:
      return (
        <>
          {welcome}
          <div className="space-y-1">
            <p className="text-primary-700 text-4xl tracking-tight">{trades}</p>
            <p className={sub}>trades across {markets} markets.</p>
          </div>
          <p className={sub}>
            Make your first prediction with mana, the play money we use on
            Manifold.
          </p>
        </>
      )
    case 5:
      return (
        <>
          {intro('What’s happening today?')}
          <div className="space-y-1.5">
            {todayLabel}
            <Cells {...today} daily />
          </div>
          <p className={sub}>{full}</p>
        </>
      )
    case 6:
      return (
        <>
          {welcome}
          <div className="border-ink-200 space-y-2 rounded-2xl border p-3 [@media(max-height:630px)]:py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <p className="text-ink-1000 text-lg">
                <Count n={weekTrades} /> trades
              </p>
              <p className="text-ink-600 text-xs">{windowLabel}</p>
            </div>
            <Week days={week} />
          </div>
          <p className={sub}>
            Use mana to bet on questions you care about. It’s play money, and
            you can create markets too.
          </p>
        </>
      )
    case 7:
      return (
        <>
          {intro('What question would you put to the crowd?')}
          <p className="border-primary-500 text-ink-900 border-l-[3px] pl-3 text-lg leading-snug">
            The community has created{' '}
            <span className="text-primary-700">{markets} markets</span> on
            Manifold.
          </p>
          <p className={sub}>
            Create your own or bet on someone else’s with mana, our play-money
            currency.
          </p>
        </>
      )
    case 8:
      return (
        <>
          {welcome}
          <div className="space-y-1">
            <p className="text-ink-900 text-lg leading-snug">
              An average of{' '}
              <span className="text-primary-700">
                <Count n={Math.round(weekTrades / 7)} /> trades
              </span>{' '}
              a day.
            </p>
            <p className="text-ink-600 text-sm">
              <Count n={weekMarkets} /> markets created · {windowLabel}
            </p>
          </div>
          <p className={sub}>{full}</p>
        </>
      )
    case 9:
      return (
        <>
          {intro('A play-money market for your predictions.')}
          <div className="divide-ink-100 border-ink-100 divide-y border-y text-sm">
            <div className="text-ink-600 grid grid-cols-3 py-1.5 text-xs">
              <span>Activity</span>
              <span className="text-right">All time</span>
              <span className="text-right">Today (PT)</span>
            </div>
            {(['markets', 'trades'] as const).map((k) => (
              <div key={k} className="grid grid-cols-3 items-center py-2">
                <span className="capitalize">{k}</span>
                <span className="text-right">
                  <Count n={total[k]} plus={k === 'trades'} />
                </span>
                <span className="text-right text-teal-700">
                  <Count n={today[k]} plus={k === 'trades'} />
                </span>
              </div>
            ))}
          </div>
          {note}
        </>
      )
    case 10:
      return (
        <>
          {intro(standard)}
          {note}
          <p className="text-ink-700 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
            <LuActivity aria-hidden className="text-primary-600 h-4 w-4" />
            <span>{markets} markets</span> · <span>{trades} trades</span>
          </p>
        </>
      )
    default:
      return (
        <>
          {intro(standard)}
          {note}
        </>
      )
  }
}
