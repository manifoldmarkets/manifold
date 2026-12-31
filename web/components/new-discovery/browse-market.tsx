import { UsersIcon } from '@heroicons/react/outline'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { Contract, isMultiCpmm } from 'common/contract'
import { leadingAnswer, leaderLabel } from '../browse-v2/market-card'
import { probColumn } from '../contract/contract-table-col-formats'
import { formatPercent, formatPercentShort } from 'common/util/format'
import { shortenNumber } from 'common/util/formatNumber'
import { useId, useState } from 'react'
import { BsDropletHalf } from 'react-icons/bs'
import { useIsVisible } from 'web/hooks/use-is-visible'
import { MarketMenu, BetControl, marketUrl } from './market-actions'
import { quote } from './prices'
import { Change } from './price-meta'
import { Avatar } from 'web/components/widgets/avatar'
import { liquidityOf, readHistory, Source, statusOf } from './public-feed'

export function Trend({
  source,
  id,
  large = false,
}: {
  source: Source
  id: string
  large?: boolean
}) {
  const [seen, setSeen] = useState(large)
  const { ref } = useIsVisible(() => setSeen(true), true, !large)
  const gradient = useId().replace(/[^a-z0-9]/gi, '')
  const { data: points = [], isLoading } = useQuery({
    queryKey: ['trend', source, id],
    enabled: seen,
    queryFn: ({ signal }) => readHistory(source, id, signal),
    staleTime: 5 * 60 * 1000,
  })
  const first = points[0],
    last = points.at(-1)
  if (!first || !last || first.time === last.time)
    return (
      <div ref={ref} className="text-ink-600 text-xs">
        {large &&
          (isLoading ? 'Loading history…' : 'No recent trend available')}
      </div>
    )
  const prices = points.map((p) => p.price)
  const lo = Math.min(...prices),
    hi = Math.max(...prices)
  const span = Math.max(0.08, hi - lo)
  const y = (p: number) => 22 - ((p - (lo + hi) / 2) * 36) / span
  const x = (t: number) => (200 * (t - first.time)) / (last.time - first.time)
  const d =
    'M0 ' +
    y(first.price) +
    points
      .slice(1)
      .map((p) => ' H' + x(p.time) + ' V' + y(p.price))
      .join('')
  return (
    <div
      ref={ref}
      className={clsx(
        'w-full',
        large ? 'my-3' : 'opacity-[.65]',
        last.price >= first.price ? 'text-teal-600' : 'text-scarlet-600'
      )}
    >
      <svg
        viewBox="0 0 200 54"
        preserveAspectRatio="none"
        aria-hidden
        className={clsx('w-full', large ? 'h-24' : 'h-12')}
      >
        <defs>
          <linearGradient id={'trend' + gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity=".27" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={d + ' V54 H0 Z'} fill={'url(#trend' + gradient + ')'} />
        <path
          d={d}
          stroke="currentColor"
          strokeWidth="1.4"
          fill="none"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {large && (
        <div className="text-ink-600 text-xs">
          <div className="flex justify-between gap-2">
            {[first, last].map((p) => (
              <span key={p.time}>
                {new Date(p.time).toLocaleString('en-US', {
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })}{' '}
                · {formatPercent(p.price)}
              </span>
            ))}
          </div>
          <p className="mt-2">
            Yes prices · sampled trades within the last 7 days
          </p>
        </div>
      )}
    </div>
  )
}

const Probability = probColumn.content

const date = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
const priceLabel = (
  m: Contract,
  now: number,
  price: ReturnType<typeof quote>
) => {
  const state = statusOf(m, now)
  if (state !== 'Open') return state
  if (m.outcomeType === 'POLL') return 'Poll'
  if (m.outcomeType === 'PERP') return 'Perp'
  if (price) return formatPercent(price.p)
  if (m.outcomeType === 'BINARY' || m.outcomeType === 'MULTIPLE_CHOICE')
    return '—'
  return 'Details'
}
export const safeAvatar = (url?: string) =>
  url &&
  /^https:\/\/(lh3\.googleusercontent\.com|firebasestorage\.googleapis\.com|storage\.googleapis\.com)\//i.test(
    url
  )
    ? url
    : undefined

export function Creator({ m }: { m: Contract }) {
  const url = m.creatorAvatarUrl
  return (
    <span title={'@' + m.creatorUsername} className="shrink-0">
      <Avatar
        noLink
        username={m.creatorUsername}
        size="xs"
        avatarUrl={safeAvatar(url)}
      />
    </span>
  )
}

type MarketProps = {
  m: Contract
  now: number
  source: Source
  saved: boolean
  save: () => void
}
export function CompactMarket({
  m,
  source,
  now,
  saved,
  save,
  hide,
  cards,
}: MarketProps & { hide: (slug: string) => void; cards: boolean }) {
  const state = statusOf(m, now)
  const price = state === 'Open' ? quote(m, now) : undefined
  const odds = priceLabel(m, now, price)
  const traders =
    Number.isFinite(m.uniqueBettorCount) && m.uniqueBettorCount >= 0
      ? shortenNumber(m.uniqueBettorCount)
      : '—'
  const amount = liquidityOf(m)
  const liq = amount == null ? '—' : 'Ṁ' + shortenNumber(amount)
  const close =
    m.closeTime && Number.isFinite(new Date(m.closeTime).getTime())
      ? date.format(m.closeTime)
      : '—'
  const multi =
    m.outcomeType === 'MULTIPLE_CHOICE' && isMultiCpmm(m) && m.answers?.length
      ? m
      : undefined
  const leader = multi && leadingAnswer(multi)
  const answer =
    multi && leader && Number.isFinite(leader.prob) ? (
      <span
        className="flex min-w-0 items-center gap-1 text-xs"
        title={leader.text}
      >
        <span className="text-ink-600 shrink-0">
          {state === 'Open' ? leaderLabel(multi, leader) : state}:
        </span>
        <span className="text-ink-900 min-w-0 truncate font-medium">
          {leader.text}
        </span>
        <span className="text-ink-1000 ml-auto shrink-0 pl-1 font-semibold tabular-nums sm:ml-0">
          {formatPercentShort(leader.prob)}
        </span>
      </span>
    ) : null
  const stats = (
    <span className="text-ink-600 flex min-w-0 items-center gap-2 text-[11px] tabular-nums sm:text-xs">
      <span className="inline-flex items-center gap-0.5">
        <UsersIcon className="h-3 w-3" aria-hidden />
        {traders}
        <span className="sr-only">
          {m.outcomeType === 'POLL' ? ' voters' : ' traders'}
        </span>
      </span>
      {amount != null && (
        <span className="inline-flex items-center gap-0.5">
          <BsDropletHalf aria-hidden className="h-3 w-3" />
          {liq}
          <span className="sr-only"> liquidity</span>
        </span>
      )}
      {close !== '—' && (
        <span className="truncate">
          <span className="sr-only">Closes </span>
          {close}
        </span>
      )}
    </span>
  )
  const controls = { m, source, now, saved, save }
  const menu = <MarketMenu {...controls} hide={hide} />
  const link = {
    href: marketUrl(m, source),
    target: '_blank',
    rel: 'noopener noreferrer',
  }
  const question = (
    <span
      className={clsx(
        'text-ink-1000 hover:text-primary-700 line-clamp-2 text-left [overflow-wrap:anywhere]',
        cards
          ? 'text-[15px] font-semibold leading-5'
          : 'text-sm leading-[18px] sm:text-[15px] sm:leading-5'
      )}
    >
      {m.question}
    </span>
  )
  const summary = price?.answer && (
    <span className="text-primary-700 block truncate text-left text-xs font-medium">
      {price.answer}
    </span>
  )
  const priceText = (
    <span
      className={clsx(
        'font-semibold tabular-nums',
        !price
          ? 'text-ink-700 text-xs'
          : cards
          ? 'text-2xl tracking-tight'
          : 'text-ink-1000 text-[15px]'
      )}
    >
      {odds}
      {price && <span className="sr-only"> chance</span>}
    </span>
  )
  return cards ? (
    <li className="border-ink-200 hover:border-primary-300 relative flex min-w-0 overflow-hidden rounded-xl border">
      <a
        {...link}
        className="group relative flex min-h-[164px] w-full min-w-0 flex-col justify-between gap-2 p-3 text-left focus-visible:ring-2 focus-visible:ring-inset"
      >
        <span className="text-ink-600 flex w-full items-center gap-1.5 pr-6 text-xs font-medium">
          <Creator m={m} />
          <span className="truncate">@{m.creatorUsername}</span>
        </span>
        <span className="w-full flex-1">
          {question}
          {summary}
        </span>
        <span className="flex items-baseline gap-2">
          {priceText}
          <Change points={price?.change} />
        </span>
        <span className="flex min-h-[32px] w-full items-center pr-24">
          {stats}
        </span>
        {price && m.outcomeType === 'BINARY' && (
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-12 right-0 w-[52%] [mask-image:linear-gradient(to_right,transparent,black_42%)]"
          >
            <Trend source={source} id={m.id} />
          </div>
        )}
      </a>
      <div className="absolute right-1 top-1">{menu}</div>
      <div className="absolute bottom-3 right-3">
        <BetControl {...controls} style="card" />
      </div>
    </li>
  ) : (
    <li className="hover:bg-primary-50 focus-within:bg-primary-50 relative flex min-w-0 items-center rounded-md">
      <a
        {...link}
        className="flex min-h-[40px] min-w-0 flex-1 flex-col items-start gap-1 py-1.5 text-xs tabular-nums focus-visible:ring-2 focus-visible:ring-inset sm:flex-row sm:items-center sm:gap-3 sm:pl-2 sm:pr-[84px]"
      >
        <span
          className="flex w-full min-w-0 items-start gap-2 pr-8 sm:flex-1 sm:items-center sm:gap-3 sm:pr-0"
          title={m.question}
        >
          <Creator m={m} />
          <span className="min-w-0 flex-1">
            {question}
            {answer && <span className="hidden sm:block">{answer}</span>}
          </span>
        </span>
        <span className="text-ink-700 flex h-7 w-full min-w-0 items-center justify-end gap-1.5 pr-12 sm:w-auto sm:gap-3 sm:pr-0">
          <span
            className={clsx(
              'items-center justify-end gap-1 sm:flex sm:w-14',
              answer ? 'hidden' : 'inline-flex'
            )}
            title={m.outcomeType === 'POLL' ? 'Voters' : 'Traders'}
          >
            <UsersIcon className="h-3.5 w-3.5" aria-hidden />
            {traders}
            <span className="sr-only">
              {m.outcomeType === 'POLL' ? ' voters' : ' traders'}
            </span>
          </span>
          <span
            className={clsx(
              'items-center justify-end gap-1 sm:flex sm:w-[62px]',
              answer ? 'hidden' : 'inline-flex'
            )}
            title={isMultiCpmm(m) ? 'Liquidity per answer' : 'Liquidity'}
          >
            {amount != null && (
              <>
                <BsDropletHalf className="h-3 w-3" aria-hidden />
                {liq}
                <span className="sr-only"> liquidity</span>
              </>
            )}
          </span>
          <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:w-[100px] sm:flex-none">
            {answer ? (
              <>
                <span className="w-full min-w-0 sm:hidden">{answer}</span>
                <span className="hidden sm:flex">
                  <Probability contract={m} />
                </span>
              </>
            ) : (
              <>
                <Change points={price?.change} />
                <span className="shrink-0">{priceText}</span>
              </>
            )}
          </span>
        </span>
      </a>
      <div className="absolute right-0 top-0 sm:right-12 sm:top-1/2 sm:-translate-y-1/2">
        {menu}
      </div>
      <div className="absolute bottom-1.5 right-0 sm:bottom-auto sm:top-1/2 sm:-translate-y-1/2">
        <BetControl {...controls} />
      </div>
    </li>
  )
}
