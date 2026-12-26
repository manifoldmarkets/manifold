import { useEffect } from 'react'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useIsPageVisible } from 'web/hooks/use-page-visible'

// Puzzles change at midnight Pacific Time.
export const getTodayDateStringPT = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })

// Today's Predictle. API reads are kept for as long as the site stays open,
// which can be days in the app or a forgotten tab, so ask again when the
// reader comes back to a puzzle from an earlier day.
export const usePredictlePuzzle = () => {
  // Skips the browser's own cache, which keeps an answer for a minute: just
  // after midnight that could still be yesterday's puzzle.
  const {
    data,
    error,
    loading,
    refreshFresh: refresh,
  } = useAPIGetter('get-predictle-markets', {})
  const isPageVisible = useIsPageVisible()
  const isOld = () => !!data && data.dateString < getTodayDateStringPT()

  useEffect(() => {
    if (isPageVisible && isOld()) refresh()
  }, [isPageVisible, data?.dateString])

  return {
    // Not an old puzzle while today's is on its way.
    puzzle: loading && isOld() ? undefined : data,
    error,
    loading,
    refresh,
  }
}
