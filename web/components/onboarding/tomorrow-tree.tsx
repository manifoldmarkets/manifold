import clsx from 'clsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { LuCheck, LuX } from 'react-icons/lu'

import type { PracticeSide } from 'common/practice-market'
import { usePrefersReducedMotion } from 'web/hooks/use-prefers-reduced-motion'
import {
  Example,
  Hero,
  Sky,
  chance,
  focus,
  hint,
  ink,
  label,
  money,
  quoteFor,
  shade,
  sides,
} from './example-parts'
import styles from './tomorrow-tree.module.css'

type Picked = {
  side: PracticeSide
  cost: number
  profit: number
  payout: number
}

function Outcomes({
  active,
  both = false,
}: {
  active: PracticeSide
  both?: boolean
}) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 300 25"
      preserveAspectRatio="none"
      fill="none"
      strokeWidth="1.7"
      className="h-6 w-full [@media(max-height:730px)]:h-4"
    >
      {sides.map((side) => {
        const path =
          side === 'YES'
            ? 'M150 0V5Q150 12 142 12H81Q73 12 73 20V25'
            : 'M150 0V5Q150 12 158 12H219Q227 12 227 20V25'
        return (
          <g key={side}>
            <path d={path} className="stroke-ink-200" />
            {(both || side === active) && (
              <path
                d={path}
                pathLength="1"
                className={clsx(
                  'stroke-primary-500',
                  styles.branch,
                  both && side === 'NO' && styles.later
                )}
              />
            )}
          </g>
        )
      })}
    </svg>
  )
}

const forecastLabel = (side: PracticeSide) =>
  side === 'YES' ? 'It rains' : 'It stays dry'

function Amount({ pick, won }: { pick: Picked; won: boolean }) {
  return (
    <span
      className={clsx(
        'font-semibold tabular-nums',
        won ? 'text-teal-700' : 'text-scarlet-700'
      )}
    >
      {won
        ? '+' + money(pick.profit) + ' profit'
        : '−' + money(pick.cost) + ' loss'}
    </span>
  )
}

// A single animation advances once. A manual choice removes it, as does
// resetting or changing the prediction. Reduced motion leaves both tabs manual.
function GuidedOutcome({ pick }: { pick: Picked }) {
  const [selected, select] = useState<PracticeSide>()
  const weather = selected ?? 'YES'
  const won = pick.side === weather
  const Icon = won ? LuCheck : LuX
  return (
    <>
      <Outcomes active={weather} />
      <div
        className={clsx(styles.weather, 'grid grid-cols-2 gap-2')}
        role="group"
        aria-label="Tomorrow’s weather"
      >
        {sides.map((s) => (
          <button
            type="button"
            key={s}
            aria-pressed={s === weather}
            onClick={() => select(s)}
            className={clsx(
              focus,
              'relative flex min-h-[44px] items-center justify-center gap-2 overflow-hidden rounded-xl border text-sm font-semibold transition-colors focus-visible:ring-inset focus-visible:!ring-offset-0',
              s === weather
                ? 'border-primary-500/70 text-primary-700 bg-primary-500/10'
                : 'border-ink-200 text-ink-700 hover:bg-canvas-50'
            )}
          >
            <Sky
              side={s}
              className={clsx(
                'h-5 w-5',
                s === 'YES' ? 'text-primary-600' : 'text-sienna-600'
              )}
            />
            {forecastLabel(s)}
            {!selected && s === 'YES' && (
              <span
                aria-hidden
                className={clsx(
                  styles.progress,
                  'bg-primary-500 absolute inset-x-0 bottom-0 h-0.5'
                )}
                onAnimationEnd={() => select('NO')}
              />
            )}
          </button>
        ))}
      </div>
      <div aria-live="polite" aria-atomic="true" className="mt-2">
        <div
          key={weather}
          className={clsx(
            styles.result,
            selected === undefined && styles.initial,
            'flex items-center gap-2.5 rounded-xl p-3 [@media(max-height:730px)]:py-2',
            won ? 'bg-teal-500/10' : 'bg-scarlet-500/10'
          )}
        >
          <span
            aria-hidden
            className={clsx(
              'text-ink-0 flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
              won ? 'bg-teal-700' : 'bg-scarlet-700'
            )}
          >
            <Icon className="h-5 w-5" strokeWidth={2.5} />
          </span>
          <div>
            <span className="sr-only">{forecastLabel(weather)}. </span>
            <p className="text-lg leading-6">
              <Amount pick={pick} won={won} />
            </p>
            <p className="text-ink-800 text-sm">
              {won ? (
                <>You get {money(pick.payout)} back in total.</>
              ) : (
                <>You lose your entire {money(pick.cost)} bet.</>
              )}
            </p>
          </div>
        </div>
      </div>
    </>
  )
}

function CompareOutcomes({ pick }: { pick: Picked }) {
  return (
    <>
      <Outcomes active="YES" both />
      <div className="grid grid-cols-2 gap-2" aria-live="polite">
        {sides.map((side) => {
          const won = pick.side === side
          return (
            <div
              key={side}
              className={clsx(
                styles.card,
                side === 'NO' && styles.later,
                'flex flex-col items-center gap-1 rounded-xl border px-1 py-3 text-center [@media(max-height:730px)]:py-2',
                won
                  ? 'border-teal-500/25 bg-teal-500/5'
                  : 'border-scarlet-500/25 bg-scarlet-500/5'
              )}
            >
              <Sky
                side={side}
                className={clsx(
                  'mb-0.5 h-7 w-7 [@media(max-height:730px)]:h-5 [@media(max-height:730px)]:w-5',
                  side === 'YES' ? 'text-primary-600' : 'text-sienna-600'
                )}
              />
              <span className="text-ink-800 text-sm font-medium">
                {forecastLabel(side)}
              </span>
              <p className="text-base leading-6 min-[360px]:text-lg">
                <Amount pick={pick} won={won} />
              </p>
              <span className={hint}>{money(won ? pick.payout : 0)} back</span>
            </div>
          )
        })}
      </div>
    </>
  )
}

// The bottom sheet is anchored to the screen. Animate the measured height
// in both directions so a retry doesn't jump down by the height of the tree.
function useTreeHeight(open: boolean, reduced: boolean) {
  const stage = useRef<HTMLDivElement>(null)
  const previous = useRef<number>()
  useLayoutEffect(() => {
    const el = stage.current
    if (!el) return
    const from = previous.current
    const to = el.offsetHeight
    previous.current = to
    if (!from || from === to || reduced || !el.animate) return
    const animation = el.animate(
      [{ height: from + 'px' }, { height: to + 'px' }],
      {
        duration: open ? 420 : 260,
        easing: 'cubic-bezier(.32,0,.18,1)',
      }
    )
    return () => {
      if (animation.playState === 'running')
        previous.current = el.getBoundingClientRect().height
      animation.cancel()
    }
  }, [open, reduced])
  return stage
}

export function TomorrowTree({
  example: e,
  compare = false,
  move = false,
}: {
  example: Example
  compare?: boolean
  move?: boolean
}) {
  const selected = e.choice
  const [replay, setReplay] = useState(0)
  const reduced = usePrefersReducedMotion()
  const [settled, setSettled] = useState(false)
  // On the first pick leave the chart in place while its last segment moves.
  // A direct switch keeps the tree open, and a retry cancels the pending reveal.
  useEffect(() => {
    if (!selected) {
      setSettled(false)
      return
    }
    if (!move || reduced || settled) return
    const timer = window.setTimeout(() => setSettled(true), 900)
    return () => window.clearTimeout(timer)
  }, [selected, move, reduced, settled])
  const open = !!selected && (!move || reduced || settled)
  const stage = useTreeHeight(open, reduced)
  const pick = selected && {
    side: selected,
    cost: e.cost,
    ...quoteFor(e, selected),
  }
  return (
    <>
      <Hero example={e} move={move ? 'explain' : false}>
        <div className="text-ink-800 text-center text-sm font-medium">
          {selected && move ? (
            <span role="status">
              Your <strong>{money(e.cost)}</strong>{' '}
              <strong className={ink(selected)}>{label(selected)}</strong> bet{' '}
              {selected === 'YES' ? 'raised' : 'lowered'} the forecast.
              <span className="sr-only">
                {' '}
                From {chance} to{' '}
                {Math.round(quoteFor(e, selected).forecast * 100)}%.
              </span>
            </span>
          ) : selected ? (
            <>
              You put <strong>{money(e.cost)}</strong> on{' '}
              <strong className={ink(selected)}>{label(selected)}</strong>
            </>
          ) : (
            <>
              Make a <strong>{money(e.cost)}</strong> practice prediction
            </>
          )}
        </div>
        <div
          className="grid grid-cols-2 gap-2"
          role="group"
          aria-label="Choose a prediction"
        >
          {sides.map((side) => {
            const active = selected === side
            return (
              <button
                key={side}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  if (active) setReplay((n) => n + 1)
                  else e.pick(side)
                }}
                className={clsx(
                  focus,
                  'flex min-h-[48px] items-center justify-center gap-2 rounded-xl border text-base font-semibold transition-colors [@media(max-height:730px)]:min-h-[44px]',
                  !selected || active
                    ? side === 'YES'
                      ? 'text-ink-0 border-transparent bg-teal-700 hover:bg-teal-800'
                      : 'bg-scarlet-700 text-ink-0 hover:bg-scarlet-800 border-transparent'
                    : [
                        shade(side),
                        ink(side),
                        'border-transparent hover:border-current',
                      ]
                )}
              >
                <Sky side={side} className="h-5 w-5" />
                {label(side)}
              </button>
            )
          })}
        </div>
      </Hero>
      <div ref={stage} className="min-h-[48px] overflow-hidden">
        {pick && (
          <p className="text-ink-700 motion-safe:animate-slide-up-and-fade text-center text-sm font-semibold">
            Tomorrow
          </p>
        )}
        {open && pick ? (
          <div className={styles.reveal} key={pick.side + replay}>
            {compare ? (
              <CompareOutcomes pick={pick} />
            ) : (
              <GuidedOutcome pick={pick} />
            )}
          </div>
        ) : (
          !pick && (
            <p className={clsx(hint, 'px-1 py-1 text-center')}>
              Traders put the chance of rain at {chance}.<br />
              Pick a side to see what happens.
            </p>
          )
        )}
      </div>
    </>
  )
}
