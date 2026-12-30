import { LightningBoltIcon } from '@heroicons/react/outline'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import type { Contract } from 'common/contract'
import { formatPercent } from 'common/util/format'
import { CompactMarket, Trend } from './browse-market'
import { tool } from './browse-controls'
import { BetControl, MarketMenu, marketUrl } from './market-actions'
import { Change, Metadata } from './price-meta'
import { homeSelection, quote } from './prices'
import { marketParams, readPage, Source } from './public-feed'
import { DEFAULT_FILTERS } from '../browse-v2/lens-bar'

type Props = {
  markets: Contract[]
  now: number
  source: Source
  saved: string[]
  hidden: string[]
  save: (m: Contract) => void
  hide: (slug: string) => void
  browse: (target: 'best' | 'daily-score' | 'saved') => void
}
function Spotlight({
  market,
  source,
  now,
  hide,
  saved,
  save,
}: Omit<Props, 'markets' | 'hidden' | 'browse'> & { market: Contract }) {
  const price = quote(market, now)
  if (!price || market.outcomeType !== 'BINARY') return null
  return (
    <section
      aria-label="Featured market"
      className="from-primary-50 to-canvas-0 border-primary-200 grid min-w-0 items-center gap-4 rounded-2xl border bg-gradient-to-br p-4 sm:gap-5 sm:p-7 md:grid-cols-[1.15fr_1fr] lg:gap-x-12 lg:px-9"
    >
      <div className="flex min-w-0 flex-col items-start gap-3 sm:gap-4">
        <div className="text-primary-700 flex flex-wrap items-center gap-1.5 text-xs font-bold uppercase tracking-widest">
          <LightningBoltIcon className="h-4 w-4" aria-hidden /> In focus
          <span className="text-ink-600 ml-1 font-medium normal-case tracking-normal">
            {Number.isFinite(market.uniqueBettorCountDay) &&
              market.uniqueBettorCountDay >= 0 &&
              market.uniqueBettorCountDay <= market.uniqueBettorCount && (
                <>
                  · {market.uniqueBettorCountDay.toLocaleString('en-US')}{' '}
                  traders in 24h
                </>
              )}
          </span>
        </div>
        <h2 className="text-ink-1000 hover:text-primary-700 text-balance text-2xl font-bold leading-tight tracking-tight [overflow-wrap:anywhere] md:text-3xl lg:text-4xl">
          <a
            className="text-left"
            href={marketUrl(market, source)}
            target="_blank"
            rel="noopener noreferrer"
          >
            {market.question}
          </a>
        </h2>
        <div className="flex w-full items-center gap-2">
          <Metadata contract={market} />
          <MarketMenu
            source={source}
            hide={hide}
            m={market}
            saved={saved.includes(market.id)}
            save={() => save(market)}
          />
        </div>
      </div>
      <div className="flex min-w-0 items-center gap-5 md:row-span-2 md:block">
        <div className="flex shrink-0 flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-2">
          <span className="text-ink-700 text-sm font-semibold">Yes</span>
          <span className="text-ink-1000 text-3xl font-bold tabular-nums tracking-tight sm:text-4xl">
            {formatPercent(price.p)}
          </span>
          {!!price.change && (
            <span className="text-ink-600 flex items-center gap-1 text-xs">
              <Change points={price.change} />
              <span aria-hidden>in 24h</span>
            </span>
          )}
        </div>
        <Trend key={market.id} source={source} id={market.id} large />
      </div>
      <div className="flex min-w-0 flex-col gap-2.5">
        <p className="text-ink-700 text-sm [text-wrap:balance]">
          Higher than {formatPercent(price.p)}? Pick Yes. Lower? Pick No.
        </p>
        <BetControl
          style="hero"
          m={market}
          now={now}
          source={source}
          saved={saved.includes(market.id)}
          save={() => save(market)}
        />
        <span className="text-ink-600 text-xs">
          Practice prediction · no money or account needed
        </span>
      </div>
    </section>
  )
}

export function Home(props: Props) {
  const { markets, now, saved, save, source, hidden, hide, browse } = props
  const { lead, movers, explore } = homeSelection(markets, now)
  const ids = saved.slice(0, 3)
  const watch = useQuery({
    queryKey: ['home-saved', source, ids],
    enabled: !!ids.length,
    queryFn: ({ signal }) =>
      readPage(
        source,
        marketParams({
          term: '',
          lens: 'best',
          topic: '',
          favorites: [],
          filters: DEFAULT_FILTERS,
        }),
        { offset: 0 },
        signal,
        ids
      ),
  })
  const rows = (list: Contract[], cards = false) => (
    <ul
      className={
        cards
          ? 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3'
          : 'divide-ink-200 divide-y'
      }
    >
      {list.map((m) => (
        <CompactMarket
          key={m.id}
          m={m}
          now={now}
          source={source}
          saved={saved.includes(m.id)}
          cards={cards}
          save={() => save(m)}
          hide={hide}
        />
      ))}
    </ul>
  )
  const heading = (
    title: string,
    action: string,
    target: Parameters<Props['browse']>[0]
  ) => (
    <div className="mb-2 flex items-center justify-between gap-2">
      <h2 className="text-ink-1000 text-lg font-bold tracking-tight sm:text-xl">
        {title}
      </h2>
      <button
        className={clsx(tool, 'text-primary-700 px-2 sm:!text-sm')}
        onClick={() => browse(target)}
      >
        {action} →
      </button>
    </div>
  )
  const visible =
    watch.data?.items.filter(
      (m) => !m.groupSlugs?.some((s) => hidden.includes(s))
    ) ?? []
  return (
    <div className="mt-3 flex flex-col gap-5">
      {lead && <Spotlight key={lead.id} market={lead} {...props} />}
      {ids.length > 0 && (
        <section>
          {heading('Saved', 'See saved', 'saved')}
          {watch.isLoading ? (
            <span role="status">Loading saved markets…</span>
          ) : watch.isError ? (
            <button className={tool} onClick={() => watch.refetch()}>
              Retry saved markets
            </button>
          ) : visible.length ? (
            rows(visible)
          ) : (
            <p className="text-ink-600 text-sm">No visible saved markets.</p>
          )}
        </section>
      )}
      {!!movers.length && (
        <section>
          {heading('Moving today', 'All moves', 'daily-score')}
          {rows(movers, true)}
        </section>
      )}
      <section>
        {heading('Explore markets', 'Browse all', 'best')}
        {rows(explore, true)}
      </section>
    </div>
  )
}
