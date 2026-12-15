import Link from 'next/link'

import { HOME_CARDS_PER_TAB } from 'common/home/home-config'
import { HomeTab, HomePayload } from 'common/home/home-types'
import { GridCard } from './grid-card'

export function MarketGrid({
  tab,
  contracts,
  builtTime,
}: {
  builtTime: number
  tab: HomeTab
  contracts: HomePayload['contracts']
}) {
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
        <Link href={browseHref(tab)} className={linkClass}>
          Browse all markets
        </Link>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {tab.contractIds.slice(0, HOME_CARDS_PER_TAB).map((id, index) => (
          <GridCard
            key={`${builtTime}-${id}`}
            contract={contracts[id]}
            tab={tab.key}
            rank={index + 1}
          />
        ))}
      </div>
    </section>
  )
}

function browseHref({ key, hubHref }: HomeTab) {
  if (hubHref) return hubHref
  if (key === 'trending') return '/browse'
  const slug =
    key === 'tech-science'
      ? 'technology-default'
      : key === 'culture'
      ? 'culture-default'
      : key
  return { pathname: '/browse', query: { tf: slug } }
}
