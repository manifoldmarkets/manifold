import clsx from 'clsx'
import { ReactNode } from 'react'
import {
  LuCloudRain,
  LuSun,
  LuTrendingUp,
  LuTrendingDown,
} from 'react-icons/lu'

import {
  PracticeSide,
  practiceQuote,
  STARTING_FORECAST,
} from 'common/practice-market'
import {
  formatMoney,
  formatMoneyPrecise,
  formatPercent,
} from 'common/util/format'

import { ForecastChart } from './forecast-chart'

export const sides = ['YES', 'NO'] as const
export type Example = {
  cost: number
  yes: NonNullable<ReturnType<typeof practiceQuote>>
  no: NonNullable<ReturnType<typeof practiceQuote>>
  choice?: PracticeSide
  result?: PracticeSide
  pick: (side: PracticeSide) => void
  resolve: (side: PracticeSide) => void
}
export const label = (side: PracticeSide) => (side === 'YES' ? 'Yes' : 'No')
export const weather = (side: PracticeSide) => (side === 'YES' ? 'Rain' : 'Dry')
export const chance = formatPercent(STARTING_FORECAST)
export const otherChance = formatPercent(1 - STARTING_FORECAST)
export const money = (value: number) =>
  Number.isInteger(value) ? formatMoney(value) : formatMoneyPrecise(value)
export const quoteFor = (example: Example, side: PracticeSide) =>
  side === 'YES' ? example.yes : example.no
export const focus =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas-0'
export const box = 'border-ink-200 bg-canvas-0 rounded-2xl border'
export const hint = 'text-ink-700 text-sm leading-5'
export const title =
  'text-ink-1000 text-xl font-semibold leading-tight tracking-tight sm:text-2xl'
export const ink = (s: PracticeSide) =>
  s === 'YES' ? 'text-teal-700' : 'text-scarlet-700'
export const shade = (s: PracticeSide) =>
  s === 'YES' ? 'bg-teal-500/10' : 'bg-scarlet-500/10'
export function Sky({
  side,
  className,
}: {
  side: PracticeSide
  className?: string
}) {
  const Icon = side === 'YES' ? LuCloudRain : LuSun
  return <Icon aria-hidden className={clsx('shrink-0', className)} />
}

export function Hero({
  example,
  move = false,
  children,
}: {
  example: Example
  move?: boolean | 'explain'
  children?: ReactNode
}) {
  const { choice } = example
  const value =
    move && choice ? quoteFor(example, choice).forecast : STARTING_FORECAST
  const delta = Math.round((value - STARTING_FORECAST) * 100)
  const Trend = delta < 0 ? LuTrendingDown : LuTrendingUp
  const explain = move === 'explain'
  return (
    <section className={clsx(box, 'pt-4 [@media(max-height:730px)]:pt-2')}>
      <div className="px-4">
        <h2 className={title}>Will it rain tomorrow?</h2>
        <div className="mt-2 flex flex-wrap items-center gap-2 [@media(max-height:730px)]:mt-0.5">
          {explain && choice && (
            <span className="text-ink-600 flex items-center gap-2 text-lg tabular-nums">
              {chance}
              <Trend aria-hidden className={clsx('h-5 w-5', ink(choice))} />
              <span className="sr-only">to</span>
            </span>
          )}
          <span
            key={value}
            className={clsx(
              'text-3xl font-semibold tabular-nums [@media(max-height:730px)]:text-2xl',
              explain && choice
                ? [ink(choice), 'motion-safe:animate-slide-up-and-fade']
                : 'text-primary-700'
            )}
          >
            {formatPercent(value)}
          </span>
          <span className="text-ink-700 text-sm">
            {delta && !explain ? 'after your trade' : 'chance of rain'}
          </span>
          {!explain && choice && delta !== 0 && (
            <span
              className={clsx(
                'ml-auto inline-flex items-center gap-1 text-sm font-semibold',
                ink(choice)
              )}
            >
              <Trend aria-hidden />
              {delta > 0 ? '+' : ''}
              {delta} pts
            </span>
          )}
        </div>
        <div className="mt-1 [@media(max-height:730px)]:mt-0">
          <ForecastChart forecast={value} highlightTrade={explain} />
        </div>
        <div className="text-ink-600 flex justify-between pb-3 text-xs [@media(max-height:730px)]:pb-1">
          <span>Yesterday</span>
          <span>{delta ? (explain ? 'Your bet' : 'Your trade') : 'Now'}</span>
        </div>
      </div>
      {children && (
        <div className="border-ink-100 bg-canvas-50 space-y-2 rounded-b-2xl border-t p-3 [@media(max-height:730px)]:py-2">
          {children}
        </div>
      )}
    </section>
  )
}

export function Question({ children }: { children?: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <h2 className={title}>Will it rain tomorrow?</h2>
      <p className={hint}>
        {children ?? (
          <>
            The market gives rain a{' '}
            <strong className="text-primary-700">{chance} chance.</strong>
          </>
        )}
      </p>
    </div>
  )
}

export function Picks({
  example,
  children,
  solid = false,
  vertical = false,
}: {
  example: Example
  children: (side: PracticeSide, quote: Example['yes']) => ReactNode
  solid?: boolean
  vertical?: boolean
}) {
  return (
    <div
      role="group"
      aria-label="Try a prediction"
      className={clsx('grid gap-2', !vertical && 'grid-cols-2')}
    >
      {sides.map((side) => {
        const selected = example.choice === side
        return (
          <button
            key={side}
            type="button"
            aria-pressed={selected}
            onClick={() => example.pick(side)}
            className={clsx(
              focus,
              'relative flex min-h-[44px] min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl border px-1.5 py-2.5 text-sm font-semibold tabular-nums transition-colors',
              solid || selected
                ? side === 'YES'
                  ? 'text-ink-0 border-transparent bg-teal-700 hover:bg-teal-800'
                  : 'bg-scarlet-700 text-ink-0 hover:bg-scarlet-800 border-transparent'
                : [
                    shade(side),
                    ink(side),
                    side === 'YES'
                      ? 'border-teal-500/25 hover:bg-teal-500/20'
                      : 'border-scarlet-500/25 hover:bg-scarlet-500/20',
                  ],
              selected &&
                'ring-ink-800 ring-offset-canvas-0 ring-1 ring-offset-2'
            )}
          >
            {children(side, quoteFor(example, side))}
          </button>
        )
      })}
    </div>
  )
}

export function SideName({ side }: { side: PracticeSide }) {
  return (
    <span className="inline-flex items-center justify-center gap-1.5">
      <Sky side={side} className="h-4 w-4" />
      {label(side)} · {weather(side)}
    </span>
  )
}

export function Toggle({
  example,
  initial = 'YES',
}: {
  example: Example
  initial?: PracticeSide
}) {
  return (
    <Picks example={{ ...example, choice: example.choice ?? initial }}>
      {(side) => <SideName side={side} />}
    </Picks>
  )
}

export function Receipt({ example }: { example: Example }) {
  const { choice, result, cost, resolve } = example
  if (!choice || !result) return null
  const quote = quoteFor(example, choice)
  const won = choice === result
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-1 text-sm">
        <span className="text-ink-900 font-medium">
          You put {money(cost)} on {label(choice)}
        </span>
        <span className="text-ink-600 text-xs">Try either result</span>
      </div>
      <div
        className="bg-canvas-100 grid grid-cols-2 gap-1 rounded-xl p-1"
        role="group"
        aria-label="Tomorrow’s weather"
      >
        {sides.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => resolve(s)}
            aria-pressed={result === s}
            className={clsx(
              focus,
              'flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg text-sm font-semibold transition-colors',
              result === s
                ? 'bg-canvas-0 text-primary-700 shadow-sm'
                : 'text-ink-700 hover:text-ink-900'
            )}
          >
            <Sky side={s} className="h-4 w-4" />
            {s === 'YES' ? 'It rains' : 'It stays dry'}
          </button>
        ))}
      </div>
      <div
        aria-live="polite"
        className="text-ink-900 flex flex-wrap justify-between gap-1 text-sm font-semibold tabular-nums"
      >
        <span>You get {money(won ? quote.payout : 0)} back</span>
        <span className={won ? 'text-teal-700' : 'text-scarlet-700'}>
          {won
            ? '+' + money(quote.profit) + ' profit'
            : '−' + money(cost) + ' loss'}
        </span>
      </div>
    </div>
  )
}
