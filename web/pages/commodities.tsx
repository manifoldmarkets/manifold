import { SearchIcon, TrendingUpIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { keyBy } from 'lodash'
import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'

import { useEvent } from 'client-common/hooks/use-event'
import { formatAiOdds } from 'common/ai-hub'
import {
  COMMODITIES_PATH,
  CommoditiesData,
  CommodityMarket,
  commoditySeries,
  weeklyMovers,
} from 'common/commodities'
import { MINUTE_MS } from 'common/util/time'
import { CommodityDialog } from 'web/components/commodities/commodity-dialog'
import { PriceGrid } from 'web/components/commodities/price-grid'
import { Page } from 'web/components/layout/page'
import { SEO } from 'web/components/SEO'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { track } from 'web/lib/service/analytics'

export default function CommoditiesPage() {
  // Keep the market list out of the initial Next.js page data.
  const { data, error, refresh } = useAPIGetter('get-commodities', {})
  const reload = useEvent(refresh)
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void reload()
    }, 2 * MINUTE_MS)
    return () => clearInterval(timer)
  }, [reload])
  return (
    <Page trackPageView="commodities" className="min-w-0 lg:col-span-10">
      <SEO
        title="Commodities"
        description="Compare odds across prices and dates for metals, minerals, oil and gas. See this week’s biggest moves and bet on each market."
        url={COMMODITIES_PATH}
      />
      <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-5 px-3 py-5 sm:px-5">
        <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h1 className="text-3xl font-bold tracking-tight">Commodities</h1>
          {data && (
            <span className="text-ink-600 text-sm">
              {data.markets.length} markets · Updated{' '}
              {new Date(data.asOf).toLocaleTimeString([], {
                hour: 'numeric',
                minute: '2-digit',
              })}
            </span>
          )}
        </header>
        {error && (
          <p role="status" className="text-ink-700">
            {data ? 'Couldn’t refresh prices.' : 'Couldn’t load commodities.'}{' '}
            <button
              className="text-primary-700 font-semibold"
              onClick={() => refresh()}
            >
              Try again
            </button>{' '}
            or{' '}
            <Link
              className="text-primary-700 underline"
              href="/topic/commodities"
            >
              browse the topic
            </Link>
            .
          </p>
        )}
        {data ? (
          <Dashboard data={data} />
        ) : (
          !error && <p role="status">Loading markets…</p>
        )}
      </div>
    </Page>
  )
}

type OpenMarket = (
  market: CommodityMarket,
  section: string,
  asOf?: string
) => void

function Dashboard({ data }: { data: CommoditiesData }) {
  const { markets, times } = data
  const [selection, select] = useState<{
    market: CommodityMarket
    asOf?: string
  }>()
  const series = useMemo(() => commoditySeries(markets), [markets])
  const movers = useMemo(() => weeklyMovers(markets), [markets])
  const byId = keyBy(markets, 'id')
  const trending = data.trending.map((id) => byId[id]).filter(Boolean)
  const open: OpenMarket = (market, section, asOf) => {
    track('click commodities market', { contractId: market.id, section, asOf })
    select({ market, asOf })
  }
  return (
    <>
      <nav
        aria-label="Commodities"
        className="text-primary-700 flex gap-5 text-sm font-semibold lg:hidden"
      >
        {series.length > 0 && <a href="#outlook">Outlook</a>}
        {movers.length > 0 && <a href="#moves">Biggest moves</a>}
        <a href="#markets">Search markets</a>
      </nav>
      <div id="outlook" className="grid min-w-0 gap-4 lg:grid-cols-5">
        {series.length > 0 && (
          <PriceGrid series={series} times={times} open={open} />
        )}
        {movers.length > 0 && (
          <section
            id="moves"
            className="bg-canvas-0 border-ink-200 min-w-0 rounded-xl border p-4 lg:col-span-2"
          >
            <h2 className="flex items-center gap-2 text-xl font-bold">
              <TrendingUpIcon className="text-primary-600 h-5 w-5" />
              Biggest moves
            </h2>
            <p className="text-ink-600 my-1 text-sm">
              Change in percentage points over 7 days
            </p>
            <div className="divide-ink-200 divide-y">
              {movers.slice(0, 7).map((m) => (
                <MarketRow
                  key={m.id}
                  market={m}
                  onClick={() => open(m, 'moves')}
                />
              ))}
            </div>
          </section>
        )}
      </div>
      <MarketList
        markets={markets}
        trending={trending}
        movers={movers}
        open={open}
      />
      {selection && (
        <CommodityDialog
          key={selection.market.id}
          {...selection}
          close={() => select(undefined)}
        />
      )}
    </>
  )
}

function MarketRow({
  market: m,
  onClick,
}: {
  market: CommodityMarket
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      className="hover:bg-canvas-50 focus-visible:ring-primary-500 flex w-full items-center justify-between gap-3 py-3 text-left text-sm focus-visible:ring-2"
    >
      <span className="min-w-0 break-words font-medium leading-snug">
        {m.question}
        <span className="text-ink-600 mt-1 block text-xs">
          {m.traders} {m.traders === 1 ? 'trader' : 'traders'}
        </span>
      </span>
      <span className="shrink-0 text-right tabular-nums">
        <span className="text-primary-700 block text-base font-bold">
          {m.prob === undefined ? 'View' : formatAiOdds(m.prob)}
        </span>
        {!!m.week && (
          <span
            className={clsx(
              'block text-xs font-semibold',
              m.week > 0 ? 'text-teal-700' : 'text-scarlet-700'
            )}
          >
            {m.week > 0 ? '+' : ''}
            {m.week} pp
          </span>
        )}
      </span>
    </button>
  )
}

function MarketList(props: {
  markets: CommodityMarket[]
  trending: CommodityMarket[]
  movers: CommodityMarket[]
  open: OpenMarket
}) {
  const { markets, trending, movers, open } = props
  const [tab, setTab] = useState('All markets')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(20)
  const choices = ['All markets', 'Biggest moves', 'Trending']
  const source =
    tab === choices[1] ? movers : tab === choices[2] ? trending : markets
  const terms = query.toLowerCase().trim().split(/\s+/)
  const matches = source.filter((m) =>
    terms.every((t) => m.question.toLowerCase().includes(t))
  )
  return (
    <section
      id="markets"
      className="bg-canvas-0 border-ink-200 min-w-0 rounded-xl border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {choices.map((t) => (
            <button
              className={clsx(
                'border-b-2 pb-1 text-sm font-semibold',
                tab === t
                  ? 'border-primary-500 text-primary-700'
                  : 'text-ink-600 border-transparent'
              )}
              aria-pressed={tab === t}
              key={t}
              onClick={() => {
                setTab(t)
                setLimit(20)
              }}
            >
              {t}
            </button>
          ))}
        </div>
        <label className="relative w-full sm:w-72">
          <SearchIcon className="text-ink-500 absolute left-3 top-2.5 h-5 w-5" />
          <input
            type="search"
            aria-label="Search questions"
            placeholder="Search questions"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setLimit(20)
            }}
            className="bg-canvas-50 border-ink-200 w-full rounded-lg border py-2 pl-10 pr-3"
          />
        </label>
      </div>
      <p className="text-ink-600 my-2 text-xs">
        {matches.length} {matches.length === 1 ? 'market' : 'markets'} ·{' '}
        {tab === choices[2]
          ? 'Most extra opens from Browse and search today vs. the previous week’s daily average'
          : tab === choices[1]
          ? 'Largest weekly change first'
          : 'Most traders first'}{' '}
        · 7-day change in points
      </p>
      <div className="divide-ink-200 divide-y">
        {matches.slice(0, limit).map((m) => (
          <MarketRow key={m.id} market={m} onClick={() => open(m, tab)} />
        ))}
      </div>
      {matches.length > limit && (
        <button
          className="text-primary-700 w-full py-3 font-semibold"
          onClick={() => setLimit(limit + 20)}
        >
          Show more
        </button>
      )}
    </section>
  )
}
