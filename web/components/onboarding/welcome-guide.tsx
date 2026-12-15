import { LuCloudRain as CloudRain, LuSun as Sun } from 'react-icons/lu'
import { useState } from 'react'

import {
  calculateCpmmPurchase,
  getCpmmProbability,
} from 'common/calculate-cpmm'
import { noFees } from 'common/fees'
import {
  formatMoney,
  formatMoneyPrecise,
  formatPercent,
} from 'common/util/format'
import { Button } from 'web/components/buttons/button'
import { track } from 'web/lib/service/analytics'

type Side = 'YES' | 'NO'
const practice = { pool: { YES: 40, NO: 60 }, p: 0.5, collectedFees: noFees }
const amount = 10
const initial = getCpmmProbability(practice.pool, practice.p)

export function WelcomeGuide(props: {
  guide: 'a' | 'b'
  firstBet: boolean
  onNext: () => void
  onSkip: () => void
}) {
  const { guide, firstBet, onNext, onSkip } = props
  const [choice, setChoice] = useState<Side>()
  const [weather, setWeather] = useState<Side>()
  const buy = choice && calculateCpmmPurchase(practice, amount, choice)
  const probability = buy ? getCpmmProbability(buy.newPool, buy.newP) : initial
  const preview =
    buy && Number.isFinite(buy.shares) && Number.isFinite(probability)
      ? buy
      : undefined
  const compact = guide === 'b'
  const correct = choice === weather
  const forecast = formatPercent(preview ? probability : initial)
  return (
    <div className="motion-safe:animate-slide-up-and-fade min-h-0 overflow-y-auto">
      <div className="text-primary-600 flex items-center justify-between gap-1 pr-7 text-sm font-semibold">
        {compact ? 'How it works' : 'Practice · No mana spent'}
        {preview && (
          <button
            type="button"
            className="text-ink-600 font-normal hover:underline"
            onClick={() => {
              setChoice(undefined)
              setWeather(undefined)
            }}
          >
            Start over
          </button>
        )}
      </div>
      <h2 className="mt-2 text-2xl font-semibold">Will it rain tomorrow?</h2>
      <div className="bg-canvas-50 my-4 rounded-xl p-4">
        <div className="flex items-center justify-between">
          <CloudRain aria-hidden className="text-primary-600 h-7 w-7" />
          <span className="text-ink-900 text-xl font-semibold tabular-nums">
            {forecast} chance of rain
          </span>
          <Sun aria-hidden className="text-ink-500 h-7 w-7" />
        </div>
        <div className="bg-ink-200 mt-3 h-2 overflow-hidden rounded-full">
          <div
            className="bg-primary-500 h-full rounded-full motion-safe:transition-[width] motion-safe:duration-500"
            style={{ width: forecast }}
          />
        </div>
        <div aria-live="polite" className="text-ink-700 mt-3 min-h-[6rem]">
          {preview ? (
            <>
              <p>
                Buying {choice === 'YES' ? 'Yes' : 'No'} moved the forecast from{' '}
                {formatPercent(initial)} to {forecast}.
              </p>
              <p
                key={weather}
                className="motion-safe:animate-slide-up-and-fade mt-1"
              >
                {weather === 'YES' ? 'If it rains' : 'If it stays dry'}, you get
                back{' '}
                <strong className="text-ink-1000">
                  {correct
                    ? formatMoneyPrecise(preview.shares)
                    : formatMoney(0)}
                </strong>
                .{' '}
                {correct ? (
                  <>
                    That's {formatMoneyPrecise(preview.shares - amount)} profit.
                  </>
                ) : (
                  <>You lose your {formatMoney(amount)}.</>
                )}
              </p>
            </>
          ) : compact ? (
            <>
              The crowd gives rain a 60% chance. Buy Yes if you think it's more
              likely, or No if it's less likely. Each winning share pays{' '}
              {formatMoney(1)}.
            </>
          ) : (
            <>
              The crowd gives rain a 60% chance. Think it's higher? Try Yes.
              Think it's lower? Try No.
            </>
          )}
        </div>
        {!compact && (
          <div className="mt-3 grid grid-cols-2 gap-2">
            {(['YES', 'NO'] as const).map((side) =>
              preview ? (
                <Button
                  key={'weather-' + side}
                  color={weather === side ? 'indigo' : 'gray-outline'}
                  aria-pressed={weather === side}
                  onClick={() => setWeather(side)}
                >
                  {side === 'YES' ? 'It rains' : 'It stays dry'}
                </Button>
              ) : (
                <Button
                  key={side}
                  color={side === 'YES' ? 'green' : 'red'}
                  onClick={() => {
                    setChoice(side)
                    setWeather(side)
                    track('welcome practice buy', { side })
                  }}
                >
                  {side === 'YES' ? 'Yes' : 'No'} · {formatMoney(amount)}
                </Button>
              )
            )}
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="text-ink-600 py-2 text-sm hover:underline"
          onClick={onSkip}
        >
          {compact ? 'Skip tips' : 'Skip guide'}
        </button>
        <Button onClick={onNext} disabled={!compact && !choice}>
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
