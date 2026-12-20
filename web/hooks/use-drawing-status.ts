import { useEffect, useReducer } from 'react'
import { MINUTE_MS, WEEK_MS } from 'common/util/time'

export type DrawingStatus = 'live' | 'ended' | 'archived'

function getDrawingStatus(
  closeTime: number | undefined,
  now: number
): DrawingStatus | undefined {
  if (closeTime === undefined || !Number.isFinite(closeTime)) return undefined
  if (now < closeTime) return 'live'
  return now < closeTime + WEEK_MS ? 'ended' : 'archived'
}

// Keep an open tab up to date. Once entries close, only the seven-day
// boundary needs a timer.
export function useDrawingStatus(closeTime: number | undefined) {
  const [, tick] = useReducer((n: number) => n + 1, 0)
  const now = Date.now()
  const status = getDrawingStatus(closeTime, now)
  useEffect(() => {
    if (closeTime === undefined || !status || status === 'archived') return
    const next =
      status === 'live'
        ? Math.min(now + MINUTE_MS, closeTime)
        : closeTime + WEEK_MS
    const timer = setTimeout(tick, next - Date.now())
    return () => clearTimeout(timer)
  }, [closeTime, now, status])
  return { status, now }
}
