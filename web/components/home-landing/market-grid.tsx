import Link from 'next/link'

import { HOME_CARDS_PER_TAB, HOME_TAB_GROUP_IDS } from 'common/home/home-config'
import { HomeTab, HomeTabKey } from 'common/home/home-types'
import { GridCard } from './grid-card'

export function MarketGrid({ tab }: { tab: HomeTab }) {
  const linkClass =
    'text-primary-700 hover:text-primary-800 text-sm font-medium hover:underline'
  return (
    <section
      id="home-markets"
      aria-labelledby="home-category"
      className="min-w-0"
    >
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="home-category" className="text-xl font-semibold">
          {tab.label}
        </h2>
        <div className="flex flex-wrap items-baseline gap-x-4">
          {tab.hubHref && (
            <Link href={tab.hubHref} className={linkClass}>
              {tab.key === 'politics' ? 'Elections' : tab.label} →
            </Link>
          )}
          <Link href={browseHref(tab.key)} className={linkClass}>
            Browse all markets
          </Link>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {tab.contracts.slice(0, HOME_CARDS_PER_TAB).map((contract, index) => (
          <GridCard
            key={contract.id}
            contract={contract}
            tab={tab.key}
            rank={index + 1}
          />
        ))}
      </div>
    </section>
  )
}

function browseHref(key: HomeTabKey) {
  if (key === 'trending') return '/browse'
  if (key === 'perpetuals') return '/browse?ct=PERP'
  return {
    pathname: '/browse',
    query: { gids: HOME_TAB_GROUP_IDS[key].join(',') },
  }
}
