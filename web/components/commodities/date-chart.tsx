import clsx from 'clsx'
import { CommoditySeries, CommodityMarket, sideOdds } from 'common/commodities'
import { Side, Traders } from './market-row'

type Cell = CommoditySeries['cells'][number]

// Each column is one contract date, ordered chronologically. Don't interpolate
// missing snapshots or connect different thresholds.
export function DateChart({
  points,
  select,
  selected,
  side,
}: {
  side: Side
  points: { cell: Cell; prob?: number }[]
  select: (m: CommodityMarket, p: number) => void
  selected?: string
}) {
  const n = points.length
  if (points.filter((p) => p.prob !== undefined).length < 2) return null
  const x = (i: number) => ((i + 0.5) * 100) / n
  const y = (p: number) => 100 * (side === 'YES' ? 1 - p : p)
  const path = points
    .map(({ prob }, i) =>
      prob === undefined
        ? ''
        : (points[i - 1]?.prob === undefined ? 'M' : 'L') + x(i) + ' ' + y(prob)
    )
    .join(' ')
  return (
    <div className="relative mb-4 mt-2 flex text-xs tabular-nums">
      <div
        aria-hidden
        className="text-ink-500 mt-6 flex h-28 flex-col justify-between pr-2 text-right text-[10px] leading-none"
      >
        <span className="-translate-y-1/2">100%</span>
        <span>50%</span>
        <span className="translate-y-1/2">0%</span>
      </div>
      <div className="flex-1 overflow-x-auto">
        <div style={{ minWidth: 43 * n }} className="relative flex pt-6">
          <svg
            aria-hidden
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="absolute inset-x-0 top-6 h-28 w-full overflow-visible"
          >
            {[0, 25, 50, 75, 100].map((y) => (
              <line
                key={y}
                x1="0"
                x2="100"
                y1={y}
                y2={y}
                className="text-ink-200"
                stroke="currentColor"
                strokeDasharray={y % 50 ? '3 4' : undefined}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {points.every((p) => p.prob !== undefined) && (
              <path
                d={path + ' L' + x(n - 1) + ' 100 L' + x(0) + ' 100 Z'}
                fill="currentColor"
                className="text-primary-500 opacity-10"
              />
            )}
            <path
              d={path}
              fill="none"
              stroke="currentColor"
              strokeWidth={2.5}
              vectorEffect="non-scaling-stroke"
              className="text-primary-500"
              strokeLinejoin="round"
            />
          </svg>
          {points.map(({ cell: { date, market: m }, prob: p }) => {
            const active = m.id === selected
            return (
              <button
                key={m.id}
                disabled={p === undefined}
                onClick={() => p !== undefined && select(m, p)}
                title={m.question}
                aria-label={
                  p === undefined
                    ? date + ' · Not open yet'
                    : side +
                      ' ' +
                      sideOdds(p, side) +
                      ' · ' +
                      m.question +
                      ', ' +
                      m.traders +
                      ' traders today'
                }
                className={clsx(
                  'enabled:hover:bg-primary-500/5 focus-visible:ring-primary-500 group relative flex min-w-0 flex-1 flex-col items-center rounded-md pb-1 focus-visible:ring-2 focus-visible:ring-inset',
                  active && 'bg-primary-500/10'
                )}
              >
                <span className="relative block h-28 w-full">
                  {p !== undefined && (
                    <span
                      style={{ top: y(p) + '%' }}
                      className="absolute left-1/2 -translate-x-1/2 -translate-y-1/2"
                    >
                      <span className="bg-canvas-0 text-primary-700 absolute bottom-full left-1/2 mb-0.5 -translate-x-1/2 rounded px-0.5 text-xs font-bold sm:text-sm">
                        {sideOdds(p, side)}
                      </span>
                      <span
                        className={clsx(
                          'border-primary-600 group-hover:bg-primary-600 block h-3 w-3 rounded-full border-2',
                          active ? 'bg-primary-600' : 'bg-canvas-0'
                        )}
                      />
                    </span>
                  )}
                </span>
                <span className="text-ink-700 mt-3 flex flex-col text-[11px] font-semibold leading-tight sm:text-xs">
                  {date.split(', ').map((part) => (
                    <span key={part}>{part}</span>
                  ))}
                </span>
                <span className="mt-1 flex">
                  <Traders n={m.traders} />
                </span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
