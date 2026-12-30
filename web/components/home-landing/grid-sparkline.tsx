import { useEffect, useRef } from 'react'

import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { getBetPoints } from 'common/bets'
import { BinaryContract } from 'common/contract'
import { WEEK_MS } from 'common/util/time'
import { ProbSparkline } from 'web/components/browse-v2/prob-sparkline'

export function GridSparkline({ contract }: { contract: BinaryContract }) {
  const slot = useRef<HTMLDivElement>(null)
  // ProbSparkline waits for visibility. Warm its seven-day cache before
  // mounting it so it never issues a second request or shows a placeholder.
  const [points, setPoints] = usePersistentInMemoryState<
    { x: number; y: number }[] | undefined
  >(undefined, `browse-v2-spark-${contract.id}`)

  useEffect(() => {
    if (!slot.current || points) return
    let cancelled = false
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        observer.disconnect()
        getBetPoints(contract.id, {
          limit: 400,
          filterRedemptions: true,
          afterTime: Math.max(contract.createdTime, Date.now() - WEEK_MS),
        })
          .then((data) => {
            if (!cancelled) setPoints(data.map(({ x, y }) => ({ x, y })))
          })
          .catch(() => {
            // Leave the slot empty if price history is unavailable.
          })
      },
      { rootMargin: '300px 0px' }
    )
    observer.observe(slot.current)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [contract.id, contract.createdTime, points])

  return (
    <div ref={slot} className="hidden h-8 sm:block">
      {points && <ProbSparkline contract={contract} className="!h-8" />}
    </div>
  )
}
