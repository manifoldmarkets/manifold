import clsx from 'clsx'
import { orderBy, range } from 'lodash'
import Link from 'next/link'
import { KeyboardEvent, PointerEvent, useRef, useState } from 'react'

import {
  AiHubDeadlineYear,
  AiHubMarketLink,
  AiHubMilestone,
  formatAiOdds,
} from 'common/ai-hub'
import { track } from 'web/lib/service/analytics'

const CARD =
  'bg-canvas-0 border-ink-200 dark:border-ink-300 rounded-xl border p-4 sm:p-5'

function MarketLink(props: {
  market: AiHubMarketLink
  section: string
  className?: string
}) {
  const { market, section, className } = props
  return (
    <Link
      href={`/${market.creatorUsername}/${market.slug}`}
      onClick={() =>
        track('click ai hub market', {
          slug: market.slug,
          contractId: market.contractId,
          section,
        })
      }
      className={clsx(
        'text-ink-900 hover:text-primary-700 outline-none focus-visible:underline',
        className
      )}
    >
      {market.question}
    </Link>
  )
}

// The year a point on the odds falls in: 2029.4 is "2029".
const yearOf = (year: number) => String(Math.floor(year))

// ---------------------------------------------------------------------------
// When does AGI arrive? Chance by the end of each year, one line per market.
// ---------------------------------------------------------------------------

// Up to three lines. These three colours stay apart for colour-blind readers
// in any pairing, on both page backgrounds.
const SERIES_COLOR = [
  'text-[#257de0] dark:text-[#338ced]',
  'text-[#f47230] dark:text-[#e76624]',
  'text-[#00b894] dark:text-[#00a888]',
]
const MAX_SERIES = SERIES_COLOR.length

const W = 420
const H = 230
const LEFT = 34
const RIGHT = 410
const TOP = 10
const BOTTOM = 200

export function AiAgiChart(props: { markets: AiHubMilestone[] }) {
  // Most traded first: it is drawn boldest and gives the headline years.
  const markets = orderBy(props.markets, (m) => m.traders, 'desc').slice(
    0,
    MAX_SERIES
  )
  // The year picked out on the chart: under the pointer, or chosen with the
  // arrow keys.
  const [hover, setHover] = useState<number>()
  const chart = useRef<HTMLDivElement>(null)
  const main = markets.at(0)
  if (!main || main.byYear.length < 2) return null

  const years = main.byYear.map((p) => p.year)
  const sx = (i: number) => LEFT + (i / (years.length - 1)) * (RIGHT - LEFT)
  const sy = (prob: number) =>
    BOTTOM - Math.max(0, Math.min(1, prob)) * (BOTTOM - TOP)
  const probAt = (m: AiHubMilestone, i: number) => {
    const prob = m.byYear.at(i)?.prob
    return prob !== undefined && Number.isFinite(prob) ? prob : 0
  }

  const onPointer = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.ownerSVGElement?.getBoundingClientRect()
    if (!box || box.width === 0) return
    const x = ((e.clientX - box.left) / box.width) * W
    const i = Math.round(((x - LEFT) / (RIGHT - LEFT)) * (years.length - 1))
    setHover(Math.max(0, Math.min(years.length - 1, i)))
  }

  // The chart works as a slider over the years, so every year's numbers can
  // be reached without a pointer and are read out as they change.
  const lastIndex = years.length - 1
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      setHover(undefined)
      return
    }
    const step: ((at: number) => number) | undefined =
      e.key === 'ArrowRight' || e.key === 'ArrowUp'
        ? (at) => at + 1
        : e.key === 'ArrowLeft' || e.key === 'ArrowDown'
        ? (at) => at - 1
        : e.key === 'PageUp'
        ? (at) => at + 5
        : e.key === 'PageDown'
        ? (at) => at - 5
        : e.key === 'Home'
        ? () => 0
        : e.key === 'End'
        ? () => lastIndex
        : undefined
    if (!step) return
    e.preventDefault()
    // From the year held now, not the one this handler was made with: a held
    // key can repeat faster than the chart redraws.
    setHover((at) => Math.max(0, Math.min(lastIndex, step(at ?? 0))))
  }
  const spoken = (i: number) =>
    `By the end of ${years[i]}: ${markets
      .map((m) => `${m.question} ${formatAiOdds(probAt(m, i))}`)
      .join('; ')}`

  // Years for the table: near ones, then further apart. A phone has room
  // for three of them.
  const tableYears = [
    { i: 1, narrow: true },
    { i: 2, narrow: false },
    { i: 4, narrow: true },
    { i: 9, narrow: false },
    { i: 14, narrow: true },
  ]
    .filter(({ i }) => i < years.length)
    .map(({ i, narrow }) => ({ i, narrow, year: years[i] }))

  return (
    <div
      className={clsx(
        CARD,
        'grid gap-4 xl:grid-cols-5 xl:grid-rows-[auto_1fr] xl:gap-x-6'
      )}
    >
      <div className="grid grid-cols-3 gap-2 xl:col-span-2 xl:col-start-4 xl:row-start-1">
        <HeadlineYear label="1 in 10 chance by" value={main.low} from={main} />
        <HeadlineYear label="Even odds by" value={main.median} from={main} />
        <HeadlineYear label="9 in 10 chance by" value={main.high} from={main} />
      </div>

      {/* Beside the numbers on a wide screen; no wider than reads well. */}
      <div
        ref={chart}
        role="slider"
        tabIndex={0}
        aria-label={`Chance that AGI has arrived by the end of a year, for ${
          markets.length
        } ${
          markets.length === 1 ? 'market' : 'markets'
        }. Arrow keys change the year.`}
        aria-orientation="horizontal"
        aria-valuemin={years[0]}
        aria-valuemax={years[lastIndex]}
        aria-valuenow={years[hover ?? 0]}
        aria-valuetext={spoken(hover ?? 0)}
        onKeyDown={onKey}
        onFocus={() => setHover((h) => h ?? 0)}
        onBlur={() => setHover(undefined)}
        className="focus-visible:ring-primary-500 relative mx-auto w-full max-w-2xl rounded-md outline-none focus-visible:ring-2 xl:col-span-3 xl:col-start-1 xl:row-span-2 xl:row-start-1 xl:max-w-none"
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full touch-pan-y select-none"
          aria-hidden
        >
          {[0, 0.25, 0.5, 0.75, 1].map((p) => (
            <g key={p}>
              <line
                x1={LEFT}
                x2={RIGHT}
                y1={sy(p)}
                y2={sy(p)}
                className={p === 0 ? 'stroke-ink-300' : 'stroke-ink-200'}
              />
              <text
                x={LEFT - 5}
                y={sy(p) + 3}
                textAnchor="end"
                className="fill-ink-500 tabular-nums"
                style={{ fontSize: 10 }}
              >
                {p * 100}%
              </text>
            </g>
          ))}
          {years.map(
            (year, i) =>
              i % 2 === 0 && (
                <text
                  key={year}
                  x={sx(i)}
                  y={BOTTOM + 15}
                  textAnchor={
                    i === 0
                      ? 'start'
                      : i === years.length - 1
                      ? 'end'
                      : 'middle'
                  }
                  className="fill-ink-500 tabular-nums"
                  style={{ fontSize: 10 }}
                >
                  {year}
                </text>
              )
          )}

          {hover !== undefined && (
            <line
              x1={sx(hover)}
              x2={sx(hover)}
              y1={TOP}
              y2={BOTTOM}
              className="stroke-ink-400"
            />
          )}
          {/* The boldest line is drawn last, on top. */}
          {markets
            .map((m, index) => ({ m, index }))
            .reverse()
            .map(({ m, index }) => (
              <g key={m.contractId} className={SERIES_COLOR[index]}>
                <path
                  d={`M${years
                    .map(
                      (_, i) =>
                        `${sx(i).toFixed(1)},${sy(probAt(m, i)).toFixed(1)}`
                    )
                    .join('L')}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={index === 0 ? 2.5 : 1.75}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {hover !== undefined && (
                  <circle
                    cx={sx(hover)}
                    cy={sy(probAt(m, hover))}
                    r={4}
                    fill="currentColor"
                    className="stroke-canvas-0"
                    strokeWidth={2}
                  />
                )}
              </g>
            ))}
          <rect
            x={LEFT}
            y={TOP}
            width={RIGHT - LEFT}
            height={BOTTOM - TOP}
            fill="transparent"
            onPointerMove={onPointer}
            onPointerDown={onPointer}
            // A year picked by a click, a tap or a key stays until the chart
            // loses focus.
            onPointerLeave={() => {
              if (document.activeElement !== chart.current) setHover(undefined)
            }}
          />
        </svg>
        {hover !== undefined && (
          <div
            className="bg-canvas-0 border-ink-200 dark:border-ink-300 pointer-events-none absolute top-0 z-10 w-56 rounded-lg border p-2 text-xs shadow-md"
            style={{
              // Beside the year, on the side with more room, and never off
              // the chart. 14rem is the box's width (w-56).
              left: `min(max(0px, calc(${(sx(hover) / W) * 100}% ${
                hover > years.length / 2 ? '- 8px - 14rem' : '+ 8px'
              })), calc(100% - 14rem))`,
            }}
          >
            <div className="text-ink-600 pb-1">
              By the end of {years[hover]}
            </div>
            {markets.map((m, index) => (
              <div key={m.contractId} className="flex items-center gap-1.5">
                <span
                  className={clsx(
                    'h-0.5 w-3 shrink-0 rounded-full bg-current',
                    SERIES_COLOR[index]
                  )}
                />
                <span className="text-ink-800 min-w-0 flex-1 truncate">
                  {m.question}
                </span>
                <span className="text-ink-1000 font-semibold tabular-nums">
                  {formatAiOdds(probAt(m, hover))}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Legend and table in one. */}
      <div className="xl:col-span-2 xl:col-start-4 xl:row-start-2">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-ink-500 text-xs">
              <th className="pb-1 text-left font-normal">
                Market, each with its own definition of AGI
              </th>
              {tableYears.map(({ year, narrow }) => (
                <th
                  key={year}
                  className={clsx(
                    'pb-1 pl-3 text-right font-normal tabular-nums',
                    !narrow && 'hidden sm:table-cell'
                  )}
                >
                  {year}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {markets.map((m, index) => (
              <tr
                key={m.contractId}
                className="border-ink-200 dark:border-ink-300 border-t"
              >
                <td className="py-1.5">
                  <div className="flex items-center gap-2">
                    <span
                      className={clsx(
                        'h-1 w-4 shrink-0 rounded-full bg-current',
                        SERIES_COLOR[index]
                      )}
                      aria-hidden
                    />
                    <span className="min-w-0">
                      <MarketLink
                        market={m}
                        section="agi"
                        className="line-clamp-2 font-medium leading-snug"
                      />
                      <span className="text-ink-500 text-xs">
                        {m.traders.toLocaleString('en-US')} traders
                      </span>
                    </span>
                  </div>
                </td>
                {tableYears.map(({ i, year, narrow }) => (
                  <td
                    key={year}
                    className={clsx(
                      'text-ink-1000 py-1.5 pl-3 text-right font-semibold tabular-nums',
                      !narrow && 'hidden sm:table-cell'
                    )}
                  >
                    {formatAiOdds(probAt(m, i))}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function HeadlineYear(props: {
  label: string
  // Undefined when that point lies in the market's "or later" answer.
  value: number | undefined
  from: AiHubMilestone
}) {
  const { label, value, from } = props
  return (
    <div className="bg-canvas-50 flex flex-col rounded-lg px-3 py-2">
      <span className="text-ink-600 text-xs">{label}</span>
      <span className="text-ink-1000 text-2xl font-bold tabular-nums sm:text-3xl">
        {value !== undefined
          ? yearOf(value)
          : from.laterFrom !== undefined
          ? `${yearOf(from.laterFrom)}+`
          : '?'}
      </span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Milestones: every other "what year will X happen?" market, on one time axis.
// ---------------------------------------------------------------------------

const ROW_GRID =
  'grid grid-cols-[minmax(0,1fr)_4rem] items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,5fr)_minmax(0,6fr)_4rem]'

export function AiMilestones(props: {
  milestones: AiHubMilestone[]
  // The axis: from the start of this year, for `span` years.
  startYear: number
  span: number
}) {
  const { milestones, startYear, span } = props
  if (milestones.length === 0) return null
  const end = startYear + span
  const pos = (year: number) =>
    Math.max(0, Math.min(1, (year - startYear) / span)) * 100
  const ticks = range(startYear, end + 1).filter((y) => y % 5 === 0)

  return (
    <div className={CARD}>
      <div className={clsx(ROW_GRID, 'text-ink-500 pb-1 text-xs')}>
        <span className="hidden sm:block" />
        <div className="relative h-4">
          {/* Where the axis starts, unless a five-year mark sits on top. */}
          {!ticks.some((year) => year - startYear < 2) && (
            <span className="absolute left-0 tabular-nums">{startYear}</span>
          )}
          {ticks.map((year) => (
            <span
              key={year}
              className="absolute -translate-x-1/2 tabular-nums"
              style={{ left: `${pos(year)}%` }}
            >
              {year}
            </span>
          ))}
        </div>
        <span className="whitespace-nowrap text-right">Even odds</span>
      </div>
      <ul className="divide-ink-200 dark:divide-ink-300 divide-y">
        {milestones.map((m) => (
          <li key={m.contractId} className={clsx(ROW_GRID, 'py-2.5')}>
            <MarketLink
              market={m}
              section="milestone"
              className="col-span-2 line-clamp-2 text-sm font-medium leading-snug sm:col-span-1"
            />
            <MilestoneBar milestone={m} pos={pos} end={end} ticks={ticks} />
            <MilestoneYear milestone={m} />
          </li>
        ))}
      </ul>
    </div>
  )
}

// The middle 80% of the odds as a band, and the even-odds point as a dot.
function MilestoneBar(props: {
  milestone: AiHubMilestone
  pos: (year: number) => number
  end: number
  ticks: number[]
}) {
  const { milestone, pos, end, ticks } = props
  const { low, median, high } = milestone
  // The late edge is off the chart, or in "or later": the band fades out.
  const openEnded = high === undefined || high > end
  const left = low === undefined ? undefined : pos(low)
  const right = openEnded ? 100 : pos(high)
  const parts = [
    low !== undefined && `1 in 10 by ${yearOf(low)}`,
    median !== undefined && `even odds by ${yearOf(median)}`,
    high !== undefined && `9 in 10 by ${yearOf(high)}`,
  ].filter((p): p is string => !!p)
  const summary = parts.join(', ').replace(/^./, (c) => c.toUpperCase())

  return (
    <div className="relative h-5" title={summary}>
      {/* The same words for a screen reader, which the bar alone can't give. */}
      <span className="sr-only">{summary}</span>
      {ticks.map((year) => (
        <span
          key={year}
          className="bg-ink-200 absolute inset-y-0 w-px"
          style={{ left: `${pos(year)}%` }}
        />
      ))}
      {left !== undefined && left < 100 && (
        <span
          className={clsx(
            'absolute top-1/2 h-2 -translate-y-1/2 rounded-full',
            openEnded
              ? 'from-primary-300 dark:from-primary-400 bg-gradient-to-r to-transparent'
              : 'bg-primary-300 dark:bg-primary-400'
          )}
          style={{ left: `${left}%`, width: `${Math.max(right - left, 1)}%` }}
        />
      )}
      {median !== undefined && median <= end && (
        <span
          className="bg-primary-600 ring-canvas-0 absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2"
          style={{ left: `${pos(median)}%` }}
        />
      )}
    </div>
  )
}

function MilestoneYear(props: { milestone: AiHubMilestone }) {
  const { median, laterFrom, never } = props.milestone
  return (
    <div className="flex flex-col items-end leading-tight">
      <span className="text-ink-1000 font-semibold tabular-nums">
        {median !== undefined
          ? yearOf(median)
          : never > 0.5
          ? 'Never'
          : laterFrom !== undefined
          ? `${yearOf(laterFrom)}+`
          : '?'}
      </span>
      {never >= 0.05 && never <= 0.5 && (
        <span className="text-ink-500 whitespace-nowrap text-[11px]">
          {formatAiOdds(never)} never
        </span>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Yes/no markets, by the year they run out.
// ---------------------------------------------------------------------------

export function AiDeadlines(props: { deadlines: AiHubDeadlineYear[] }) {
  const { deadlines } = props
  if (deadlines.length === 0) return null
  return (
    <div className="grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {deadlines.map(({ year, markets }) => (
        <section key={year} className={clsx(CARD, '!py-3')}>
          <h3 className="text-ink-1000 pb-1 text-lg font-bold tabular-nums">
            {year}
          </h3>
          <ul className="divide-ink-200 dark:divide-ink-300 divide-y">
            {markets.map((m) => {
              const points = Number.isFinite(m.probChangeWeek)
                ? Math.round(m.probChangeWeek * 100)
                : 0
              return (
                <li key={m.contractId} className="flex items-center gap-3 py-2">
                  <MarketLink
                    market={m}
                    section="deadline"
                    className="line-clamp-2 min-w-0 flex-1 text-sm leading-snug"
                  />
                  <span className="flex shrink-0 flex-col items-end leading-tight">
                    <span className="text-ink-1000 font-semibold tabular-nums">
                      {formatAiOdds(m.prob)}
                    </span>
                    {points !== 0 && (
                      <span
                        className={clsx(
                          'text-[11px] font-medium tabular-nums',
                          points > 0 ? 'text-teal-600' : 'text-scarlet-500'
                        )}
                        title="Change this week"
                      >
                        {points > 0 ? '+' : '−'}
                        {Math.abs(points)}
                      </span>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}
