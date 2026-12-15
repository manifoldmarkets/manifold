import clsx from 'clsx'
import { useState } from 'react'
import { LuCloudRain, LuSun, LuRotateCcw } from 'react-icons/lu'

import {
  PRACTICE_COST,
  PracticeSide,
  practiceQuote,
  STARTING_FORECAST,
} from 'common/practice-market'
import {
  formatMoney,
  formatMoneyPrecise,
  formatPercent,
} from 'common/util/format'
import { Button } from 'web/components/buttons/button'
import { track } from 'web/lib/service/analytics'
import { ForecastChart } from './forecast-chart'

const examples = (['YES', 'NO'] as const).map((side) => ({
  side,
  quote: practiceQuote(side),
}))

export function WelcomeGuide(props: {
  guide: 'a' | 'b'
  firstBet: boolean
  onNext: () => void
  onSkip: () => void
}) {
  const { guide, firstBet, onNext, onSkip } = props
  const [choice, setChoice] = useState<PracticeSide>()
  const [weather, setWeather] = useState<PracticeSide>()
  const quote = choice && practiceQuote(choice)
  const compact = guide === 'b'
  const won = choice === weather
  const forecast = quote?.forecast ?? STARTING_FORECAST
  const delta = Math.round((forecast - STARTING_FORECAST) * 100)
  return (
    <div className="motion-safe:animate-slide-up-and-fade flex min-h-0 flex-col gap-4">
      <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain">
        <div className="text-ink-600 min-h-6 flex items-center justify-between gap-1 pr-7 text-sm">
          <span className="text-primary-600 font-semibold">
            {compact ? 'How it works' : 'Practice market'}
          </span>
          {quote ? (
            <button
              type="button"
              onClick={() => {
                setChoice(undefined)
                setWeather(undefined)
              }}
              className="flex items-center gap-1 hover:underline"
            >
              <LuRotateCcw /> Start over
            </button>
          ) : (
            !compact && <span className="text-xs">No mana spent</span>
          )}
        </div>
        <div className="border-ink-200 bg-canvas-0 overflow-hidden rounded-2xl border">
          <div className="p-4 pb-0">
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-ink-1000 text-xl font-semibold leading-tight sm:text-2xl">
                Will it rain tomorrow?
              </h2>
              <span className="bg-primary-500/10 text-primary-600 dark:text-primary-400 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                {weather === 'NO' ? (
                  <LuSun aria-hidden className="h-6 w-6" />
                ) : (
                  <LuCloudRain aria-hidden className="h-6 w-6" />
                )}
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2 tabular-nums">
              <span className="text-primary-600 text-3xl font-semibold tracking-tight">
                {formatPercent(forecast)}
              </span>
              <span className="text-ink-600 text-sm">chance of rain</span>
              {!!delta && (
                <span
                  className={clsx(
                    'ml-auto text-sm font-semibold',
                    delta > 0
                      ? 'text-teal-700 dark:text-teal-400'
                      : 'text-scarlet-600 dark:text-scarlet-400'
                  )}
                >
                  {delta > 0 ? '+' : ''}
                  {delta} pts
                </span>
              )}
            </div>
            <ForecastChart forecast={forecast} />
            <div className="text-ink-500 flex justify-between pb-3 text-xs">
              <span>Yesterday</span>
              <span>{quote ? 'Your prediction' : 'Now'}</span>
            </div>
          </div>
          {compact ? (
            <div className="border-ink-100 bg-canvas-50 border-t p-3 text-sm">
              <p className="text-ink-600 mb-2 text-xs">
                If you spend {formatMoney(PRACTICE_COST)} and get it right
              </p>
              <div className="grid grid-cols-2 gap-2">
                {examples.map(
                  ({ side, quote }) =>
                    quote && (
                      <div
                        key={side}
                        className={clsx(
                          'rounded-lg px-2 py-2',
                          side === 'YES'
                            ? 'bg-teal-600/10 text-teal-700 dark:text-teal-400'
                            : 'bg-scarlet-500/10 text-scarlet-600 dark:text-scarlet-400'
                        )}
                      >
                        <p className="font-semibold">
                          {side === 'YES' ? 'Yes · Rain' : 'No · Dry'}
                        </p>
                        <p className="text-ink-800 mt-0.5 text-xs tabular-nums">
                          {formatMoneyPrecise(quote.payout)} back
                        </p>
                      </div>
                    )
                )}
              </div>
            </div>
          ) : (
            <div className="bg-canvas-50 border-ink-100 border-t p-3">
              {quote ? (
                <div className="space-y-3">
                  <div className="text-ink-700 flex items-center justify-between gap-1 text-sm">
                    <span>
                      You bought{' '}
                      <strong>{choice === 'YES' ? 'Yes' : 'No'}</strong> for{' '}
                      {formatMoney(PRACTICE_COST)}
                    </span>
                    <span className="text-ink-600 text-xs">Practice</span>
                  </div>
                  <div
                    className="grid grid-cols-2 gap-2"
                    role="group"
                    aria-label="Try either result"
                  >
                    {(['YES', 'NO'] as const).map((side) => (
                      <button
                        key={side}
                        type="button"
                        aria-pressed={weather === side}
                        className={clsx(
                          'flex min-h-[60px] items-center justify-center gap-2 rounded-lg text-sm font-semibold transition-colors',
                          weather === side
                            ? 'bg-primary-600 text-white'
                            : 'bg-canvas-0 text-ink-700 ring-ink-200 ring-1 ring-inset'
                        )}
                        onClick={() => setWeather(side)}
                      >
                        {side === 'YES' ? (
                          <>
                            <LuCloudRain />
                            It rains
                          </>
                        ) : (
                          <>
                            <LuSun />
                            It stays dry
                          </>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-ink-700 text-sm">
                    Try a {formatMoney(PRACTICE_COST)} prediction
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {examples.map(({ side, quote }) => (
                      <Button
                        key={side}
                        className="min-h-[44px] !rounded-lg font-semibold"
                        color={side === 'YES' ? 'green' : 'red'}
                        onClick={() => {
                          setChoice(side)
                          setWeather(side)
                          track('welcome practice buy', { side })
                        }}
                      >
                        <span className="flex flex-col items-center py-1">
                          <span>
                            {side === 'YES' ? 'Buy Yes ↑' : 'Buy No ↓'}
                          </span>
                          {quote && (
                            <span className="text-xs font-normal">
                              {formatMoneyPrecise(quote.payout)} if right
                            </span>
                          )}
                        </span>
                      </Button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
        <div
          aria-live="polite"
          className="text-ink-700 min-h-[4rem] text-sm leading-5 sm:text-base sm:leading-6"
        >
          {quote ? (
            <div
              key={weather}
              className="motion-safe:animate-slide-up-and-fade space-y-1"
            >
              <p className="text-ink-1000 font-semibold">
                {won
                  ? `You get back ${formatMoneyPrecise(
                      quote.payout
                    )} · ${formatMoneyPrecise(quote.profit)} profit`
                  : `You get back ${formatMoney(0)} · ${formatMoney(
                      PRACTICE_COST
                    )} lost`}
              </p>
              <p>
                Each winning share pays {formatMoney(1)}. Switch the weather to
                compare.
              </p>
            </div>
          ) : compact ? (
            <p>
              Think rain is more likely than 60%? Buy <strong>Yes</strong>. Less
              likely? Buy <strong>No</strong>. If you’re wrong, you lose what
              you spent.
            </p>
          ) : (
            <p>
              The crowd puts rain at 60%. Buy <strong>Yes</strong> if you think
              it’s higher, or <strong>No</strong> if you think it’s lower.
            </p>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2">
        <button
          type="button"
          className="text-ink-600 min-h-[44px] text-sm hover:underline"
          onClick={onSkip}
        >
          {compact ? 'Skip tips' : 'Skip guide'}
        </button>
        <Button
          className="min-h-[44px] !rounded-lg"
          onClick={onNext}
          disabled={!compact && !quote}
        >
          {firstBet
            ? 'Try a real question'
            : compact
            ? 'Show me around'
            : 'Continue'}
        </Button>
      </div>
    </div>
  )
}
