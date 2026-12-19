import { useEffect, useState } from 'react'

import { DAY_MS } from 'common/util/time'

export const WRAPPED_PROMOTION_YEAR = 2026
// Leave unset until Tod has verified the backfill and chosen a launch date.
// Set NEXT_PUBLIC_WRAPPED_START to a UTC ISO date at web build time.
const start = Date.parse(process.env.NEXT_PUBLIC_WRAPPED_START ?? '')
const end = start + 14 * DAY_MS

// Only the Home banner and More entry expire. Shared links stay available.
export function useWrappedPromotion() {
  const [active, setActive] = useState(false)
  useEffect(() => {
    if (!Number.isFinite(start)) return
    let timer: ReturnType<typeof setTimeout>
    const update = () => {
      const now = Date.now()
      setActive(start <= now && now < end)
      if (now >= end) return
      const next = now < start ? start : end
      timer = setTimeout(update, Math.min(next - now, 14 * DAY_MS))
    }
    update()
    return () => clearTimeout(timer)
  }, [])
  return active
}
