import { sortBy } from 'lodash'
import { useEffect } from 'react'

import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { HOME_CACHE_MS, HOME_FEATURED_COUNT } from 'common/home/home-config'
import { HomeTabKey } from 'common/home/home-types'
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
import { MarketGrid } from './market-grid'

export function HomeLanding(props: {
  trackEvents: boolean
  fallback: JSX.Element
}) {
  const { data, error, refresh } = useAPIGetter('get-home', {})
  const [selected, setSelected] = usePersistentInMemoryState<HomeTabKey>(
    'trending',
    'home-landing-tab'
  )
  useSaveReferral(useUser())

  // The in-memory getter can outlive the server's cached selection on Back.
  useEffect(() => {
    if (data && Date.now() - data.builtTime > HOME_CACHE_MS) void refresh()
  }, [])

  if (error) return props.fallback
  if (!data) return <HomeSkeleton />

  const tabs = sortBy(data.tabs, (tab) => tab.key !== 'trending')
  const active = tabs.find((tab) => tab.key === selected) ?? tabs[0]
  const featured = data.featured.slice(0, HOME_FEATURED_COUNT)
  return (
    <HomeTracking.Provider value={props.trackEvents}>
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
              key={featured.map((market) => market.contract.id).join(',')}
              markets={featured}
            />
          )}
          <LiveNow movers={data.movers} />
        </div>
        {active && (
          <div className="flex min-w-0 flex-col gap-3">
            <HomeTabs tabs={tabs} active={active.key} onSelect={setSelected} />
            <MarketGrid tab={active} />
          </div>
        )}
        <section className="border-ink-200 bg-canvas-50 rounded-xl border p-5 sm:p-6">
          <h2 className="text-lg font-semibold">How Manifold works</h2>
          <p className="text-ink-700 mt-2 max-w-3xl leading-relaxed">
            Pick an outcome and bet with mana, our play money. If you're right,
            you earn more mana. The percentages change as people bet.
          </p>
        </section>
      </Page>
    </HomeTracking.Provider>
  )
}
