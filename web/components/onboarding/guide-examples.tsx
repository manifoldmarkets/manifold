import clsx from 'clsx'
import type { ReactNode } from 'react'
import {
  LuCheck,
  LuInfo,
  LuCloudRain,
  LuLightbulb,
  LuMoveRight,
  LuSun,
} from 'react-icons/lu'

import { STARTING_FORECAST } from 'common/practice-market'
import {
  box,
  chance,
  Example,
  focus,
  Hero,
  hint,
  ink,
  label,
  money,
  otherChance,
  Picks,
  Question,
  quoteFor,
  Receipt,
  SideName,
  sides,
  Sky,
  title,
  Toggle,
  weather,
} from './example-parts'
import { TomorrowTree } from './tomorrow-tree'

type Props = { example: Example }

// Keep the trading controls stationary as the explanation turns into a result.
function TrySide({ example, children }: Props & { children: ReactNode }) {
  if (example.choice) return <Receipt example={example} />
  return (
    <div className="flex min-h-[108px] flex-col justify-center gap-2 text-sm">
      <p className={hint}>{children}</p>
      <div className="bg-canvas-50 text-ink-700 flex flex-wrap items-center justify-between gap-1 rounded-xl px-3 py-2.5">
        <span>
          Cost <strong className="text-ink-900">{money(example.cost)}</strong>
        </span>
        <span>
          If wrong <strong className="text-ink-900">{money(0)} back</strong>
        </span>
      </div>
    </div>
  )
}

function ArrowQuotes({ example: e }: Props) {
  return (
    <>
      <Hero example={e}>
        <p className="text-ink-700 text-center text-sm font-semibold">
          You pay → total back if right
        </p>
        <Picks example={e} solid>
          {(side, q) => (
            <>
              <SideName side={side} />
              <span className="inline-flex items-center gap-1 text-sm font-semibold min-[365px]:gap-1.5 min-[365px]:text-base">
                <span>{money(e.cost)}</span>
                <LuMoveRight aria-label="to" className="h-3.5 w-3.5" />
                <span>{money(q.payout)}</span>
              </span>
            </>
          )}
        </Picks>
      </Hero>
      {e.choice ? (
        <Receipt example={e} />
      ) : (
        <div className="flex min-h-[108px] flex-col justify-center gap-2 [@media(max-height:660px)]:min-h-0">
          <p className={hint}>
            Think the chance of rain is higher than {chance}? Tap{' '}
            <strong className="text-teal-700">Yes</strong>. Lower? Tap{' '}
            <strong className="text-scarlet-700">No</strong>.
          </p>
          <p className="bg-primary-500/5 text-ink-800 flex items-start gap-2 rounded-xl p-2.5 text-sm">
            <LuInfo
              aria-hidden
              className="text-primary-700 mt-0.5 h-4 w-4 shrink-0"
            />
            <span>
              Your payout includes the {money(e.cost)} you put in. If you’re
              wrong, you lose {money(e.cost)}.
            </span>
          </p>
        </div>
      )}
    </>
  )
}

function Profit({ example: e }: Props) {
  return (
    <>
      <Question />
      <div className="flex h-2 overflow-hidden rounded-full" aria-hidden>
        <span className="bg-teal-500" style={{ width: chance }} />
        <span className="bg-scarlet-500 flex-1" />
      </div>
      <p className="text-ink-900 text-sm font-medium">
        What could you earn on {money(e.cost)}?
      </p>
      <Picks example={e}>
        {(side, q) => (
          <>
            <Sky side={side} className="mb-2 mt-1 h-7 w-7" />
            <span>
              {label(side)} · {weather(side)}
            </span>
            <strong className="text-2xl font-semibold tracking-tight">
              +{money(q.profit)}
            </strong>
            <span className="mb-1 text-xs font-normal">profit if right</span>
          </>
        )}
      </Picks>
      <TrySide example={e}>
        Pick a side. If you’re right, you get your {money(e.cost)} back{' '}
        <strong>plus</strong> the profit shown.
      </TrySide>
    </>
  )
}

function Breakdown({ example: e }: Props) {
  const side = e.choice ?? 'YES'
  const q = quoteFor(e, side)
  return (
    <>
      <Question />
      <Toggle example={e} />
      <div
        className={clsx(box, 'space-y-3 p-4 text-sm tabular-nums')}
        aria-live="polite"
      >
        <div className="flex items-center justify-between">
          <span className="text-ink-700">You put in</span>
          <strong className="font-semibold">{money(e.cost)}</strong>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-ink-700">Profit if right</span>
          <strong className="font-semibold text-teal-700">
            +{money(q.profit)}
          </strong>
        </div>
        <div
          className="flex h-3 gap-1 overflow-hidden rounded-full"
          aria-hidden
        >
          <div
            className="bg-primary-500 motion-safe:transition-[width]"
            style={{ width: (e.cost / q.payout) * 100 + '%' }}
          />
          <div className="flex-1 bg-teal-500" />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-1 font-semibold">
          <span>{side === 'YES' ? 'If it rains' : 'If it stays dry'}</span>
          <span className="text-primary-700 text-xl">
            {money(q.payout)} back
          </span>
        </div>
        <div className="border-ink-200 text-ink-700 flex items-center justify-between border-t pt-3">
          <span>{side === 'NO' ? 'If it rains' : 'If it stays dry'}</span>
          <span>{money(0)} back</span>
        </div>
      </div>
      <p className={hint}>
        Your payout includes the {money(e.cost)} you put in. Switch sides to
        compare.
      </p>
    </>
  )
}

function TenDays({ example: e }: Props) {
  const rainy = Math.round(10 * STARTING_FORECAST)
  return (
    <>
      <h2 className={title}>Will it rain tomorrow?</h2>
      <div className={clsx(box, 'space-y-3 p-3')}>
        <div
          className="grid grid-cols-5 gap-1.5"
          aria-label={rainy + ' rainy days and ' + (10 - rainy) + ' dry days'}
        >
          {Array.from({ length: 10 }, (_, i) =>
            i < rainy ? ('YES' as const) : ('NO' as const)
          ).map((side, i) => (
            <span
              key={i}
              className={clsx(
                'flex h-11 items-center justify-center rounded-lg sm:h-12 [@media(max-height:660px)]:h-9',
                side === 'YES'
                  ? 'bg-primary-500/10 text-primary-700'
                  : 'bg-sienna-400/15 text-sienna-600'
              )}
            >
              <Sky side={side} className="h-6 w-6" />
            </span>
          ))}
        </div>
        <p className="text-ink-800 text-center text-sm">
          <strong className="text-primary-700">{chance}</strong> ≈ rain on{' '}
          <strong>{rainy} of 10</strong> similar days.
        </p>
      </div>
      <p className={hint}>Do you expect rain more or less often?</p>
      <Picks example={e}>
        {(s, q) => (
          <>
            <span>{s === 'YES' ? 'More · Yes' : 'Less · No'}</span>
            <span className="text-sm font-normal">
              {money(q.payout)} if right
            </span>
          </>
        )}
      </Picks>
      <TrySide example={e}>
        Try a side to see both results. A correct prediction pays the total
        shown on the button.
      </TrySide>
    </>
  )
}

function YourForecast({
  example: e,
  belief,
  setBelief,
}: Props & { belief: number; setBelief: (chance: number) => void }) {
  const current = Math.round(STARTING_FORECAST * 100)
  const equal = belief === current
  const higher = belief > current
  const side = higher ? 'YES' : 'NO'
  return (
    <>
      <h2 className={title}>Will it rain tomorrow?</h2>
      <div
        className={clsx(
          box,
          'space-y-3 px-4 py-3 [@media(max-height:660px)]:space-y-1 [@media(max-height:660px)]:py-2'
        )}
      >
        <div className="flex justify-between">
          <div>
            <p className={hint}>Market</p>
            <p className="text-ink-900 text-2xl font-semibold">{chance}</p>
          </div>
          <div className="text-right">
            <p className={hint}>Your forecast</p>
            <p className="text-primary-700 text-2xl font-semibold tabular-nums">
              {belief}%
            </p>
          </div>
        </div>
        <div className="relative">
          <div
            className="bg-ink-500 pointer-events-none absolute top-2 h-7 w-px"
            style={{ left: chance }}
          />
          <input
            aria-label="Your chance of rain"
            aria-valuetext={belief + ' percent'}
            type="range"
            min={0}
            max={100}
            step={5}
            value={belief}
            className={clsx(
              focus,
              'accent-primary-600 relative block h-11 w-full cursor-pointer'
            )}
            onChange={(ev) => setBelief(ev.currentTarget.valueAsNumber)}
          />
          <div className="text-ink-600 flex items-center justify-between text-xs">
            <span className="flex items-center gap-1">
              <LuSun aria-hidden />
              Dry
            </span>
            <span className="flex items-center gap-1">
              Rain
              <LuCloudRain aria-hidden />
            </span>
          </div>
        </div>
      </div>
      <p className={clsx(hint, 'min-h-[40px]')} aria-live="polite">
        {equal ? (
          <>You agree at {chance}. It’s fine to pass.</>
        ) : (
          <>
            You think rain is <strong>{higher ? 'more' : 'less'} likely</strong>{' '}
            than the market does. That’s the{' '}
            <strong className={ink(side)}>{label(side)}</strong> side.
          </>
        )}
      </p>
      <Picks example={e}>
        {(s, q) => (
          <>
            <SideName side={s} />
            <span>
              {money(e.cost)} → {money(q.payout)}
            </span>
          </>
        )}
      </Picks>
      <TrySide example={e}>
        Move the slider to change your forecast. The arrow shows how much comes
        back if right.
      </TrySide>
    </>
  )
}

function ChangeSize({
  example: e,
  setCost,
}: Props & { setCost: (cost: number) => void }) {
  return (
    <>
      <Question />
      <div
        className={clsx(
          box,
          'space-y-3 p-3 [@media(max-height:660px)]:space-y-1.5 [@media(max-height:660px)]:py-2'
        )}
      >
        <p className="text-ink-900 text-sm font-semibold">
          Try a different amount
        </p>
        <div
          role="group"
          aria-label="Practice amount"
          className="bg-canvas-100 grid grid-cols-3 gap-1 rounded-xl p-1"
        >
          {[5, 10, 25].map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={e.cost === n}
              onClick={() => setCost(n)}
              className={clsx(
                focus,
                'min-h-[44px] rounded-lg font-semibold transition-colors',
                e.cost === n
                  ? 'bg-canvas-0 text-primary-700 shadow-sm'
                  : 'text-ink-700'
              )}
            >
              {money(n)}
            </button>
          ))}
        </div>
        <div className="text-ink-600 grid grid-cols-3 px-1 text-xs font-medium">
          <span>Buy</span>
          <span className="text-right">If right</span>
          <span className="text-right">Profit</span>
        </div>
        <Picks example={e} vertical>
          {(s, q) => (
            <span className="grid w-full grid-cols-3 items-center px-1 text-left text-sm">
              <span className="flex items-center gap-1.5">
                <Sky side={s} className="h-4 w-4" />
                {label(s)}
              </span>
              <span className="text-right">{money(q.payout)}</span>
              <span className="text-right">+{money(q.profit)}</span>
            </span>
          )}
        </Picks>
      </div>
      <TrySide example={e}>
        Compare {money(5)} and {money(10)}. Larger trades move the price, so the
        payout doesn’t quite double.
      </TrySide>
    </>
  )
}

function Tomorrow({ example: e }: Props) {
  const side = e.choice ?? 'YES'
  const q = quoteFor(e, side)
  return (
    <>
      <Question />
      <p className="text-ink-800 text-sm font-medium">
        What happens if you put <strong>{money(e.cost)}</strong> on{' '}
        <strong className={ink(side)}>{label(side)}</strong>?
      </p>
      <Toggle example={e} />
      <div aria-live="polite">
        <p className="text-ink-700 text-center text-xs font-semibold uppercase tracking-wider">
          Tomorrow
        </p>
        <svg
          viewBox="0 0 300 25"
          aria-hidden
          className="text-ink-300 w-full"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        >
          <path d="M150 1V5Q150 12 142 12H82Q74 12 74 20V24M150 5Q150 12 158 12H218Q226 12 226 20V24" />
        </svg>
        <div className="grid grid-cols-2 gap-2">
          {sides.map((s) => {
            const win = side === s
            return (
              <div
                key={s}
                className={clsx(
                  box,
                  'flex flex-col items-center gap-1 px-1 py-3 text-center',
                  win && 'border-primary-500/50 bg-primary-500/5'
                )}
              >
                <Sky
                  side={s}
                  className={clsx(
                    'mb-1 h-8 w-8',
                    s === 'YES' ? 'text-primary-600' : 'text-sienna-600'
                  )}
                />
                <span className={hint}>
                  {s === 'YES' ? 'It rains' : 'It stays dry'}
                </span>
                <strong className="text-ink-1000 text-lg font-semibold">
                  {money(win ? q.payout : 0)} back
                </strong>
                <span
                  className={clsx(
                    'text-sm font-semibold',
                    win ? 'text-teal-700' : 'text-scarlet-700'
                  )}
                >
                  {win
                    ? '+' + money(q.profit) + ' profit'
                    : '−' + money(e.cost) + ' loss'}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </>
  )
}

function LongShot({ example: e }: Props) {
  return (
    <>
      <h2 className={title}>Why does No pay more?</h2>
      <p className={hint}>
        Rain is favored at <strong>{chance}</strong>. A dry day is less likely,
        so No pays more if you’re right.
      </p>
      <div
        className={clsx(
          box,
          'space-y-4 p-4 [@media(max-height:660px)]:space-y-2 [@media(max-height:660px)]:p-2'
        )}
      >
        <p className="text-ink-800 text-sm font-semibold">
          Payout on {money(e.cost)} if you’re right
        </p>
        {sides.map((s) => {
          const q = quoteFor(e, s)
          return (
            <div
              key={s}
              className="space-y-1.5 [@media(max-height:660px)]:space-y-0"
            >
              <div className="flex items-baseline justify-between text-sm">
                <span className={hint}>
                  {weather(s)} · {s === 'YES' ? chance : otherChance}
                </span>
                <span
                  className={clsx(ink(s), 'text-lg font-semibold tabular-nums')}
                >
                  {money(q.payout)}
                </span>
              </div>
              <div className="bg-canvas-100 h-3 rounded-full">
                <div
                  className={clsx(
                    'h-full rounded-full',
                    s === 'YES' ? 'bg-teal-500' : 'bg-scarlet-500'
                  )}
                  style={{
                    width:
                      (q.payout / Math.max(e.yes.payout, e.no.payout)) * 100 +
                      '%',
                  }}
                />
              </div>
            </div>
          )
        })}
      </div>
      <Picks example={e}>{(s) => <SideName side={s} />}</Picks>
      <TrySide example={e}>
        Pick a side to compare the possible outcomes. You risk the same amount
        either way.
      </TrySide>
    </>
  )
}

function MovePrice({ example: e }: Props) {
  return (
    <>
      <Hero example={e} move>
        <p className="text-ink-800 text-sm font-medium">
          See how a {money(e.cost)} trade moves the market
        </p>
        <Picks example={e}>
          {(s, q) => (
            <>
              <span>{s === 'YES' ? 'Buy Yes ↑' : 'Buy No ↓'}</span>
              <span className="flex items-center gap-1 text-sm font-normal">
                {chance} <LuMoveRight aria-hidden />{' '}
                {Math.round(q.forecast * 100)}%
              </span>
            </>
          )}
        </Picks>
      </Hero>
      <TrySide example={e}>
        Buying Yes raises the chance shown. Buying No lowers it. Tap either side
        to see the payout.
      </TrySide>
    </>
  )
}

function Quiz({ example: e }: Props) {
  const right = e.choice === 'YES'
  return (
    <>
      <h2 className={title}>Which side would you buy?</h2>
      <div className={clsx(box, 'space-y-3 p-4')}>
        <div className="flex items-center gap-2 text-base font-semibold">
          <LuCloudRain aria-hidden className="text-primary-600 h-6 w-6" />
          Will it rain tomorrow?
        </div>
        {[
          { label: 'Market', n: Math.round(STARTING_FORECAST * 100) },
          { label: 'Your guess', n: 80 },
        ].map(({ label, n }) => (
          <div
            key={label}
            className="flex items-center gap-2 text-sm font-medium"
          >
            <span className="text-ink-700 w-20 shrink-0">{label}</span>
            <div className="bg-canvas-100 h-2.5 flex-1 rounded-full">
              <div
                style={{ width: n + '%' }}
                className={clsx(
                  'h-full rounded-full',
                  label === 'Market' ? 'bg-ink-400' : 'bg-primary-500'
                )}
              />
            </div>
            <span className="w-9 text-right font-semibold">{n}%</span>
          </div>
        ))}
      </div>
      <p className={hint}>
        You think rain is <strong>more likely</strong> than the market does.
        Which side matches your view?
      </p>
      <Picks example={e} solid>
        {(s) => <SideName side={s} />}
      </Picks>
      <div
        aria-live="polite"
        className="bg-primary-500/5 text-ink-800 flex min-h-[84px] items-start gap-2 rounded-xl p-3 text-sm"
      >
        {right ? (
          <LuCheck aria-hidden className="h-5 w-5 shrink-0 text-teal-700" />
        ) : (
          <LuLightbulb
            aria-hidden
            className="text-primary-700 h-5 w-5 shrink-0"
          />
        )}
        <p>
          {right ? (
            <>
              <strong>Yes is right.</strong> If it rains, you get{' '}
              {money(e.yes.payout)} back on {money(e.cost)}. If it stays dry,
              you lose {money(e.cost)}.
            </>
          ) : e.choice ? (
            <>
              <strong>No means dry.</strong> You expect more rain than the
              market does. Try Yes.
            </>
          ) : (
            <>
              A {money(e.cost)} Yes pays {money(e.yes.payout)} if it rains. A{' '}
              {money(e.cost)} No pays {money(e.no.payout)} if it stays dry.
            </>
          )}
        </p>
      </div>
    </>
  )
}

export function GuideExample({
  variant,
  example,
  setCost,
  belief,
  setBelief,
}: Props & {
  variant: number
  setCost: (cost: number) => void
  belief: number
  setBelief: (chance: number) => void
}) {
  if (variant === 11 || variant === 12 || variant === 13)
    return (
      <TomorrowTree
        example={example}
        move={variant === 12}
        compare={variant === 13}
      />
    )
  const options = [
    ArrowQuotes,
    Profit,
    Breakdown,
    TenDays,
    YourForecast,
    ChangeSize,
    Tomorrow,
    LongShot,
    MovePrice,
    Quiz,
  ]
  const Screen = options[variant - 1] ?? ArrowQuotes
  return (
    <Screen
      example={example}
      setCost={setCost}
      belief={belief}
      setBelief={setBelief}
    />
  )
}
