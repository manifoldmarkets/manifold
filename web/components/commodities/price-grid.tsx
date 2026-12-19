import { useState } from 'react'
import { uniqBy } from 'lodash'
import clsx from 'clsx'
import { ChevronDownIcon } from '@heroicons/react/solid'

import { aiBoardHistoryAt, aiBoardMonthLabel } from 'common/ai-board'
import {
  CommoditySeries,
  CommodityMarket,
  comparableLevels,
  defaultLevel,
  levelLabel,
  sideOdds,
} from 'common/commodities'
import { MarketActions, Side, Traders, TradeButtons } from './market-row'
import { DateChart } from './date-chart'

export function SeriesPicker({
  series,
  grid,
  choose,
}: {
  series: CommoditySeries[]
  grid: CommoditySeries
  choose: (s: string) => void
}) {
  const [expanded, expand] = useState(false)
  const group = (s: CommoditySeries) => s.label.split(' · ')[0]
  const quick = uniqBy(series, group).slice(0, 5)
  return (
    <div className="mb-4">
      <div className="flex items-center gap-1">
        <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto">
          {quick.map((s, i) => {
            const name = group(s)
            const active = group(grid) === name
            return (
              <button
                key={s.label}
                aria-pressed={active}
                className={clsx(
                  'whitespace-nowrap rounded-full px-2 py-2 text-xs font-semibold xl:px-3',
                  i >= 3 && 'hidden sm:block lg:hidden xl:block',
                  active
                    ? 'bg-primary-600 text-white'
                    : 'bg-canvas-100 text-ink-700 hover:bg-canvas-200'
                )}
                onClick={() => {
                  if (active) {
                    expand(!expanded)
                    return
                  }
                  choose(s.label)
                  expand(false)
                }}
              >
                {name}
              </button>
            )
          })}
        </div>
        <button
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
          className="text-primary-700 flex items-center gap-1 whitespace-nowrap rounded-full py-2 pl-2 text-xs font-bold"
        >
          {expanded ? 'Close' : 'All ' + series.length + ' series'}
          <ChevronDownIcon
            className={clsx('h-4 w-4', expanded && 'rotate-180')}
          />
        </button>
      </div>
      {expanded && (
        <div className="mt-2 grid gap-1 sm:grid-cols-2">
          {series.map((s) => (
            <button
              key={s.label}
              aria-pressed={s === grid}
              className={clsx(
                'hover:bg-canvas-100 flex items-center justify-between gap-1 rounded-md px-2 py-2 text-left text-sm',
                s === grid && 'text-primary-700 bg-primary-50 font-semibold'
              )}
              onClick={() => {
                choose(s.label)
                expand(false)
              }}
            >
              {s.label}
              <span className="text-ink-500 text-xs">{s.cells.length}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function PriceGrid({
  grid,
  times,
  actions,
}: {
  grid: CommoditySeries
  times: number[]
  actions: MarketActions
}) {
  const { label, unit, cells, levels, dates } = grid
  const [level, setLevel] = useState(() => defaultLevel(grid))
  const [choice, setSide] = useState<Side>('YES')
  const [snapshot, setSnapshot] = useState<number>()
  const first = times.findIndex((_, i) =>
    cells.some((c) => aiBoardHistoryAt(c.market.history, i) !== undefined)
  )
  const at = snapshot === undefined ? -1 : times.indexOf(snapshot)
  const live = at < 0 || at < first || first === -1
  const moment = live ? 'Today' : '1 ' + aiBoardMonthLabel(times[at])
  const prob = (m: CommodityMarket) =>
    live ? m.prob : aiBoardHistoryAt(m.history, at)
  const open = (m: CommodityMarket, p: number, outcome: Side) =>
    actions.open(
      m,
      'series',
      outcome,
      live ? undefined : moment + ' · YES ' + sideOdds(p, 'YES')
    )
  const comparable = comparableLevels(grid)
  const focus =
    level !== undefined && comparable.includes(level)
      ? level
      : defaultLevel(grid)
  const points = cells
    .filter((c) => c.level === focus)
    .map((cell) => ({ cell, prob: prob(cell.market) }))
  const sparse =
    cells.length === dates.length ||
    cells.length * 2 < dates.length * levels.length
  const side = sparse ? 'YES' : choice
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h2 className="text-xl font-bold tracking-tight">{label}</h2>
        {!sparse && (
          <div className="bg-canvas-100 flex rounded-lg p-0.5">
            {(['YES', 'NO'] as const).map((s) => (
              <button
                key={s}
                aria-pressed={side === s}
                onClick={() => setSide(s)}
                className={clsx(
                  'rounded-md px-3 py-1.5 text-xs font-bold',
                  side !== s ? 'text-ink-600' : 'bg-canvas-0 shadow-sm',
                  side === s &&
                    (s === 'YES' ? 'text-teal-700' : 'text-scarlet-700')
                )}
              >
                {s}
              </button>
            ))}
          </div>
        )}
      </div>
      {focus !== undefined && (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-1 text-xs">
            <span className="text-ink-700 mr-1 font-medium">
              {unit
                ? side === 'YES'
                  ? 'YES above'
                  : 'NO · at or below'
                : 'YES before each year'}
            </span>
            {unit &&
              comparable.map((l) => (
                <button
                  key={l}
                  aria-pressed={focus === l}
                  className={clsx(
                    'rounded-md px-2 py-2 font-semibold',
                    focus === l
                      ? 'bg-primary-50 text-primary-700 ring-primary-500 ring-1 ring-inset'
                      : 'text-ink-600 hover:bg-canvas-100'
                  )}
                  onClick={() => setLevel(l)}
                >
                  {levelLabel(l, unit)}
                </button>
              ))}
          </div>
          <DateChart
            side={side}
            points={points}
            selected={actions.selected}
            select={(m, p) => open(m, p, side)}
          />
        </>
      )}
      {first >= 0 && (
        <div className="bg-canvas-50 mb-3 mt-2 flex items-center gap-3 rounded-lg px-3 py-1.5 text-xs">
          <span className="text-ink-700 font-semibold">
            {live ? 'Past odds' : moment}
          </span>
          <input
            aria-label="Odds as of"
            aria-valuetext={moment}
            type="range"
            min={first}
            max={times.length}
            value={live ? times.length : at}
            onChange={(e) => setSnapshot(times[Number(e.target.value)])}
            className="accent-primary-600 h-6 min-w-0 flex-1 cursor-pointer"
          />
          <button
            className="text-primary-700 disabled:text-ink-600 font-semibold"
            disabled={live}
            onClick={() => setSnapshot(undefined)}
          >
            Today
          </button>
        </div>
      )}
      {!live && (
        <p className="text-ink-700 mb-2 text-xs">
          Trader counts are current. Bets use today’s odds.
        </p>
      )}
      {sparse ? (
        <div className="divide-ink-100 divide-y">
          {cells.map(({ market: m, date, level }) => {
            const p = prob(m)
            return (
              <div
                key={m.id}
                className={clsx(
                  'flex flex-wrap items-center justify-between gap-2 py-2 text-sm',
                  m.id === actions.selected && 'bg-primary-50'
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{date}</span>
                  {unit && <span>Above {levelLabel(level, unit)}</span>}{' '}
                  <Traders n={m.traders} />
                </div>
                {live ? (
                  <TradeButtons market={m} actions={actions} section="series" />
                ) : p === undefined ? (
                  <span className="text-ink-500 text-xs">Not open yet</span>
                ) : (
                  <button
                    className="bg-primary-50 text-primary-700 rounded-md px-4 py-2 font-semibold"
                    onClick={() => open(m, p, 'YES')}
                  >
                    YES {sideOdds(p, 'YES')}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <>
          <div className="mb-1 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              {side === 'YES' ? 'Above each level' : 'At or below each level'}{' '}
              <span className="text-ink-600 font-normal">({unit})</span>
            </h3>
            <span className="text-ink-600 text-xs">
              {cells.length} markets · {moment}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-separate border-spacing-0 text-sm tabular-nums">
              <caption className="sr-only">
                {label} · {moment} · {side}
              </caption>
              <thead>
                <tr className="text-ink-600">
                  <th
                    scope="col"
                    className="bg-canvas-0 sticky left-0 pb-1 text-left text-xs"
                  >
                    Date
                  </th>
                  {levels.map((n) => (
                    <th
                      scope="col"
                      className={clsx(
                        'min-w-[4.25rem] pb-1 font-semibold',
                        focus === n && 'text-primary-700'
                      )}
                      key={n}
                    >
                      {n.toLocaleString('en-US', { maximumFractionDigits: 4 })}
                      {unit === '%' ? '%' : ''}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {dates.map((date) => (
                  <tr key={date}>
                    <th
                      scope="row"
                      className="bg-canvas-0 sticky left-0 z-10 w-[5.35rem] pr-1 text-left text-xs font-medium sm:w-28 sm:text-sm"
                    >
                      {date}
                    </th>
                    {levels.map((l) => {
                      const m = cells.find(
                        (c) => c.date === date && c.level === l
                      )?.market
                      const p = m && prob(m)
                      return (
                        <td key={l} className="p-0.5 text-center">
                          {m && p !== undefined ? (
                            <button
                              title={m.question}
                              aria-label={
                                side +
                                ' ' +
                                sideOdds(p, side) +
                                ' · ' +
                                m.question +
                                ', ' +
                                m.traders +
                                ' traders today'
                              }
                              onClick={() => open(m, p, side)}
                              className={clsx(
                                'relative flex min-h-[44px] w-full flex-col items-center justify-center gap-x-2 overflow-hidden rounded-md font-bold hover:ring-2 hover:ring-inset sm:flex-row sm:text-base',
                                side === 'YES'
                                  ? 'ring-teal-600'
                                  : 'ring-scarlet-600',
                                actions.selected === m.id && 'ring-2 ring-inset'
                              )}
                            >
                              <span
                                aria-hidden
                                className={clsx(
                                  'absolute inset-0',
                                  side === 'YES'
                                    ? 'bg-teal-500'
                                    : 'bg-scarlet-500'
                                )}
                                style={{
                                  opacity:
                                    0.04 + 0.25 * (side === 'YES' ? p : 1 - p),
                                }}
                              />
                              <span className="relative">
                                {sideOdds(p, side)}
                              </span>
                              <span className="relative flex">
                                <Traders n={m.traders} />
                              </span>
                            </button>
                          ) : (
                            <span className="bg-canvas-50 text-ink-500 block rounded-md py-3 text-xs">
                              {m ? 'Not open yet' : '—'}
                            </span>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {cells.length < dates.length * levels.length && (
            <p className="text-ink-600 mt-1 text-xs">
              A dash means there’s no unique market at that level.
            </p>
          )}
        </>
      )}
    </>
  )
}
