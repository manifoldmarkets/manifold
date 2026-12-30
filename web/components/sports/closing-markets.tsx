import { ArrowRightIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import dayjs from 'dayjs'
import Link from 'next/link'
import type { ReactElement } from 'react'
import { formatJustTime } from 'client-common/lib/time'
import type { BdlLeagueKey } from 'common/bdl/leagues'
import { contractPath } from 'common/contract'
import type { UpcomingMarketRef } from 'common/sports-schedule'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useHidesBlocked } from './blocked-topics'
import { SportsMarketBadge } from './sports-market-badge'
import { closingPreview } from './sports-market-filter'

/** A small sample of the Futures tab's unattached markets. Only mounted
 * on a wide, unfiltered schedule. A side column falls back to date filters. */
export function ClosingMarkets(props: {
  refs: UpcomingMarketRef[]
  league?: BdlLeagueKey | null
  href: string
  dateFilters?: ReactElement
}) {
  const { refs, league, href, dateFilters } = props
  const beside = !!dateFilters
  const hides = useHidesBlocked()
  // SportsPageTabs already scoped these refs to the selected league.
  // Sample in close order, leaving room for blocked topics.
  const candidates = refs.slice(0, 6)
  const ids = candidates.map((ref) => ref.id)
  const { data, error } = useAPIGetter(
    'markets-by-ids',
    { ids },
    undefined,
    `sports-closing-${ids.join(',')}`,
    ids.length > 0
  )
  const markets = closingPreview(
    data ?? [],
    candidates,
    league,
    hides,
    Date.now()
  )
  const loading = ids.length > 0 && !data && !error
  if (!loading && !markets.length) return dateFilters ?? null

  return (
    <section
      aria-busy={loading}
      className="border-ink-200 bg-canvas-0 flex min-w-0 flex-col rounded-xl border"
    >
      <div className="flex items-center justify-between px-4 pt-3">
        <h2 className="text-ink-900 text-sm font-semibold">Closing soon</h2>
        <Link
          href={href}
          shallow
          scroll={false}
          className="text-primary-700 flex items-center gap-1 text-xs font-semibold hover:underline"
        >
          All futures <ArrowRightIcon className="h-3.5 w-3.5" aria-hidden />
        </Link>
      </div>
      <div
        className={clsx(
          'divide-ink-100 grid min-w-0 flex-1',
          beside ? 'divide-y' : 'auto-cols-fr grid-flow-col divide-x'
        )}
      >
        {loading &&
          ids.slice(0, 3).map((id) => (
            <div
              key={id}
              aria-hidden
              className="flex flex-col justify-center gap-2 px-4 py-3 motion-safe:animate-pulse"
            >
              <div className="bg-ink-100 h-4 rounded" />
              <div className="bg-ink-100 h-3 w-3/5 rounded" />
            </div>
          ))}
        {markets.map((market) => (
          <Link
            key={market.id}
            href={contractPath(market)}
            prefetch={false}
            className={clsx(
              'text-ink-900 hover:text-primary-700 hover:bg-canvas-50 @container/preview flex min-w-0 flex-col gap-1 px-4 py-2.5',
              beside ? 'justify-center' : 'justify-between'
            )}
          >
            <span className="line-clamp-2 text-sm font-medium leading-snug">
              {market.question}
            </span>
            <span className="text-ink-600 @[17rem]/preview:flex-nowrap flex flex-wrap items-center gap-1.5 text-xs">
              <SportsMarketBadge market={market} />
              <span className="min-w-0 truncate">
                @{market.creatorUsername}
              </span>
              <span className="@[17rem]/preview:ml-auto whitespace-nowrap tabular-nums">
                {dayjs(market.closeTime).format('ddd, MMM D')} ·{' '}
                {formatJustTime(market.closeTime)}
              </span>
            </span>
          </Link>
        ))}
      </div>
    </section>
  )
}
