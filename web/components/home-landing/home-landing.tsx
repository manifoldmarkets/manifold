import { clamp, sortBy } from 'lodash'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import { useAPIGetterWithCall } from 'client-common/hooks/use-api-getter'
import { useEvent } from 'client-common/hooks/use-event'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import type { apiWithoutAuth } from 'client-common/lib/api'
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
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { Featured } from './featured'
import { HomeSearch } from './home-search'
import { HomeSkeleton } from './home-skeleton'
import { HomeTabs } from './home-tabs'
import { HomeTracking } from './home-tracking'
import { LiveNow } from './live-now'
import { HideHomeMarket, HomeBuildTime } from './use-home-contract'
import { MarketGrid } from './market-grid'

const REBUILD_RETRY_MS = 15_000
const MAX_REBUILD_RETRIES = 3

type StampedHomeResponse = HomeResponse & {
  receivedAt: number
  receivedMono: number
}

// The newest build received, which a request can deliver after Home unmounts.
let latest: StampedHomeResponse | undefined
const listeners = new Set<() => void>()
const subscribeLatest = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
const getLatest = () => latest
const getNoLatest = () => undefined

const homeApi: apiWithoutAuth<'get-home'> = async (path, params, options) => {
  if (latest && options?.cache !== 'no-store') return latest
  const response = await api(path, params, options)
  if (latest && response.builtTime <= latest.builtTime) return latest

  latest = {
    ...response,
    receivedAt: Date.now(),
    receivedMono: performance.now(),
  }
  listeners.forEach((listener) => listener())
  return latest
}

function hasReceipt(data: HomeResponse): data is StampedHomeResponse {
  return (
    'receivedAt' in data &&
    Number.isFinite(data.receivedAt) &&
    'receivedMono' in data &&
    Number.isFinite(data.receivedMono)
  )
}

function createAgeReader(data: HomeResponse) {
  const { receivedAt, receivedMono } = hasReceipt(data)
    ? data
    : { receivedAt: Date.now(), receivedMono: performance.now() }
  const ageMs = Number.isFinite(data.ageMs)
    ? clamp(data.ageMs, 0, HOME_MAX_AGE_MS)
    : 0
  // Wall time covers sleep and monotonic time covers clock rollbacks.
  const getAge = () =>
    Math.max(
      performance.now() - (receivedMono - ageMs),
      Date.now() - (receivedAt - ageMs),
      0
    )
  return { getAge, builtAt: receivedMono - ageMs }
}

function useHome() {
  const {
    data: cached,
    error,
    loading,
    refreshFresh,
  } = useAPIGetterWithCall('get-home', {}, homeApi)
  const newest = useSyncExternalStore(subscribeLatest, getLatest, getNoLatest)
  const data =
    newest && (!cached || newest.builtTime > cached.builtTime) ? newest : cached
  const build = useMemo(() => data && createAgeReader(data), [data?.builtTime])
  const getAge = build?.getAge
  const checkedMount = useRef(false)
  const lastExpiryAttempt = useRef(-Infinity)
  const retries = useRef(0)
  const [refreshes, setRefreshes] = useState(0)
  const refresh = useEvent(async () => {
    await refreshFresh()
    setRefreshes((count) => count + 1)
  })

  useEffect(() => {
    if (!getAge) return
    let timer: number

    const checkAge = () => {
      window.clearTimeout(timer)
      const now = performance.now()
      const age = getAge()
      if (age >= HOME_MAX_AGE_MS) {
        if (now - lastExpiryAttempt.current >= HOME_CACHE_MS) {
          lastExpiryAttempt.current = now
          void refresh()
        }
        timer = window.setTimeout(
          checkAge,
          HOME_CACHE_MS - (now - lastExpiryAttempt.current)
        )
      } else {
        timer = window.setTimeout(checkAge, HOME_MAX_AGE_MS - age)
      }
      return age
    }

    const age = checkAge()
    if (!checkedMount.current) {
      checkedMount.current = true
      if (age > HOME_CACHE_MS && age < HOME_MAX_AGE_MS) void refresh()
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') checkAge()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('online', checkAge)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('online', checkAge)
      window.clearTimeout(timer)
    }
  }, [getAge])

  // Different API instances can each serve a stale build while rebuilding.
  useEffect(() => {
    if (!refreshes || loading || error || !getAge) return
    if (retries.current >= MAX_REBUILD_RETRIES || getAge() <= HOME_CACHE_MS)
      return
    const timer = window.setTimeout(() => {
      retries.current++
      void refresh()
    }, REBUILD_RETRY_MS)
    return () => window.clearTimeout(timer)
  }, [refreshes, loading, error, getAge])

  return { data, error, builtAt: build?.builtAt }
}

export function HomeLanding(props: {
  enrollment?: HomeLandingAssignment['enrollment']
  fallback: JSX.Element
}) {
  const { data, error, builtAt } = useHome()
  const [selected, setSelected] = usePersistentInMemoryState<HomeTabKey>(
    'trending',
    'home-landing-tab'
  )
  useSaveReferral(useUser())

  const [hidden, setHidden] = useState(new Set<string>())
  const hide = useCallback((id: string) => {
    setHidden((ids) => (ids.has(id) ? ids : new Set(ids).add(id)))
  }, [])

  if (!data) return error ? props.fallback : <HomeSkeleton />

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
        <HomeBuildTime.Provider value={builtAt}>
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
                    Each percentage is how likely traders think it is. Pick a
                    side to bet.
                  </p>
                </div>
                <HomeSearch />
              </div>
            </header>
            <div className="grid min-w-0 gap-5 md:grid-cols-[1.2fr_1fr] md:[&>:only-child]:col-span-2">
              {featured.length > 0 && <Featured markets={featured} />}
              <LiveNow
                builtTime={data.builtTime}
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
                <MarketGrid tab={active} contracts={data.contracts} />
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
        </HomeBuildTime.Provider>
      </HideHomeMarket.Provider>
    </HomeTracking.Provider>
  )
}
