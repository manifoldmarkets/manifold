import { useEffect, useReducer } from 'react'
import { clearAPIGetterCache } from 'client-common/hooks/use-api-getter'
import { getMidnightPacific } from 'common/loans'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useIsPageVisible } from 'web/hooks/use-page-visible'

// When each user claimed in this tab. Not in the component's state, so that
// looking at another page meanwhile neither forgets a claim nor keeps one that
// failed.
const claimTimeByUserId: Record<string, number | undefined> = {}

// The start of the loan day on which each user's loan was last read.
const readOnDayByUserId: Record<string, number | undefined> = {}

// There is a new free loan every day. An answer is kept until then, and read
// again the first time after that this is mounted or the page is shown.
export const useDailyFreeLoan = (userId: string) => {
  const isVisible = useIsPageVisible()
  // Runs before the getter's own effect, which then asks the server once.
  useEffect(() => {
    const today = getMidnightPacific().getTime()
    if (!isVisible || readOnDayByUserId[userId] === today) return
    readOnDayByUserId[userId] = today
    clearAPIGetterCache('get-free-loan-available')
  }, [isVisible, userId])
  const { data, loading, refreshFresh } = useAPIGetter(
    'get-free-loan-available',
    { userId },
    undefined,
    undefined,
    isVisible
  )

  // A claim holds until the loan day ends, even if the server's answer from
  // before it arrives late.
  const justClaimed =
    (claimTimeByUserId[userId] ?? 0) >= getMidnightPacific().getTime()
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const setJustClaimed = (claimed: boolean) => {
    claimTimeByUserId[userId] = claimed ? Date.now() : undefined
    redraw()
  }

  return { data, loading, refreshFresh, justClaimed, setJustClaimed }
}
