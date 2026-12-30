import {
  BookmarkIcon,
  ExternalLinkIcon,
  UsersIcon,
} from '@heroicons/react/outline'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { Contract, isMultiCpmm } from 'common/contract'
import { inferPriceDecimals } from 'common/perps/format'
import { formatOraclePrice } from 'common/perps/oracle-display'
import { formatPercent } from 'common/util/format'
import { shortenNumber } from 'common/util/formatNumber'
import { useId, useState } from 'react'
import { BsDropletHalf } from 'react-icons/bs'
import { useIsVisible } from 'web/hooks/use-is-visible'
import { primary, Sheet, tool } from './browse-controls'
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
export function Creator({ m }: { m: Contract }) {
  const url = m.creatorAvatarUrl
  return (
    <span title={'@' + m.creatorUsername} className="shrink-0">
      <Avatar
        noLink
        username={m.creatorUsername}
        size="xs"
        avatarUrl={
          url &&
          /^https:\/\/(lh3\.googleusercontent\.com|firebasestorage\.googleapis\.com|storage\.googleapis\.com)\//i.test(
            url
          )
            ? url
            : undefined
        }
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
export function Save({
  m,
  saved,
  save,
}: Pick<MarketProps, 'm' | 'saved' | 'save'>) {
  return (
    <button
      className={clsx(
        tool,
        '!w-9',
        saved ? 'text-primary-700' : 'text-ink-600'
      )}
      aria-pressed={saved}
      aria-label={
        (saved ? 'Remove saved market ' : 'Save market ') + m.question
      }
      onClick={save}
      title={saved ? 'Remove from saved' : 'Save market'}
    >
      <BookmarkIcon
        className={clsx('h-4 w-4', saved && 'fill-current')}
        aria-hidden
      />
    </button>
  )
}

export function CompactMarket({
  m,
  source,
  now,
  saved,
  save,
  open,
  cards,
}: MarketProps & { open: () => void; cards: boolean }) {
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
  const answer = price?.answer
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
  const saveButton = <Save m={m} saved={saved} save={save} />
  const question = (
    <span
      className={clsx(
        'text-ink-1000 group-hover:text-primary-700 line-clamp-2 text-left [overflow-wrap:anywhere]',
        cards
          ? 'text-[15px] font-semibold leading-5'
          : 'text-sm leading-[18px] sm:text-[15px] sm:leading-5'
      )}
    >
      {m.question}
    </span>
  )
  const summary = answer && (
    <span className="text-primary-700 block truncate text-left text-xs font-medium">
      {answer}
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
      <button
        className="group relative flex min-h-[164px] w-full min-w-0 flex-col justify-between gap-2 p-3 text-left focus-visible:ring-2 focus-visible:ring-inset"
        onClick={open}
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
        {stats}
        {price && m.outcomeType === 'BINARY' && (
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-6 right-0 w-[52%] [mask-image:linear-gradient(to_right,transparent,black_42%)]"
          >
            <Trend source={source} id={m.id} />
          </div>
        )}
      </button>
      <div className="absolute right-1 top-1">{saveButton}</div>
    </li>
  ) : (
    <li className="hover:bg-primary-50 focus-within:bg-primary-50 flex min-w-0 items-center rounded-md">
      <button
        onClick={open}
        className="group flex min-h-[40px] min-w-0 flex-1 flex-col items-start gap-0.5 py-1.5 text-xs tabular-nums focus-visible:ring-2 focus-visible:ring-inset sm:flex-row sm:items-center sm:gap-3 sm:px-2"
      >
        <span
          className="flex w-full min-w-0 items-start gap-2 sm:flex-1 sm:items-center sm:gap-3"
          title={m.question}
        >
          <Creator m={m} />
          <span className="min-w-0 flex-1">{question}</span>
        </span>
        <span className="text-ink-700 flex w-full min-w-0 items-center justify-end gap-2 sm:w-auto sm:gap-3">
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
              'items-center justify-end gap-1 sm:flex sm:w-[72px]',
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
          <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:w-[128px] sm:flex-none">
            {summary || <Change points={price?.change} />}
            <span className="shrink-0">{priceText}</span>
          </span>
          <span className="text-primary-700 border-primary-200 shrink-0 rounded-md border px-1.5 py-1 text-xs font-semibold">
            View
          </span>
        </span>
      </button>
      {saveButton}
    </li>
  )
}
export function MarketSheet({
  m,
  now,
  source,
  saved,
  save,
  close,
  hide,
}: MarketProps & { close: () => void; hide: (slug: string) => void }) {
  const state = statusOf(m, now)
  const price = state === 'Open' ? quote(m, now) : undefined
  const amount = liquidityOf(m)
  const host =
    source === 'dev'
      ? 'https://dev.manifold.markets'
      : 'https://manifold.markets'
  const href =
    host +
    '/' +
    encodeURIComponent(m.creatorUsername) +
    '/' +
    encodeURIComponent(m.slug)
  const answers = isMultiCpmm(m)
    ? [...(m.answers ?? [])].sort((a, b) => b.prob - a.prob)
    : []
  return (
    <Sheet
      title={source === 'dev' ? 'DEV market' : 'Market details'}
      close={close}
    >
      <div className="flex items-start gap-2">
        <h3 className="text-ink-1000 flex-1 text-lg font-bold leading-snug">
          {m.question}
        </h3>
        <Save m={m} saved={saved} save={save} />
      </div>
      <p className="text-ink-600 my-2 text-sm">
        @{m.creatorUsername} · {state}
        {m.resolution ? ' · ' + m.resolution : ''}
      </p>
      {price && m.outcomeType === 'BINARY' && (
        <>
          <div className="flex items-baseline gap-3">
            <strong className="text-xl">Yes {formatPercent(price.p)}</strong>
            <span>No {formatPercent(1 - price.p)}</span>
            <Change points={price.change} />
          </div>
          <Trend source={source} id={m.id} large />
        </>
      )}
      {m.outcomeType === 'POLL' &&
        m.options?.map((o) => (
          <p
            key={o.id}
            className="border-ink-200 flex justify-between gap-2 border-b py-2 text-sm"
          >
            {o.text}
            <strong className="shrink-0">
              {o.votes} {o.votes === 1 ? 'vote' : 'votes'}
            </strong>
          </p>
        ))}
      {answers.length > 0 && (
        <div className="my-2">
          {answers.map((a) => (
            <p
              key={a.id}
              className="border-ink-200 flex justify-between gap-3 border-b py-2 text-sm"
            >
              {a.text}
              <strong className="shrink-0">
                {a.resolution ||
                  (state === 'Open' &&
                  Number.isFinite(a.prob) &&
                  a.prob >= 0 &&
                  a.prob <= 1
                    ? formatPercent(a.prob)
                    : '—')}
              </strong>
            </p>
          ))}
        </div>
      )}
      <dl className="my-4 grid grid-cols-[auto_1fr] gap-1 text-sm">
        {m.mechanism === 'perp' && (
          <>
            <dt>Last oracle price</dt>
            <dd className="text-right">
              {formatOraclePrice(
                m.oracleFeedId,
                m.oraclePrice,
                inferPriceDecimals([m.oraclePrice])
              )}
            </dd>
            {m.oraclePriceTime != null &&
              Number.isFinite(m.oraclePriceTime) && (
                <>
                  <dt>Updated</dt>
                  <dd className="text-right">
                    {new Date(m.oraclePriceTime).toLocaleString()}
                  </dd>
                </>
              )}
          </>
        )}
        <dt>{m.outcomeType === 'POLL' ? 'Voters' : 'Traders'}</dt>
        <dd className="text-right">
          {Number.isFinite(m.uniqueBettorCount)
            ? m.uniqueBettorCount.toLocaleString('en-US')
            : '—'}
        </dd>
        {amount != null && (
          <>
            <dt>
              {isMultiCpmm(m)
                ? 'Liquidity per answer'
                : m.mechanism === 'perp'
                ? 'Backing pool'
                : 'Liquidity'}
            </dt>
            <dd className="text-right">
              Ṁ{amount.toLocaleString('en-US', { maximumFractionDigits: 0 })}
            </dd>
          </>
        )}
        {m.closeTime != null && (
          <>
            <dt>Close time</dt>
            <dd className="text-right">
              {new Date(m.closeTime).toLocaleString()}
            </dd>
          </>
        )}
      </dl>
      {!!m.groupSlugs?.length && (
        <details className="my-4 text-sm">
          <summary className="text-ink-700 cursor-pointer">
            Hide a topic from this feed
          </summary>
          <div className="my-1 flex flex-wrap gap-1">
            {m.groupSlugs.map((s) => (
              <button
                key={s}
                className={clsx(tool, 'bg-canvas-50 px-2')}
                onClick={() => {
                  hide(s)
                  close()
                }}
              >
                Hide {s}
              </button>
            ))}
          </div>
        </details>
      )}
      <div className="bg-canvas-0 sticky -bottom-4 flex flex-wrap items-center justify-between gap-2 py-2">
        <button
          className="text-primary-700 py-2 text-sm font-semibold"
          onClick={close}
        >
          Back
        </button>
        <a
          className={clsx(primary, 'flex items-center gap-1')}
          href={href}
          target="_blank"
          rel="noreferrer noopener"
        >
          Open on {source === 'dev' ? 'DEV' : 'Manifold'}{' '}
          <ExternalLinkIcon className="h-4 w-4" aria-hidden />
        </a>
      </div>
    </Sheet>
  )
}
