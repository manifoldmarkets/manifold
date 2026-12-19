import {
  SearchIcon,
  TrendingUpIcon,
  StarIcon,
  ArrowRightIcon,
} from '@heroicons/react/solid'
import clsx from 'clsx'
import { keyBy } from 'lodash'
import Link from 'next/link'
import { useEffect, useMemo, useState, useRef } from 'react'

import { useEvent } from 'client-common/hooks/use-event'
import {
  COMMODITIES_PATH,
  CommoditiesData,
  matchCommodityMarkets,
  commoditySeries,
  weeklyMovers,
} from 'common/commodities'
import { MINUTE_MS } from 'common/util/time'
import {
  MarketRow,
  MarketActions,
  Headlines,
  Selection,
} from 'web/components/commodities/market-row'
import { useUser } from 'web/hooks/use-user'
import { useWindowSize } from 'web/hooks/use-window-size'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { CommodityTicket } from 'web/components/commodities/commodity-dialog'
import { PriceGrid, SeriesPicker } from 'web/components/commodities/price-grid'
import { Page } from 'web/components/layout/page'
import { SEO } from 'web/components/SEO'
import { useAPIGetterWithCall } from 'client-common/hooks/use-api-getter'
import { track } from 'web/lib/service/analytics'

export default function CommoditiesPage() {
  // Keep the market list out of the initial Next.js page data.
  const { data, error, refresh } = useAPIGetterWithCall(
    'get-commodities',
    {},
    async (): Promise<CommoditiesData> => {
      const res = await fetch('/api/preview/commodities')
      if (!res.ok) throw new Error('Preview unavailable')
      return res.json()
    }
  )
  const user = useUser()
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
      <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-3 px-3 py-4 sm:px-5">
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
        <p className="bg-primary-50 text-ink-800 rounded-lg px-3 py-2 text-xs">
          <strong>Preview</strong> · Live Manifold odds · Market list and
          trending from Dec 19, 2026 · Signed-in bets use real mana.
        </p>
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
          <Dashboard account={user ? 'user-' + user.id : 'guest'} data={data} />
        ) : (
          !error && <p role="status">Loading markets…</p>
        )}
      </div>
    </Page>
  )
}

const tabs = ['Outlook', 'Markets', 'Movers', 'Trending', 'Saved'] as const
type Tab = (typeof tabs)[number]
function Dashboard({
  data,
  account,
}: {
  data: CommoditiesData
  account: string
}) {
  const { markets, times } = data
  const series = useMemo(() => commoditySeries(markets), [markets])
  const movers = useMemo(() => weeklyMovers(markets), [markets])
  const [choice, choose] = useState('')
  const grid = series.find((s) => s.label === choice) ?? series[0]
  const [tab, setTab] = useState<Tab>('Outlook')
  const active = tab === 'Outlook' && !grid ? 'Markets' : tab
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(20)
  // Keep sign-in from remounting the current ticket, filters or snapshot.
  const [lists, save] = usePersistentLocalState<Record<string, string[]>>(
    {},
    'commodity-saved'
  )
  const saved = lists[account] ?? []
  const [selection, select] = useState<Selection & { sequence: number }>()
  const sequence = useRef(0)
  const rail = useRef<HTMLDivElement>(null)
  const views = useRef<HTMLElement>(null)
  // Choosing a series near the bottom of the expanded list can otherwise
  // leave the new chart above the viewport when the list collapses.
  const revealView = () =>
    requestAnimationFrame(() => {
      const nav = views.current
      if (nav && nav.getBoundingClientRect().top < 0)
        nav.scrollIntoView({ block: 'start' })
    })
  const { width } = useWindowSize()
  const mobile = width !== undefined && width < 1024
  const byId = keyBy(markets, 'id')
  const trending = data.trending.map((id) => byId[id]).filter(Boolean)
  const watchlist = markets.filter((m) => saved.includes(m.id))
  const source =
    active === 'Movers'
      ? movers
      : active === 'Trending'
      ? trending
      : active === 'Saved'
      ? watchlist
      : markets
  const results = useMemo(
    () => matchCommodityMarkets(source, query),
    [source, query]
  )
  const hits = new Set(query.trim() ? results.map((m) => m.id) : [])
  const related = query.trim()
    ? series.filter((s) => s.cells.some((c) => hits.has(c.market.id)))
    : []
  const switchTab = (t: Tab) => {
    setTab(t)
    setLimit(20)
    setQuery('')
    revealView()
  }

  const actions: MarketActions = {
    selected: selection?.market.id,
    saved,
    toggle: (id) =>
      save((prev) => {
        const ids = prev[account] ?? []
        return {
          ...prev,
          [account]: ids.includes(id)
            ? ids.filter((x) => x !== id)
            : [...ids, id],
        }
      }),
    open: (market, section, side, asOf) => {
      const details = {
        contractId: market.id,
        section,
        outcome: side,
      }
      track('click commodities market', { ...details, asOf })
      if (side) track('bet intent', { ...details, location: 'commodities' })
      select({ market, side, asOf, sequence: ++sequence.current })
    },
  }
  useEffect(() => {
    if (!selection || mobile) return
    const el = rail.current
    if (el && el.getBoundingClientRect().top > window.innerHeight * 0.4)
      el.scrollIntoView({ block: 'start' })
  }, [selection, mobile])
  const ticket = selection && (
    <CommodityTicket
      key={selection.sequence}
      selection={selection}
      series={series}
      actions={actions}
      mobile={mobile}
      close={() => select(undefined)}
    />
  )
  const other = active === 'Movers' ? 'Trending' : 'Movers'
  const highlights = other === 'Trending' ? trending : movers
  return (
    <>
      <Headlines markets={markets} actions={actions} />
      <div className="flex flex-col-reverse gap-2 md:flex-row md:items-center md:justify-between">
        <nav
          ref={views}
          aria-label="Market views"
          className="flex items-center justify-between gap-1 text-xs font-semibold min-[370px]:text-sm sm:justify-start sm:gap-6"
        >
          {tabs.map((t) =>
            t === 'Outlook' && !grid ? null : (
              <button
                key={t}
                className={clsx(
                  'flex items-center gap-1 border-b-2 py-2.5',
                  t === active
                    ? 'border-primary-500 text-primary-700'
                    : 'text-ink-600 hover:text-ink-1000 border-transparent'
                )}
                aria-pressed={active === t}
                onClick={() => switchTab(t)}
              >
                {t === 'Saved' && (
                  <StarIcon className="hidden h-4 w-4 sm:block" />
                )}
                {t}
                {t === 'Saved' && watchlist.length > 0 && (
                  <span className="text-xs">{watchlist.length}</span>
                )}
              </button>
            )
          )}
        </nav>
        <label className="relative md:w-72">
          <SearchIcon className="text-ink-500 absolute left-3 top-2.5 h-5 w-5" />
          <input
            type="search"
            aria-label="Search all markets"
            placeholder="Search a commodity, price or date"
            value={query}
            onChange={(e) => {
              setTab('Markets')
              setQuery(e.target.value)
              setLimit(20)
            }}
            className="bg-canvas-0 border-ink-200 w-full rounded-lg border py-2 pl-10 pr-3 md:text-sm md:leading-6"
          />
        </label>
      </div>
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(21rem,35%)]">
        {grid && active === 'Outlook' ? (
          <section className="border-ink-200 bg-canvas-0 min-w-0 rounded-xl border p-3 sm:p-4">
            <SeriesPicker
              series={series}
              grid={grid}
              choose={(label) => {
                choose(label)
                revealView()
              }}
            />
            <PriceGrid
              key={grid.label}
              grid={grid}
              times={times}
              actions={actions}
            />
          </section>
        ) : (
          <section className="border-ink-200 bg-canvas-0 min-w-0 rounded-xl border">
            <div className="px-3 py-3 sm:px-4">
              <h2 className="text-lg font-bold">
                {active === 'Markets' ? 'All markets' : active}{' '}
                <span className="text-ink-600 text-sm font-medium">
                  {results.length}
                </span>
              </h2>
              <p className="text-ink-600 text-xs">
                {active === 'Trending'
                  ? 'Most extra opens from Browse and search today vs. the previous week’s daily average'
                  : active === 'Movers'
                  ? 'Biggest YES moves over 7 days, in percentage points'
                  : active === 'Saved'
                  ? 'Saved on this device · Open markets only'
                  : 'Most traders first · Change in YES over 7 days, in percentage points'}
              </p>
              {related.length > 0 && (
                <div className="mt-2 flex gap-2 overflow-x-auto">
                  {related.map((s) => (
                    <button
                      key={s.label}
                      className="bg-primary-50 text-primary-700 flex shrink-0 items-center gap-1 rounded-lg px-2 py-2 text-xs font-semibold"
                      onClick={() => {
                        choose(s.label)
                        switchTab('Outlook')
                      }}
                    >
                      {s.label} <ArrowRightIcon className="h-4 w-4" />
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="divide-ink-100 border-ink-100 divide-y border-t">
              {results.slice(0, limit).map((m) => (
                <MarketRow
                  key={m.id}
                  market={m}
                  actions={actions}
                  section={active}
                />
              ))}
              {!results.length && (
                <div className="p-6 text-center text-sm">
                  <p>
                    {active === 'Saved'
                      ? 'Star a market to keep it here.'
                      : query
                      ? 'No matches for this search.'
                      : 'No markets in this view yet.'}
                  </p>
                  <button
                    className="text-primary-700 mt-2 font-semibold"
                    onClick={() => switchTab('Markets')}
                  >
                    Show all markets
                  </button>
                </div>
              )}
              {results.length > limit && (
                <button
                  className="text-primary-700 w-full py-3 font-semibold"
                  onClick={() => setLimit(limit + 20)}
                >
                  Show more
                </button>
              )}
            </div>
          </section>
        )}
        <div
          className={clsx(
            'min-w-0 scroll-mt-3 lg:sticky lg:top-3',
            active !== 'Outlook' && 'hidden lg:block'
          )}
          ref={rail}
        >
          {!mobile && ticket
            ? ticket
            : highlights.length > 0 && (
                <section className="border-ink-200 bg-canvas-0 overflow-hidden rounded-xl border">
                  <div className="px-3 pb-2 pt-3 sm:px-4">
                    <div className="flex items-center justify-between">
                      <h2 className="flex items-center gap-2 text-lg font-bold">
                        <TrendingUpIcon className="text-primary-600 h-5 w-5" />
                        {other === 'Trending' ? 'Trending' : 'Biggest moves'}
                      </h2>
                      <button
                        className="text-primary-700 text-sm font-semibold"
                        onClick={() => switchTab(other)}
                      >
                        All {highlights.length} →
                      </button>
                    </div>
                    <p className="text-ink-600 text-xs">
                      {other === 'Trending'
                        ? 'Rise in opens from Browse and search'
                        : 'YES change in percentage points · 7 days'}
                    </p>
                  </div>
                  <div className="divide-ink-100 divide-y">
                    {highlights.slice(0, 5).map((m) => (
                      <MarketRow
                        key={m.id}
                        market={m}
                        compact
                        actions={actions}
                        section={other}
                      />
                    ))}
                  </div>
                </section>
              )}
        </div>
      </div>
      {mobile && ticket}
    </>
  )
}
