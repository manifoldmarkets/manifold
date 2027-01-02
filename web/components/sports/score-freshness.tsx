import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { InformationCircleIcon } from '@heroicons/react/outline'
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react'
import { scoreAge, scoreAgeLabel } from 'common/sports-score-freshness'

function useScoreAge(updatedTime?: number | null) {
  const [now, setNow] = useState<number>()
  useEffect(() => {
    // A new observation can cross a minute boundary between timer ticks.
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(timer)
  }, [updatedTime])
  const age = now === undefined ? null : scoreAge(updatedTime, now)
  const label =
    now === undefined ? 'Scores are delayed' : scoreAgeLabel(updatedTime, now)
  return { age, label, now }
}

/** A preview is already a button, so its score age is plain text. */
export function ScoreAge({ updatedTime }: { updatedTime?: number | null }) {
  const { age, label, now } = useScoreAge(updatedTime)
  if (now === undefined) return null
  return (
    <span className="whitespace-nowrap text-[11px] font-normal">
      <span aria-hidden>
        {age ? `Updated ${age} ago` : 'Update time unknown'}
      </span>
      <span className="sr-only">{label}</span>
    </span>
  )
}

/**
 * How old a live score is, as "5m ago" with an (i) that explains the delay.
 * Without a provider time it's the (i) alone. Portalled disclosure works with
 * touch and keyboard and escapes card clipping.
 */
export function ScoreFreshness({
  updatedTime,
  className,
}: {
  updatedTime?: number | null
  className?: string
}) {
  const { age, label, now } = useScoreAge(updatedTime)
  return (
    <Popover
      className={clsx(
        'text-ink-500 relative shrink-0 text-[11px] font-normal',
        className
      )}
    >
      <PopoverButton
        onClick={(e) => e.stopPropagation()}
        aria-label={label}
        title={label}
        className="hover:text-ink-800 flex items-center gap-1 whitespace-nowrap rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        {age !== null && <span aria-hidden>{age} ago</span>}
        <InformationCircleIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      </PopoverButton>
      <PopoverPanel
        portal
        anchor={{ to: 'bottom start', gap: 8, padding: 8 }}
        className="bg-canvas-0 border-ink-200 text-ink-700 z-[70] w-56 rounded-lg border p-3 text-xs shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        Scores are delayed snapshots, not a real-time feed. The game may have
        moved on.
        {age !== null && updatedTime != null ? (
          <p className="mt-2">
            Provider update:{' '}
            <time dateTime={new Date(updatedTime).toISOString()}>
              {new Date(updatedTime).toLocaleString(undefined, {
                timeZoneName: 'short',
              })}
            </time>
            .
          </p>
        ) : (
          now !== undefined && (
            <p className="mt-2">The provider didn't say when it updated.</p>
          )
        )}
      </PopoverPanel>
    </Popover>
  )
}
