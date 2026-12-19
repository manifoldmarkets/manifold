import { useState } from 'react'

import { aiBoardHistoryAt, aiBoardMonthLabel } from 'common/ai-board'
import { formatAiOdds } from 'common/ai-hub'
import { CommodityMarket, CommoditySeries } from 'common/commodities'

export function PriceGrid(props: {
  series: CommoditySeries[]
  times: number[]
  open: (market: CommodityMarket, section: string, asOf?: string) => void
}) {
  const { series, times, open } = props
  const [choice, choose] = useState('')
  const [snapshot, setSnapshot] = useState<number>()
  const grid = series.find((s) => s.label === choice) ?? series[0]
  const { label, dates, levels, unit, cells } = grid
  const first = times.findIndex((_, i) =>
    cells.some((c) => aiBoardHistoryAt(c.market.history, i) !== undefined)
  )
  const at = snapshot === undefined ? -1 : times.indexOf(snapshot)
  const live = at < 0 || at < first
  const moment = live ? 'Today' : '1 ' + aiBoardMonthLabel(times[at])
  return (
    <section className="bg-canvas-0 border-ink-200 min-w-0 rounded-xl border p-3 sm:p-5 lg:col-span-3">
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 className="text-xl font-bold">Market outlook</h2>
        <span className="text-ink-600 text-sm">{series.length} series</span>
      </div>
      <select
        aria-label="Commodity series"
        value={label}
        onChange={(e) => {
          choose(e.target.value)
          setSnapshot(undefined)
        }}
        className="bg-canvas-50 border-ink-200 text-ink-1000 w-full truncate rounded-lg border py-2 pl-3 pr-9 font-semibold"
      >
        {series.map((s) => (
          <option key={s.label} value={s.label}>
            {s.label}
          </option>
        ))}
      </select>
      <p className="text-ink-700 my-3 text-sm">
        {unit
          ? 'Chance of exceeding each level (' + unit + ')'
          : 'Chance production peaks before each year'}
      </p>
      <div className="overflow-x-auto">
        <table className="w-full border-separate border-spacing-0 text-sm tabular-nums">
          <caption className="sr-only">
            {label} · {moment}
          </caption>
          <thead>
            <tr className="text-ink-600 text-right">
              <th
                scope="col"
                className="bg-canvas-0 sticky left-0 pb-2 text-left text-xs"
              >
                Date
              </th>
              {levels.map((n) => (
                <th
                  scope="col"
                  key={n}
                  className="min-w-[4.25rem] px-1 pb-2 text-center font-semibold"
                >
                  {unit
                    ? n.toLocaleString('en-US', { maximumFractionDigits: 4 }) +
                      (unit === '%' ? '%' : '')
                    : 'Odds'}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {dates.map((date) => (
              <tr key={date}>
                <th
                  scope="row"
                  className="border-ink-100 bg-canvas-0 sticky left-0 z-10 w-24 border-t pr-1 text-left text-xs font-medium sm:whitespace-nowrap sm:pr-3 sm:text-sm"
                >
                  {date}
                </th>
                {levels.map((level) => {
                  const m = cells.find(
                    (c) => c.date === date && c.level === level
                  )?.market
                  const p = live ? m?.prob : aiBoardHistoryAt(m?.history, at)
                  return (
                    <td
                      className="border-ink-100 border-t p-0.5 text-center"
                      key={level}
                    >
                      {m && p !== undefined ? (
                        <button
                          onClick={() =>
                            open(
                              m,
                              'series',
                              live
                                ? undefined
                                : moment + ' · ' + formatAiOdds(p)
                            )
                          }
                          aria-label={
                            m.question +
                            ' ' +
                            formatAiOdds(p) +
                            ', ' +
                            m.traders +
                            ' traders today'
                          }
                          className="hover:bg-primary-50 focus-visible:ring-primary-600 group flex min-h-[48px] w-full flex-col items-center rounded-md px-1 py-1 focus-visible:ring-2 focus-visible:ring-inset"
                        >
                          <span className="text-primary-700 font-bold leading-5 group-hover:underline sm:text-base">
                            {formatAiOdds(p)}
                          </span>
                          <span className="bg-canvas-100 my-0.5 block h-1 w-full max-w-[5rem] overflow-hidden rounded">
                            <span
                              className="bg-primary-500 block h-full rounded"
                              style={{ width: p * 100 + '%' }}
                            />
                          </span>
                          <span className="text-ink-600 whitespace-nowrap text-[11px]">
                            {m.traders} {m.traders === 1 ? 'trader' : 'traders'}
                          </span>
                        </button>
                      ) : (
                        <span className="text-ink-500 block py-3 text-xs">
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
      {first >= 0 && (
        <div className="border-ink-200 mt-2 border-t pt-3">
          <div className="mb-1 flex justify-between text-sm font-semibold">
            <span>{live ? 'Compare past odds' : 'Odds on ' + moment}</span>
            <button
              className="text-primary-700 disabled:text-ink-500"
              disabled={live}
              onClick={() => setSnapshot(undefined)}
            >
              Today
            </button>
          </div>
          <input
            aria-label="Odds as of"
            aria-valuetext={moment}
            type="range"
            min={first}
            max={times.length}
            value={live ? times.length : at}
            onChange={(e) => setSnapshot(times[Number(e.target.value)])}
            className="accent-primary-600 h-6 w-full cursor-pointer"
          />
        </div>
      )}
      <p className="text-ink-600 mt-1 text-xs">
        {live
          ? 'Select any price to see the question and bet.'
          : 'Trader counts are current. Bets use today’s odds.'}{' '}
        {cells.length < dates.length * levels.length &&
          'A dash means there’s no unique market for that level.'}
      </p>
    </section>
  )
}
