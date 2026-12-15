import { clamp, sortBy } from 'lodash'
import { useCallback, useEffect, useState } from 'react'

import { useEvent } from 'client-common/hooks/use-event'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import {
  HOME_CACHE_MS,
  HOME_FEATURED_COUNT,
  HOME_MAX_AGE_MS,
} from 'common/home/home-config'
import type { HomeLandingAssignment } from 'common/home/home-rollout'
import type { HomeResponse, HomeTabKey } from 'common/home/home-types'
import { Page } from 'web/components/layout/page'
import { ManifoldLogo } from 'web/components/nav/manifold-logo'
import { VerificationResultModal } from 'web/components/onboarding/verification-result-modal'
import { Welcome } from 'web/components/onboarding/welcome'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useUser } from 'web/hooks/use-user'
import { Featured } from './featured'
import { HomeSearch } from './home-search'
import { HomeSkeleton } from './home-skeleton'
import { HomeTabs } from './home-tabs'
import { HomeTracking } from './home-tracking'
import { LiveNow } from './live-now'
import { HideHomeMarket } from './use-home-contract'
import { MarketGrid } from './market-grid'

// Back restores a JSON copy, so only builtTime survives the trip.
const snapshotStarts = new Map<number, { wall: number; mono: number }>()
const refreshedBuilt = new Set<number>()
const expiryAttempts = new Map<number, number>()
const failedBuilt = new Set<number>()

function getSnapshotStart({ builtTime, ageMs }: HomeResponse) {
  const existing = snapshotStarts.get(builtTime)
  if (existing) return existing

  const age = Number.isFinite(ageMs) ? clamp(ageMs, 0, HOME_MAX_AGE_MS) : 0
  const start = { wall: Date.now() - age, mono: performance.now() - age }
  snapshotStarts.clear()
  refreshedBuilt.clear()
  expiryAttempts.clear()
  failedBuilt.clear()
  snapshotStarts.set(builtTime, start)
  return start
}

export function HomeLanding(props: {
  enrollment?: HomeLandingAssignment['enrollment']
  fallback: JSX.Element
}) {
  const { data, error, loading, refresh, refreshFresh } = useAPIGetter(
    'get-home',
    {}
  )
  const [selected, setSelected] = usePersistentInMemoryState<HomeTabKey>(
    'trending',
    'home-landing-tab'
  )
  useSaveReferral(useUser())

  const [hidden, setHidden] = useState(new Set<string>())
  const hide = useCallback((id: string) => {
    setHidden((ids) => (ids.has(id) ? ids : new Set(ids).add(id)))
  }, [])

  const refreshOnMount = useEvent(refresh)
  const refreshAtExpiry = useEvent(refreshFresh)
  const showBrowse =
    !!data &&
    (failedBuilt.has(data.builtTime) ||
      (!!error && !loading && expiryAttempts.has(data.builtTime)))
  useEffect(() => {
    if (!data) return
    const { builtTime } = data
    // Keep Browse in place until the getter recovers a new build on mount.
    if (showBrowse) {
      failedBuilt.add(builtTime)
      return
    }
    const { wall, mono } = getSnapshotStart(data)
    let timer: number | undefined
    const checkAge = (onMount = false) => {
      window.clearTimeout(timer)

      // The wall clock covers sleep, and the monotonic clock covers rollbacks.
      const now = performance.now()
      const age = Math.max(now - mono, Date.now() - wall, 0)
      if (age >= HOME_MAX_AGE_MS) {
        // The server may return this build while it rebuilds in the background.
        let lastAttempt = expiryAttempts.get(builtTime)
        if (lastAttempt === undefined || now - lastAttempt >= HOME_CACHE_MS) {
          lastAttempt = now
          expiryAttempts.set(builtTime, now)
          void refreshAtExpiry()
        }
        timer = window.setTimeout(checkAge, HOME_CACHE_MS - (now - lastAttempt))
        return
      }
      if (onMount && age > HOME_CACHE_MS && !refreshedBuilt.has(builtTime)) {
        refreshedBuilt.add(builtTime)
        void refreshOnMount()
      }
      timer = window.setTimeout(checkAge, HOME_MAX_AGE_MS - age)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') checkAge()
    }
    checkAge(true)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.clearTimeout(timer)
    }
  }, [data?.builtTime, showBrowse])

  if (!data) return error ? props.fallback : <HomeSkeleton />
  if (showBrowse) return props.fallback

  const visible = (id: string) => !!data.contracts[id] && !hidden.has(id)
  const tabs = sortBy(
    data.tabs
      .map((tab) => ({
        ...tab,
        contractIds: tab.contractIds.filter(visible),
      }))
      .filter((tab) => tab.contractIds.length),
    (tab) => tab.key !== 'trending'
  )
  const active = tabs.find((tab) => tab.key === selected) ?? tabs[0]
  const featured = data.featured
    .slice(0, HOME_FEATURED_COUNT)
    .filter(({ contractId }) => visible(contractId))
    .map(({ contractId, tradersToday }) => ({
      contract: data.contracts[contractId],
      tradersToday,
    }))
  return (
    <HomeTracking.Provider value={props.enrollment}>
      <HideHomeMarket.Provider value={hide}>
        <Page
          trackPageView={false}
          className="min-w-0 gap-6 px-3 py-4 sm:px-5 lg:col-span-10 lg:px-6"
        >
          <Welcome />
          <VerificationResultModal />
          <header className="flex min-w-0 flex-col gap-3">
            <div className="lg:hidden">
              <ManifoldLogo className="!px-0" />
            </div>
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between md:gap-6">
              <div>
                <h1 className="text-2xl font-semibold">
                  Bet on the future with play money
                </h1>
                <p className="text-ink-700 text-base">
                  Each percentage is how likely traders think it is. Pick a side
                  to bet.
                </p>
              </div>
              <HomeSearch />
            </div>
          </header>
          <div className="grid min-w-0 gap-5 md:grid-cols-[1.2fr_1fr] md:[&>:only-child]:col-span-2">
            {featured.length > 0 && (
              <Featured
                key={[
                  data.builtTime,
                  ...data.featured.map((market) => market.contractId),
                ].join(',')}
                markets={featured}
              />
            )}
            <LiveNow
              key={data.builtTime}
              movers={data.movers
                .filter(visible)
                .map((id) => data.contracts[id])}
            />
          </div>
          {active && (
            <div className="flex min-w-0 flex-col gap-3">
              <HomeTabs
                tabs={tabs}
                active={active.key}
                onSelect={setSelected}
              />
              <MarketGrid
                key={data.builtTime}
                tab={active}
                contracts={data.contracts}
              />
            </div>
          )}
          <section className="border-ink-200 bg-canvas-50 rounded-xl border p-5 sm:p-6">
            <h2 className="text-lg font-semibold">How Manifold works</h2>
            <p className="text-ink-700 mt-2 max-w-3xl leading-relaxed">
              Pick an outcome and bet with mana, our play money. If you're
              right, you earn more mana. The percentages change as people bet.
            </p>
          </section>
        </Page>
      </HideHomeMarket.Provider>
    </HomeTracking.Provider>
  )
}
