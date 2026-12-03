import { safeJsonParse } from 'common/util/json'
import { DAY_MS } from 'common/util/time'
import { useEffect, useState } from 'react'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'

// When the job board's roles last changed. Bump it when roles are added to
// /jobs: Jobs then moves out of "More" into the main sidebar with a NEW badge
// for each visitor, until they open /jobs, and goes back under "More" after
// that. Set it to when the new roles go live, no earlier: opening /jobs
// before then dismisses the badge for roles the visitor hasn't seen.
export const JOBS_BOARD_UPDATED_TIME = Date.parse('2026-12-03T00:00:00Z')

// The badge also stops this long after the update, for visitors who never
// open /jobs, so Jobs doesn't stay in the main sidebar indefinitely.
export const JOBS_NEW_BADGE_DAYS = 14

const JOBS_NEW_BADGE_END_TIME =
  JOBS_BOARD_UPDATED_TIME + JOBS_NEW_BADGE_DAYS * DAY_MS

// setTimeout's longest delay; longer waits are re-armed in steps.
const MAX_TIMEOUT_MS = 2 ** 31 - 1

const LAST_VISIT_KEY = 'jobs-board-last-visit'

// Only the board itself: /jobs/<slug> can be a market, not a jobs page.
export const isJobsPage = (path: string | undefined) =>
  path === '/jobs' || path === '/jobs/'

// True while this browser hasn't opened /jobs since the board last changed.
// Stored per browser, not per account, so it works signed out too. False
// until local storage has been read, so it never flashes on for someone who
// has already seen the board.
export function useJobsNewBadge(currentPage: string | undefined) {
  const [lastVisit, setLastVisit, ready] = usePersistentLocalState<number>(
    0,
    LAST_VISIT_KEY
  )
  // A visit recorded by another tab. Kept in memory only: writing it back to
  // storage would fire storage events in the other tabs again.
  const [otherTabVisit, setOtherTabVisit] = useState(0)
  const onJobsPage = isJobsPage(currentPage)

  useEffect(() => {
    if (ready && onJobsPage) setLastVisit(Date.now())
  }, [ready, onJobsPage])

  // Opening /jobs in another tab clears the badge here too.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== LAST_VISIT_KEY) return
      const visit = safeJsonParse(e.newValue)
      if (typeof visit === 'number')
        setOtherTabVisit((prev) => Math.max(prev, visit))
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // Re-render when the badge window opens or closes, so a tab left open
  // across either time updates without waiting for something else to render.
  // The next boundary comes from this render's clock: if it has passed by the
  // time the effect runs, the timer fires at once.
  const now = Date.now()
  const nextBoundary = [JOBS_BOARD_UPDATED_TIME, JOBS_NEW_BADGE_END_TIME].find(
    (time) => time > now
  )
  const [windowTick, setWindowTick] = useState(0)
  useEffect(() => {
    if (nextBoundary === undefined) return
    const timer = setTimeout(
      () => setWindowTick((tick) => tick + 1),
      Math.min(Math.max(nextBoundary - Date.now(), 0), MAX_TIMEOUT_MS)
    )
    return () => clearTimeout(timer)
  }, [nextBoundary, windowTick])

  if (!ready || onJobsPage) return false
  return (
    Math.max(lastVisit, otherTabVisit) < JOBS_BOARD_UPDATED_TIME &&
    now >= JOBS_BOARD_UPDATED_TIME &&
    now < JOBS_NEW_BADGE_END_TIME
  )
}
