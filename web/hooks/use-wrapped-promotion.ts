import { DAY_MS } from 'common/util/time'
import { useEffect, useState } from 'react'

export const WRAPPED_PROMOTION_YEAR = 2026
const start = Date.UTC(WRAPPED_PROMOTION_YEAR, 11, 19)
const end = start + 14 * DAY_MS

// Only the Home banner and More entry expire. Shared links stay available.
export function useWrappedPromotion() {
  const [active, setActive] = useState(false)
  useEffect(() => {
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
