import { Period, getCutoff } from 'common/period'
import { PortfolioSnapshot } from 'web/lib/supabase/portfolio-history'
import { useEffect, useState } from 'react'
import { getCurrentPortfolio } from 'common/supabase/portfolio-metrics'
import { db } from 'web/lib/supabase/db'
import { useEvent } from 'client-common/hooks/use-event'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { api } from 'web/lib/api/api'

export type PeriodToSnapshots = {
  [time: number]: PortfolioSnapshot[]
}
export const usePortfolioHistory = (userId: string, period: Period) => {
  const cutoff = getCutoff(period)
  const [portfolioHistories, setPortfolioHistories] =
    usePersistentInMemoryState<PeriodToSnapshots>(
      {},
      `user-portfolio-history-${userId}`
    )

  const [failures, setFailures] = useState<{ [cutoff: number]: boolean }>({})

  const load = useEvent(() => {
    setFailures((prev) => ({ ...prev, [cutoff]: false }))
    api('get-user-portfolio-history', { userId, period })
      .then((portfolioHistory) => {
        setPortfolioHistories((prev) => ({
          ...prev,
          [cutoff]: portfolioHistory,
        }))
      })
      .catch((e) => {
        console.error('Failed to get portfolio history', e)
        setFailures((prev) => ({ ...prev, [cutoff]: true }))
      })
  })

  useEffect(() => {
    if (!portfolioHistories[cutoff]) load()
  }, [userId, setPortfolioHistories, cutoff])

  return {
    portfolioHistory: portfolioHistories[cutoff] as
      | PortfolioSnapshot[]
      | undefined,
    failed: !!failures[cutoff],
    retry: load,
  }
}

export const useCurrentPortfolio = (userId: string | null | undefined) => {
  const [portfolio, setPortfolio] = usePersistentInMemoryState<
    PortfolioSnapshot | null | undefined
  >(undefined, `current-portfolio-${userId}`)

  useEffect(() => {
    if (userId) {
      getCurrentPortfolio(userId, db).then(setPortfolio)
    }
  }, [userId])

  return portfolio
}
