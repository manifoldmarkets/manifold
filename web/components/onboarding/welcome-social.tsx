import { useEffect, useRef, useState } from 'react'
import { LuBarChart3, LuMessagesSquare } from 'react-icons/lu'
import {
  WelcomeActivity,
  isWelcomeActivity,
  nextTrades,
  startingTrades,
} from 'common/welcome-activity'
import { welcome } from 'web/lib/welcome-rollout'
import { usePrefersReducedMotion } from 'web/hooks/use-prefers-reduced-motion'
import styles from './welcome-social.module.css'

const format = new Intl.NumberFormat('en-US')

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
            Math.max(10000, retryAt.current - Date.now())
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
function Cells({ markets, trades }: { markets: number; trades: number }) {
  return (
    <div className="bg-primary-500/5 divide-primary-500/20 grid grid-cols-2 divide-x rounded-2xl py-3 [@media(max-height:630px)]:py-2">
      {([markets, trades] as const).map((n, i) => {
        const Icon = i === 0 ? LuMessagesSquare : LuBarChart3
        return (
          <div className="flex min-w-0 flex-col gap-1 px-3 sm:px-4" key={i}>
            <span className="text-ink-700 flex items-center gap-1.5 text-xs font-medium">
              <Icon aria-hidden className="text-primary-600 h-4 w-4" />
              {i === 0 ? 'Markets created' : 'Trades'}
            </span>
            <span className="text-ink-1000 text-base tracking-tight min-[365px]:text-xl sm:text-2xl">
              <Count n={n} plus={i === 1} />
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

export function WelcomePitch({ active }: { active: boolean }) {
  const data = useActivity(active && welcome.counters)
  return (
    <>
      <div className="space-y-1.5">
        <h2 className={title}>Welcome to Manifold!</h2>
        <p className={sub}>
          A play-money prediction market, built by its users.
        </p>
      </div>
      {data ? (
        <LiveTotals activity={data} active={active} />
      ) : welcome.counters && data === undefined ? (
        <div
          className="bg-primary-500/5 h-[72px] rounded-2xl motion-safe:animate-pulse min-[365px]:h-[76px] sm:h-20 [@media(max-height:630px)]:!h-[64px]"
          role="status"
        >
          <span className="sr-only">Loading Manifold activity</span>
        </div>
      ) : null}
      <p className={sub}>{basic}</p>
    </>
  )
}
