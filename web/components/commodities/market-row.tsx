import {
  FireIcon,
  CurrencyDollarIcon,
  LightningBoltIcon,
  CubeIcon,
  StarIcon,
  UserGroupIcon,
} from '@heroicons/react/solid'
import { StarIcon as EmptyStar } from '@heroicons/react/outline'
import clsx from 'clsx'

import {
  commodityHeadlines,
  CommodityMarket,
  sideOdds,
} from 'common/commodities'

export type Side = 'YES' | 'NO'

export type Selection = {
  market: CommodityMarket
  side?: Side
  asOf?: string
}

export type MarketActions = {
  open: (
    market: CommodityMarket,
    section: string,
    side?: Side,
    asOf?: string
  ) => void
  selected?: string
  saved: string[]
  toggle: (id: string) => void
}

export function SaveMarket({
  market,
  actions,
}: {
  market: CommodityMarket
  actions: MarketActions
}) {
  const saved = actions.saved.includes(market.id)
  const Icon = saved ? StarIcon : EmptyStar
  const title = saved ? 'Remove from saved' : 'Save on this device'
  return (
    <button
      aria-label={title + ' · ' + market.question}
      title={title}
      aria-pressed={saved}
      className={clsx(
        'hover:bg-canvas-100 shrink-0 rounded p-1.5',
        saved ? 'text-amber-500' : 'text-ink-500'
      )}
      onClick={() => actions.toggle(market.id)}
    >
      <Icon className="h-[18px] w-[18px]" />
    </button>
  )
}

export function Traders({ n }: { n: number }) {
  const label = n + (n === 1 ? ' trader' : ' traders')
  return (
    <span
      title={label}
      className="text-ink-600 relative inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium"
    >
      <UserGroupIcon className="h-3.5 w-3.5" />
      {n}
      <span className="sr-only">{n === 1 ? ' trader' : ' traders'}</span>
    </span>
  )
}

function Change({ week }: { week?: number }) {
  if (!week) return null
  return (
    <span
      className={clsx(
        'whitespace-nowrap text-xs font-semibold tabular-nums',
        week > 0 ? 'text-teal-700' : 'text-scarlet-700'
      )}
      title="Change in YES over 7 days, in percentage points"
    >
      {week > 0 ? '+' : ''}
      {week} pp
    </span>
  )
}

const icons: Record<string, typeof FireIcon> = {
  Oil: FireIcon,
  Gold: CurrencyDollarIcon,
  Lithium: LightningBoltIcon,
}

export function Headlines({
  markets,
  actions,
}: {
  markets: CommodityMarket[]
  actions: MarketActions
}) {
  const items = commodityHeadlines(markets)
  if (!items.length) return null
  return (
    <section
      aria-label="Featured markets"
      className="grid grid-cols-2 gap-2 md:grid-cols-4"
    >
      {items.map(({ market: m, title, condition }) => {
        if (m.prob === undefined) return null
        const Icon = icons[title] ?? CubeIcon
        return (
          <button
            key={m.id}
            className={clsx(
              'bg-canvas-0 hover:border-primary-500 focus-visible:ring-primary-500 flex min-w-0 flex-col justify-between gap-0.5 rounded-xl border px-2 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-inset sm:px-3 sm:py-2.5 xl:px-4',
              actions.selected === m.id
                ? 'border-primary-500'
                : 'border-ink-200'
            )}
            onClick={() => actions.open(m, 'featured')}
            title={m.question}
          >
            <span className="flex w-full items-center gap-1.5 text-sm font-bold">
              <Icon className="text-primary-600 h-4 w-4" />
              {title}
              <span className="ml-auto flex">
                <Traders n={m.traders} />
              </span>
            </span>
            <span className="text-ink-700 text-[11px] sm:text-xs">
              {condition}
            </span>
            <span className="flex items-baseline gap-2">
              <span className="text-xl font-bold tabular-nums leading-6 sm:text-2xl sm:leading-7">
                {sideOdds(m.prob, 'YES')}
              </span>
              <Change week={m.week} />
              {!!m.week && <span className="text-ink-600 text-[11px]">7d</span>}
            </span>
          </button>
        )
      })}
    </section>
  )
}

export function TradeButtons({
  market: m,
  actions,
  section,
}: {
  market: CommodityMarket
  actions: MarketActions
  section: string
}) {
  const { prob } = m
  return prob === undefined ? (
    <button
      className="text-primary-700 bg-primary-50 hover:bg-primary-100 rounded-lg px-4 py-2 font-semibold"
      onClick={() => actions.open(m, section)}
    >
      Choose outcome
    </button>
  ) : (
    <div className="flex gap-1.5 tabular-nums">
      {(['YES', 'NO'] as const).map((side) => {
        const price = sideOdds(prob, side)
        return (
          <button
            key={side}
            aria-label={side + ' ' + price + ' · ' + m.question}
            onClick={() => actions.open(m, section, side)}
            className={clsx(
              'flex min-h-[40px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-sm font-bold transition-colors sm:min-w-[5.5rem]',
              side === 'YES'
                ? 'bg-teal-500/10 text-teal-700 hover:bg-teal-500/20'
                : 'text-scarlet-700 bg-scarlet-500/10 hover:bg-scarlet-500/20'
            )}
          >
            <span className="text-xs font-semibold">{side}</span>
            {price}
          </button>
        )
      })}
    </div>
  )
}

export function MarketRow({
  market: m,
  actions,
  section,
  compact,
}: {
  market: CommodityMarket
  actions: MarketActions
  section: string
  compact?: boolean
}) {
  return (
    <div
      className={clsx(
        'flex flex-col gap-2 px-3 py-3 text-sm sm:px-4',
        !compact && 'sm:flex-row sm:items-center sm:gap-4',
        actions.selected === m.id && 'bg-primary-50'
      )}
    >
      <div className="flex flex-1 items-start gap-1">
        <div className="flex-1">
          <button
            onClick={() => actions.open(m, section)}
            className="hover:text-primary-700 text-left font-semibold leading-snug"
          >
            {m.question}
          </button>
          <div className="mt-1 flex items-center gap-3">
            <Traders n={m.traders} />
            <Change week={m.week} />
          </div>
        </div>
        <div className="-mr-1 -mt-1">
          <SaveMarket market={m} actions={actions} />
        </div>
      </div>
      <TradeButtons market={m} actions={actions} section={section} />
    </div>
  )
}
