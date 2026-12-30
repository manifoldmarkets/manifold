import { CalendarIcon, UsersIcon } from '@heroicons/react/outline'
import clsx from 'clsx'
import type { Contract } from 'common/contract'
export function Change({ points }: { points?: number }) {
  if (!points) return null
  return (
    <span
      className={clsx(
        'whitespace-nowrap text-xs font-semibold tabular-nums',
        points > 0 ? 'text-teal-700' : 'text-scarlet-700'
      )}
    >
      <span aria-hidden>{points > 0 ? '▲' : '▼'} </span>
      <span className="sr-only">{points > 0 ? 'Up' : 'Down'} </span>
      {Math.abs(points)} {Math.abs(points) === 1 ? 'pt' : 'pts'}
      <span className="sr-only"> in 24 hours</span>
    </span>
  )
}

const closingDate = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
export function Metadata({ contract: c }: { contract: Contract }) {
  return (
    <div className="text-ink-600 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:text-sm">
      {Number.isFinite(c.uniqueBettorCount) && c.uniqueBettorCount >= 0 && (
        <span className="inline-flex items-center gap-1">
          <UsersIcon aria-hidden className="h-4 w-4" />
          {c.uniqueBettorCount.toLocaleString('en-US')}{' '}
          {c.uniqueBettorCount === 1 ? 'trader' : 'traders'}
        </span>
      )}
      {c.closeTime && Number.isFinite(new Date(c.closeTime).getTime()) ? (
        <span className="inline-flex items-center gap-1">
          <CalendarIcon aria-hidden className="h-4 w-4" />
          <span className="sr-only">Closes </span>
          {closingDate.format(c.closeTime)}
        </span>
      ) : null}
    </div>
  )
}
