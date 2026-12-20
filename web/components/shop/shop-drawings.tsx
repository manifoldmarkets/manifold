import clsx from 'clsx'
import Link from 'next/link'
import { ChevronRightIcon } from '@heroicons/react/solid'
import { FaGift, FaHeart } from 'react-icons/fa6'
import type { APIResponse } from 'common/api/schema'
import { charities } from 'common/charity'
import { getTotalPrizePool } from 'common/sweepstakes'
import { DAY_MS, HOUR_MS, MINUTE_MS } from 'common/util/time'
import { DrawingStatus, useDrawingStatus } from 'web/hooks/use-drawing-status'

type Drawing = {
  kind: 'prize' | 'charity'
  status: DrawingStatus
  closeTime: number
  amount: number
  entries: number
  result?: string
}

const themes = {
  prize: {
    title: 'Prize Drawing',
    icon: FaGift,
    accent: 'text-indigo-600 dark:text-indigo-300',
    tint: 'bg-indigo-50 dark:bg-indigo-900/40',
  },
  charity: {
    title: 'Charity Giveaway',
    icon: FaHeart,
    accent: 'text-teal-700',
    tint: 'bg-teal-50',
  },
}

export function ShopDrawings(props: {
  prize?: APIResponse<'get-sweepstakes'>
  charity?: APIResponse<'get-charity-giveaway'>
  loading: boolean
}) {
  const { prize, charity, loading } = props
  const sweepstakes = prize?.sweepstakes
  const giveaway = charity?.giveaway
  const prizeTime = useDrawingStatus(sweepstakes?.closeTime)
  const charityTime = useDrawingStatus(giveaway?.closeTime)
  const drawings: Drawing[] = []

  if (sweepstakes && prizeTime.status) {
    drawings.push({
      kind: 'prize',
      status: prizeTime.status,
      closeTime: sweepstakes.closeTime,
      amount: getTotalPrizePool(sweepstakes.prizes),
      entries: prize.totalTickets,
      result: sweepstakes.winningTicketIds?.length
        ? 'Winners selected'
        : undefined,
    })
  }
  if (giveaway && charityTime.status) {
    const recipient =
      charities.find((c) => c.id === charity.winningCharity)?.name ??
      charity.winningCharity
    drawings.push({
      kind: 'charity',
      status: charityTime.status,
      closeTime: giveaway.closeTime,
      amount: giveaway.prizeAmountUsd,
      entries: charity.totalTickets,
      result: giveaway.winningTicketId
        ? [recipient, charity.winner && `Won by @${charity.winner.username}`]
            .filter(Boolean)
            .join(' · ') || 'Winner selected'
        : undefined,
    })
  }

  const featured = drawings.filter((d) => d.status !== 'archived')
  const archived = drawings.filter((d) => d.status === 'archived')
  if (!drawings.length && !loading) return null

  return (
    <section aria-label="Drawings" className="mt-3 space-y-3">
      {featured.length > 0 && (
        <div
          className={clsx(
            'grid gap-3',
            featured.length === 2 && 'sm:grid-cols-2'
          )}
        >
          {featured.map((drawing) => (
            <DrawingCard
              key={drawing.kind}
              drawing={drawing}
              now={drawing.kind === 'prize' ? prizeTime.now : charityTime.now}
            />
          ))}
        </div>
      )}
      {loading && !featured.length && (
        <div className="bg-canvas-100 h-12 animate-pulse rounded-xl" />
      )}
      {archived.length > 0 && (
        <div className="divide-ink-200 border-ink-200 bg-canvas-0 divide-y overflow-hidden rounded-xl border">
          {archived.map(({ kind, closeTime }) => {
            const { title, icon: Icon, accent } = themes[kind]
            return (
              <Link
                key={kind}
                href={`/${kind}`}
                className="hover:bg-canvas-50 flex items-center gap-1.5 px-2 py-3 text-xs focus-visible:outline-offset-[-2px] min-[360px]:gap-2 min-[360px]:px-3 min-[360px]:text-sm sm:px-4"
              >
                <Icon className={clsx('h-4 w-4 shrink-0', accent)} />
                <span className="font-medium">{title}</span>
                <span className="text-ink-600 ml-auto whitespace-nowrap text-xs">
                  Ended{' '}
                  {new Date(closeTime).toLocaleDateString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                  })}
                </span>
                <ChevronRightIcon className="text-ink-500 h-4 w-4 shrink-0" />
              </Link>
            )
          })}
        </div>
      )}
    </section>
  )
}

function timeLeft(ms: number) {
  const days = Math.floor(ms / DAY_MS)
  const hours = Math.floor((ms % DAY_MS) / HOUR_MS)
  const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS)
  if (days) return `${days}d ${hours}h`
  if (hours) return `${hours}h ${minutes}m`
  return minutes ? `${minutes}m` : '<1m'
}

function DrawingCard({ drawing, now }: { drawing: Drawing; now: number }) {
  const { kind, status, amount, entries, closeTime, result } = drawing
  const { title, icon: Icon, accent, tint } = themes[kind]
  const live = status === 'live'
  const stats = [
    {
      label: kind === 'charity' && result ? 'Donated' : 'Prize pool',
      value: `$${amount.toLocaleString()}`,
    },
    { label: 'Entries', value: Math.round(entries).toLocaleString() },
    ...(live ? [{ label: 'Time left', value: timeLeft(closeTime - now) }] : []),
  ]
  return (
    <Link
      href={`/${kind}`}
      className="border-ink-200 bg-canvas-0 hover:border-ink-300 group flex min-w-0 flex-col gap-3 rounded-xl border p-4 transition-shadow hover:shadow-sm"
    >
      <div className="flex items-center gap-2">
        <span className={clsx('rounded-lg p-2', accent, tint)}>
          <Icon className="h-4 w-4" />
        </span>
        <h2 className="font-semibold">{title}</h2>
        <span
          className={clsx(
            'ml-auto rounded-full px-2 py-0.5 text-xs font-medium',
            live ? 'bg-teal-50 text-teal-700' : 'bg-ink-100 text-ink-600'
          )}
        >
          {live ? 'Live' : 'Ended'}
        </span>
      </div>
      <dl className="flex flex-wrap justify-between gap-1">
        {stats.map(({ label, value }) => (
          <div key={label} className="flex flex-col-reverse">
            <dt className="text-ink-600 text-xs">{label}</dt>
            <dd
              className={clsx(
                'whitespace-nowrap font-semibold tabular-nums',
                entries >= 1_000_000 ? 'text-base' : 'text-lg'
              )}
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {!live && (
        <p className="text-ink-600 break-words text-sm">
          {result ?? 'Results pending'}
        </p>
      )}
      <div
        className={clsx(
          'border-ink-100 mt-auto flex items-center justify-between border-t pt-2 text-sm font-semibold',
          accent
        )}
      >
        {live
          ? kind === 'prize'
            ? 'Enter drawing'
            : 'View giveaway'
          : 'View results'}
        <ChevronRightIcon className="h-5 w-5 transition-transform group-hover:translate-x-0.5" />
      </div>
    </Link>
  )
}
