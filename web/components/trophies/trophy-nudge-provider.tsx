import Link from 'next/link'
import { useRouter } from 'next/router'
import {
  createContext,
  ReactNode,
  useContext,
  useEffect,
  useState,
} from 'react'
import toast from 'react-hot-toast'

import {
  TROPHY_DEFINITIONS,
  getClaimedMilestoneIds,
  getStarterStatCap,
  getTrophyClaimPrize,
  isStarterTrophy,
  selectTrophyUnlockToasts,
} from 'common/trophies'
import { useClaimableTrophies } from 'web/hooks/use-claimable-trophies'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import {
  TrophyPrizeContext,
  useTrophyPrizeSnapshot,
} from 'web/hooks/use-trophy-prize-account'
import { refreshUserTrophies } from 'web/hooks/use-user-trophies'
import { describePrize } from './trophy-prize-chip'

const NAV_FRESH_MS = 5 * 60_000
const BET_REFRESH_MS = 30_000
// A market page records its view as it loads; the API queues the write.
// If it lands later still, the next page change reads it.
const VIEW_RECORD_DELAY_MS = 5_000
// Unlock toasts wait until no modal is open, so they don't cover one the
// person is using (like the streak modal that opens after a bet) and they
// get the toast's full few seconds. The wait restarts if another modal opens
// within MODAL_SETTLE_MS of the last one closing.
const MODAL_SETTLE_MS = 1_000
const MODAL_POLL_MS = 250

export function TrophyNudgeProvider(props: { children: ReactNode }) {
  const { user, achievements, trophies, ready, loading } =
    useClaimableTrophies(NAV_FRESH_MS)
  const userId = user?.id
  const username = user?.username
  const lastBetTime = user?.lastBetTime ?? 0
  // Getting Started trophies with a milestone left to claim. Once every one is
  // claimed, there's nothing to read again for.
  const starterLeft = trophies?.starter
    ? TROPHY_DEFINITIONS.filter((d) => {
        if (!isStarterTrophy(d)) return false
        const ids = getClaimedMilestoneIds(trophies.claims, d.id)
        return d.milestones.some((m) => !ids.has(m.id))
      })
    : []
  const hasStarterStats = starterLeft.length > 0
  const snapshot = useTrophyPrizeSnapshot()
  const { account: prizeAccount, requestGrants, error: grantError } = snapshot
  const visible = useIsPageVisible()
  const { asPath } = useRouter()
  const [toastsQueued, setToastsQueued] = useState(0)
  const viewsPending =
    !!trophies?.starter &&
    starterLeft.some((d) => d.statKey === 'starterViews') &&
    trophies.starter.starterViews < getStarterStatCap('starterViews')

  useEffect(() => {
    if (!userId) {
      session = undefined
      return
    }
    if (session?.userId !== userId) {
      session = { userId, lastBetTime, nextRefreshAt: 0 }
      return
    }
    const current = session
    // An in-flight read can predate this bet. Wait for it to settle before
    // taking a new snapshot, including when starter eligibility is still loading.
    if (lastBetTime <= current.lastBetTime || loading) return
    // Only the Getting Started stats are read again after a bet. The other
    // ladders' stats are slow to compute for big accounts, so their unlock
    // toasts wait for the next read in NAV_FRESH_MS (Tod, 17 Dec).
    if (!hasStarterStats) return
    const refresh = () => {
      current.lastBetTime = lastBetTime
      current.nextRefreshAt = Date.now() + BET_REFRESH_MS
      void refreshUserTrophies(userId)
    }
    const delay = current.nextRefreshAt - Date.now()
    if (delay <= 0) {
      refresh()
      return
    }
    // Only advance lastBetTime when the refresh runs, so a newer bet or a
    // navigation can reschedule the trailing read at the same deadline.
    const timer = setTimeout(refresh, delay)
    return () => clearTimeout(timer)
  }, [userId, lastBetTime, loading, hasStarterStats])

  // Opening markets counts for Markets Viewed, and no bet follows to trigger
  // a read. So while a Markets Viewed milestone is left, read the Getting
  // Started stats again shortly after each page change, at most every 30 s.
  // A change inside those 30 s waits for the end of them rather than being
  // dropped, so the last market opened still shows its toast.
  useEffect(() => {
    if (!userId || !viewsPending || session?.userId !== userId) return
    const current = session
    const delay = Math.max(
      VIEW_RECORD_DELAY_MS,
      (current.nextViewRefreshAt ?? 0) - Date.now()
    )
    const timer = setTimeout(() => {
      current.nextViewRefreshAt = Date.now() + BET_REFRESH_MS
      void refreshUserTrophies(userId)
    }, delay)
    return () => clearTimeout(timer)
  }, [userId, viewsPending, asPath])

  useEffect(() => {
    if (
      !userId ||
      !username ||
      !trophies ||
      !achievements ||
      session?.userId !== userId
    )
      return
    const seen = session.seen ?? new Set<string>()
    for (const { trophyId, milestoneId } of trophies.claims) {
      seen.add(`${trophyId}/${milestoneId}`)
    }
    if (!session.seen) {
      // Both stores have loaded. Historical unlocks only establish the baseline.
      for (const { definition, milestone } of ready) {
        seen.add(`${definition.id}/${milestone.id}`)
      }
      session.seen = seen
      return
    }
    if (!visible || document.visibilityState !== 'visible') return

    const storageKey = `trophy-toasts-${userId}`
    const stored = readToastKeys(storageKey)
    for (const key of stored) seen.add(key)
    const { milestones, moreCount, newKeys } = selectTrophyUnlockToasts(
      ready,
      seen
    )
    if (!newKeys.length) return
    // Don't consume the toast while the grant view is loading. A failed
    // read still allows the unlock and any non-membership prizes to show.
    const prizes = milestones.map(
      ({ definition, milestone }) =>
        prizeAccount &&
        getTrophyClaimPrize(
          definition,
          milestone,
          trophies.rewarded,
          prizeAccount
        )
    )
    if (
      prizeAccount?.grantsLoading &&
      !grantError &&
      prizes.some((p) => p?.membership.length)
    ) {
      requestGrants()
      return
    }
    for (const key of newKeys) seen.add(key)
    try {
      localStorage.setItem(storageKey, JSON.stringify([...stored, ...newKeys]))
    } catch {
      // The session still remembers these milestones if storage is unavailable.
    }

    const messages: string[] = []
    for (const [index, { milestone }] of milestones.entries()) {
      const total = prizes[index]
      const prize = total ? describePrize(total, prizeAccount).parts : []
      const claim = prize.length ? `claim ${prize.join(' + ')}` : 'claim trophy'
      messages.push(
        `${milestone.emoji} Trophy unlocked: ${milestone.name} · ${claim}`
      )
    }
    if (moreCount) {
      messages.push(
        `${moreCount} more ${
          moreCount === 1 ? 'trophy' : 'trophies'
        } ready to claim`
      )
    }
    session.pendingToasts = [...(session.pendingToasts ?? []), ...messages]
    setToastsQueued((n) => n + 1)
  }, [
    userId,
    username,
    trophies,
    achievements,
    ready,
    prizeAccount,
    visible,
    requestGrants,
    grantError,
  ])

  // Show queued toasts once no modal has been open for MODAL_SETTLE_MS. The
  // queue lives in the session, so a page change keeps it.
  useEffect(() => {
    if (!userId || !username || session?.userId !== userId) return
    const current = session
    if (!current.pendingToasts?.length) return
    let clearSince: number | undefined
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || isModalOpen()) {
        clearSince = undefined
        return
      }
      clearSince ??= Date.now()
      if (Date.now() - clearSince < MODAL_SETTLE_MS) return
      clearInterval(timer)
      const messages = current.pendingToasts ?? []
      current.pendingToasts = []
      for (const message of messages) showTrophyToast(message, username)
    }, MODAL_POLL_MS)
    return () => clearInterval(timer)
  }, [userId, username, toastsQueued])

  return (
    <TrophyPrizeContext.Provider value={snapshot}>
      <TrophyCountContext.Provider value={ready.length}>
        {props.children}
      </TrophyCountContext.Provider>
    </TrophyPrizeContext.Provider>
  )
}

const TrophyCountContext = createContext(0)
export const useNavTrophyCount = () => useContext(TrophyCountContext)

// Page remounts on navigation. Keep the toast baseline and bet refresh window
// for the current account across those remounts.
let session:
  | {
      userId: string
      lastBetTime: number
      nextRefreshAt: number
      nextViewRefreshAt?: number
      seen?: Set<string>
      pendingToasts?: string[]
    }
  | undefined

// Every Modal is a Headless UI dialog, which carries aria-modal while open.
function isModalOpen() {
  return !!document.querySelector('[aria-modal="true"]')
}

function showTrophyToast(message: string, username: string) {
  toast((t) => (
    <Link
      href={`/${username}?tab=trophies`}
      onClick={() => toast.dismiss(t.id)}
      className="font-medium hover:underline"
    >
      {message}
    </Link>
  ))
}

function readToastKeys(storageKey: string): string[] {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    if (Array.isArray(keys))
      return keys.filter((key) => typeof key === 'string')
  } catch {
    // Use the session's seen set when the stored list cannot be read.
  }
  return []
}
