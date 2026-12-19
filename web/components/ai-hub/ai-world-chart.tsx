import clsx from 'clsx'
import { maxBy, min, orderBy, sortBy } from 'lodash'
import Link from 'next/link'
import { Fragment, useCallback, useEffect, useState } from 'react'

import {
  AiHubWorldLine,
  AiWorldKey,
  aiEvenOddsYear,
  aiWorldExpectedCount,
  aiWorldLineOdds,
  formatAiOdds,
} from 'common/ai-hub'
import { MultiContract } from 'common/contract'
import { SizedContainer } from 'web/components/sized-container'
import { useLiveContract } from 'web/hooks/use-contract'
import { track } from 'web/lib/service/analytics'

import { AiMarketBetButton } from './ai-curve-bet-button'
import { hoverBoxLeft, useYearSlider } from './use-year-slider'

// One colour per line, light and dark. A line keeps its colour whichever
// other lines are drawn. In the order the lines are listed, neighbours stay
// apart for colour-blind readers on both page backgrounds; the names at the
// line ends and the table say which is which without colour. Marks take the
// colour; text stays in the page's own ink.
const LINE_COLOR: Record<AiWorldKey, string> = {
  agi: 'text-[#257de0] dark:text-[#338ced]',
  encryption: 'text-[#f47230] dark:text-[#e76624]',
  jobs: 'text-[#00b894] dark:text-[#00a888]',
  economy: 'text-[#f2a600] dark:text-[#d28e05]',
  college: 'text-[#ee7fac] dark:text-[#e24d8b]',
  smoking: 'text-[#008a17] dark:text-[#0aac23]',
  climate: 'text-[#6a4ce2] dark:text-[#9887ef]',
  hunger: 'text-[#ec4647] dark:text-[#eb6263]',
}

const probAt = (line: AiHubWorldLine, i: number) => {
  const prob = line.byYear.at(i)?.prob
  return prob !== undefined && Number.isFinite(prob)
    ? Math.max(0, Math.min(1, prob))
    : 0
}

// "1.6", and "2" for a whole number.
const countText = (count: number) =>
  (Number.isFinite(count) ? count : 0).toFixed(1).replace(/\.0$/, '')

export function AiWorldSection(props: {
  lines: AiHubWorldLine[]
  // When the page's numbers were worked out.
  updatedTime: number
}) {
  const { updatedTime } = props
  // Each line's market as it is this second. The page's own copy can be a few
  // minutes old, and a line should move when someone bets on it.
  const [live, setLive] = useState<{ [contractId: string]: MultiContract }>({})
  const onLive = useCallback(
    (contract: MultiContract) =>
      setLive((was) =>
        was[contract.id] === contract
          ? was
          : { ...was, [contract.id]: contract }
      ),
    []
  )
  const [active, setActive] = useState<AiWorldKey>()

  const lines = props.lines.map((line): AiHubWorldLine => {
    const contract = live[line.contractId] ?? line.contract
    const years = line.byYear.map((p) => p.year)
    return {
      ...line,
      contract,
      byYear: aiWorldLineOdds(contract, years, updatedTime) ?? line.byYear,
    }
  })
  const first = lines.at(0)
  if (!first) return null
  const years = first.byYear.map((p) => p.year)
  const lastYear = years.at(-1)
  if (lastYear === undefined) return null

  const even = lines.map((line) => ({
    line,
    year: aiEvenOddsYear(line.byYear),
  }))
  // The first year any line reaches even odds, and every line that does so
  // by then.
  const soonestYear = min(even.flatMap((e) => e.year ?? []))
  const soonest = even.flatMap((e) =>
    e.year !== undefined && e.year === soonestYear ? [e.line] : []
  )
  const closest = maxBy(lines, (line) => probAt(line, -1))
  const expected = aiWorldExpectedCount(lines)

  return (
    <div className="bg-canvas-0 border-ink-200 dark:border-ink-300 flex flex-col gap-4 rounded-xl border p-4 sm:p-5">
      {props.lines.map((line) => (
        <LineWatcher
          key={line.contractId}
          contract={line.contract}
          onLive={onLive}
        />
      ))}
      <div className="flex flex-col gap-1.5">
        <p className="text-ink-900 text-lg leading-snug">
          {soonestYear !== undefined ? (
            <>
              First to reach even odds:{' '}
              {soonest.map((line, i) => (
                <Fragment key={line.key}>
                  {i > 0 && (i === soonest.length - 1 ? ' and ' : ', ')}
                  <span className="font-semibold">{line.label}</span>
                </Fragment>
              ))}
              , by the end of{' '}
              <span className="font-semibold tabular-nums">{soonestYear}</span>.
            </>
          ) : (
            closest && (
              <>
                Traders give none of these even odds by {lastYear}. The closest
                is <span className="font-semibold">{closest.label}</span>, at{' '}
                <span className="font-semibold tabular-nums">
                  {formatAiOdds(probAt(closest, -1))}
                </span>
                .
              </>
            )
          )}
        </p>
        <p className="text-ink-600 max-w-3xl text-sm">
          A point on a line is the chance the thing has happened by the end of
          that year. A line that climbs early is traders saying
          &ldquo;soon&rdquo;. A flat one is &ldquo;nothing ever happens&rdquo;.
        </p>
      </div>

      {years.length > 1 && (
        <figure className="min-w-0">
          <SizedContainer className="h-64 w-full sm:h-80 lg:h-96">
            {(width, height) => (
              <WorldChart
                lines={lines}
                years={years}
                expected={expected}
                width={width}
                height={height}
                active={active}
                setActive={setActive}
              />
            )}
          </SizedContainer>
          {lines.length > 1 && (
            <figcaption className="text-ink-500 pt-1 text-xs">
              <ExpectedSummary
                expected={expected}
                years={years}
                total={lines.length}
              />
            </figcaption>
          )}
        </figure>
      )}

      <WorldTable
        lines={lines}
        years={years}
        even={even.map((e) => e.year)}
        active={active}
        setActive={setActive}
      />
    </div>
  )
}

// Follows one line's market, and hands each newer copy of it up.
function LineWatcher(props: {
  contract: MultiContract
  onLive: (contract: MultiContract) => void
}) {
  const { onLive } = props
  const contract = useLiveContract(props.contract)
  useEffect(() => onLive(contract), [contract, onLive])
  return null
}

// The lines added up, at three years across the chart.
function ExpectedSummary(props: {
  expected: { year: number; count: number }[]
  years: number[]
  total: number
}) {
  const { expected, years, total } = props
  const decades = years.filter((year) => year % 10 === 0)
  const shown = (decades.length > 0 ? decades : years.slice(-1)).slice(0, 3)
  const parts = shown.flatMap((year) => {
    const at = expected.find((e) => e.year === year)
    return at ? [`${countText(at.count)} by the end of ${year}`] : []
  })
  if (parts.length === 0) return null
  const list =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return (
    <>
      Add the lines up and traders expect about {list}, of the {total} here.
    </>
  )
}

// ---------------------------------------------------------------------------
// The chart, drawn in real pixels so its text is the same size on any screen.
// ---------------------------------------------------------------------------

const LEFT = 36
const TOP = 12
// Room under the plot for the years.
const AXIS = 24
const EDGE = 12
// Room on the right for the lines' names, on a chart wide enough to spare it.
const NAMES = 204
const NAMES_FROM_WIDTH = 620
const NAME_GAP = 16
// How wide the box of one year's numbers is, and on a narrow chart.
const BOX = 240
const NARROW_BOX = 208
// The least room, in pixels, between the first year written under the axis
// and the next one, for the two not to touch.
const YEAR_ROOM = 48

// Moves labels apart so none sits on another: each at least `gap` under the
// one above, and the lot pushed back up if that runs off the bottom.
function spread(ys: number[], gap: number, max: number) {
  const out = [...ys]
  for (let i = 1; i < out.length; i++)
    out[i] = Math.max(out[i], out[i - 1] + gap)
  const lastIndex = out.length - 1
  if (lastIndex >= 0 && out[lastIndex] > max) {
    out[lastIndex] = max
    for (let i = lastIndex - 1; i >= 0; i--)
      out[i] = Math.min(out[i], out[i + 1] - gap)
  }
  return out
}

function WorldChart(props: {
  lines: AiHubWorldLine[]
  years: number[]
  expected: { year: number; count: number }[]
  width: number
  height: number
  active: AiWorldKey | undefined
  setActive: (key: AiWorldKey | undefined) => void
}) {
  const { lines, years, expected, width, height, active, setActive } = props
  const named = width >= NAMES_FROM_WIDTH
  const right = width - (named ? NAMES : EDGE)
  const bottom = height - AXIS
  const firstYear = years[0]
  const lastYear = years[years.length - 1]
  const sx = (year: number) =>
    LEFT + ((year - firstYear) / (lastYear - firstYear)) * (right - LEFT)
  const sy = (prob: number) => bottom - prob * (bottom - TOP)
  const xs = years.map(sx)
  const lastIndex = years.length - 1

  const slider = useYearSlider({ xs, width })
  const { picked } = slider
  const boxWidth = Math.min(named ? BOX : NARROW_BOX, width)
  const spoken = (i: number) =>
    `By the end of ${years[i]}: ${lines
      .map((line) => `${line.label} ${formatAiOdds(probAt(line, i))}`)
      .join('; ')}`

  // Years written under the axis: every fifth, and the first when it has room.
  const fifths = years.filter((year) => year % 5 === 0 && year !== firstYear)
  const nextWritten = fifths.at(0)
  const written =
    nextWritten === undefined || sx(nextWritten) - sx(firstYear) >= YEAR_ROOM
      ? [firstYear, ...fifths]
      : fifths

  // The names at the line ends, top to bottom, moved apart where lines end
  // close together.
  const ends = sortBy(
    lines.map((line) => ({ line, y: sy(probAt(line, lastIndex)) })),
    (e) => e.y
  )
  const nameYs = spread(
    ends.map((e) => e.y),
    NAME_GAP,
    bottom
  )

  return (
    <div
      ref={slider.chart}
      role="slider"
      tabIndex={0}
      aria-label={`Chance that each of ${lines.length} things has happened by the end of a year. Arrow keys change the year.`}
      aria-orientation="horizontal"
      aria-valuemin={firstYear}
      aria-valuemax={lastYear}
      aria-valuenow={years[picked ?? 0]}
      aria-valuetext={spoken(picked ?? 0)}
      onKeyDown={slider.onKeyDown}
      onFocus={slider.onFocus}
      onBlur={slider.onBlur}
      className="focus-visible:ring-primary-500 relative h-full w-full rounded-md outline-none focus-visible:ring-2"
    >
      <svg
        width={width}
        height={height}
        className="block touch-pan-y select-none"
        aria-hidden
      >
        {[0, 0.25, 0.5, 0.75, 1].map((p) => (
          <g key={p}>
            <line
              x1={LEFT}
              x2={right}
              y1={sy(p)}
              y2={sy(p)}
              className={
                p === 0
                  ? 'stroke-ink-300'
                  : p === 0.5
                  ? 'stroke-ink-400'
                  : 'stroke-ink-200'
              }
              strokeDasharray={p === 0.5 ? '4 3' : undefined}
            />
            <text
              x={LEFT - 6}
              y={sy(p) + 4}
              textAnchor="end"
              className="fill-ink-500 tabular-nums"
              style={{ fontSize: 11 }}
            >
              {p * 100}%
            </text>
          </g>
        ))}
        {/* At the right, where fewer lines cross the halfway mark. */}
        <text
          x={right - 4}
          y={sy(0.5) - 5}
          textAnchor="end"
          className="fill-ink-500"
          style={{ fontSize: 11 }}
        >
          Even odds
        </text>
        {/* A mark for every year that has prices. */}
        {years.map((year) => (
          <line
            key={year}
            x1={sx(year)}
            x2={sx(year)}
            y1={bottom}
            y2={bottom + 4}
            className="stroke-ink-300"
          />
        ))}
        {written.map((year) => (
          <text
            key={year}
            x={sx(year)}
            y={bottom + 17}
            textAnchor={
              year === firstYear
                ? 'start'
                : year === lastYear && !named
                ? 'end'
                : 'middle'
            }
            className="fill-ink-500 tabular-nums"
            style={{ fontSize: 11 }}
          >
            {year}
          </text>
        ))}

        {picked !== undefined && (
          <line
            x1={xs[picked]}
            x2={xs[picked]}
            y1={TOP}
            y2={bottom}
            className="stroke-ink-400"
          />
        )}
        {/* The line picked out in the table or by its name is drawn last. */}
        {sortBy(lines, (line) => (line.key === active ? 1 : 0)).map((line) => (
          <g
            key={line.key}
            className={clsx(
              LINE_COLOR[line.key],
              'transition-opacity',
              active !== undefined && active !== line.key && 'opacity-20'
            )}
          >
            <path
              d={`M${years
                .map(
                  (_, i) =>
                    `${xs[i].toFixed(1)},${sy(probAt(line, i)).toFixed(1)}`
                )
                .join('L')}`}
              fill="none"
              stroke="currentColor"
              strokeWidth={line.key === active ? 3 : 2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            {picked !== undefined && (
              <circle
                cx={xs[picked]}
                cy={sy(probAt(line, picked))}
                r={4.5}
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
          width={right - LEFT}
          height={bottom - TOP}
          fill="transparent"
          onPointerMove={slider.onPointer}
          onPointerDown={slider.onPointer}
          onPointerLeave={slider.onPointerLeave}
        />
        {named &&
          ends.map(({ line, y }, i) => (
            <g
              key={line.key}
              onPointerEnter={() => setActive(line.key)}
              onPointerLeave={() => setActive(undefined)}
              className={clsx(
                'transition-opacity',
                active !== undefined && active !== line.key && 'opacity-30'
              )}
            >
              <g className={LINE_COLOR[line.key]}>
                <line
                  x1={right}
                  x2={right + 12}
                  y1={y}
                  y2={nameYs[i]}
                  stroke="currentColor"
                  strokeOpacity={0.6}
                />
                <circle
                  cx={right}
                  cy={y}
                  r={3.5}
                  fill="currentColor"
                  className="stroke-canvas-0"
                  strokeWidth={1.5}
                />
              </g>
              <text x={right + 16} y={nameYs[i] + 4} style={{ fontSize: 12 }}>
                <tspan className="fill-ink-900 font-medium">{line.label}</tspan>
                <tspan className="fill-ink-600 tabular-nums" dx={6}>
                  {formatAiOdds(probAt(line, lastIndex))}
                </tspan>
              </text>
            </g>
          ))}
      </svg>
      {picked !== undefined && (
        <div
          className="bg-canvas-0 border-ink-200 dark:border-ink-300 pointer-events-none absolute top-0 z-10 rounded-lg border p-2 text-xs shadow-md"
          style={{
            left: hoverBoxLeft(xs[picked], width, boxWidth),
            width: boxWidth,
          }}
        >
          <div className="text-ink-600 pb-1">By the end of {years[picked]}</div>
          {/* Likeliest first. */}
          {orderBy(lines, (line) => probAt(line, picked), 'desc').map(
            (line) => (
              <div key={line.key} className="flex items-center gap-1.5">
                <span
                  className={clsx(
                    'h-0.5 w-3 shrink-0 rounded-full bg-current',
                    LINE_COLOR[line.key]
                  )}
                />
                <span className="text-ink-800 min-w-0 flex-1 truncate">
                  {line.label}
                </span>
                <span className="text-ink-1000 font-semibold tabular-nums">
                  {formatAiOdds(probAt(line, picked))}
                </span>
              </div>
            )
          )}
          {lines.length > 1 && (
            <div className="text-ink-600 border-ink-200 dark:border-ink-300 mt-1 border-t pt-1">
              About {countText(expected.at(picked)?.count ?? 0)} of the{' '}
              {lines.length} by then
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// The same odds as a table: the chart's legend, and where to bet.
// ---------------------------------------------------------------------------

function WorldTable(props: {
  lines: AiHubWorldLine[]
  years: number[]
  // The even-odds year of each line, in the lines' order.
  even: (number | undefined)[]
  active: AiWorldKey | undefined
  setActive: (key: AiWorldKey | undefined) => void
}) {
  const { lines, years, even, active, setActive } = props
  const lastYear = years[years.length - 1]
  // Every fifth year, and on a phone every tenth.
  const fifths = years.filter((year) => year % 5 === 0)
  const columns = (fifths.length > 0 ? fifths : years.slice(-1)).map(
    (year) => ({
      year,
      i: years.indexOf(year),
      narrow: year % 10 === 0 || fifths.length === 0,
    })
  )

  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-ink-500 text-xs">
          <th className="pb-1 text-left font-normal">
            What changes, and its chance by the end of
          </th>
          {columns.map(({ year, narrow }) => (
            <th
              key={year}
              className={clsx(
                'pb-1 pl-3 text-right font-normal tabular-nums',
                !narrow && 'hidden md:table-cell'
              )}
            >
              {year}
            </th>
          ))}
          <th className="hidden whitespace-nowrap pb-1 pl-4 text-right font-normal sm:table-cell">
            Even odds by
          </th>
          <th className="hidden sm:table-cell">
            <span className="sr-only">Bet</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {lines.map((line, index) => {
          const evenYear = even[index]
          return (
            <tr
              key={line.key}
              onPointerEnter={() => setActive(line.key)}
              onPointerLeave={() => setActive(undefined)}
              className={clsx(
                'border-ink-200 dark:border-ink-300 border-t transition-colors',
                active === line.key && 'bg-ink-100'
              )}
            >
              <td className="py-2 pl-1">
                <div className="flex items-start gap-2">
                  <span
                    className={clsx(
                      'mt-2 h-1 w-4 shrink-0 rounded-full bg-current',
                      LINE_COLOR[line.key]
                    )}
                    aria-hidden
                  />
                  <div className="min-w-0">
                    <div className="text-ink-1000 font-semibold leading-snug">
                      {line.label}
                    </div>
                    <Link
                      href={`/${line.creatorUsername}/${line.slug}`}
                      onClick={() =>
                        track('click ai hub market', {
                          slug: line.slug,
                          contractId: line.contractId,
                          section: 'world',
                        })
                      }
                      className="text-ink-700 hover:text-primary-700 line-clamp-2 text-xs leading-snug outline-none focus-visible:underline"
                    >
                      {line.question}
                    </Link>
                    <div className="text-ink-500 text-xs">
                      {line.traders.toLocaleString('en-US')} traders
                      <span className="sm:hidden">
                        {' · even odds '}
                        {evenYear !== undefined
                          ? `by ${evenYear}`
                          : `not by ${lastYear}`}
                      </span>
                    </div>
                    <div className="pt-1.5 sm:hidden">
                      <AiMarketBetButton
                        contract={line.contract}
                        line={line.label}
                      />
                    </div>
                  </div>
                </div>
              </td>
              {columns.map(({ year, i, narrow }) => (
                <td
                  key={year}
                  className={clsx(
                    'text-ink-1000 py-2 pl-3 text-right align-top font-semibold tabular-nums',
                    !narrow && 'hidden md:table-cell'
                  )}
                >
                  {formatAiOdds(probAt(line, i))}
                </td>
              ))}
              <td className="text-ink-1000 hidden whitespace-nowrap py-2 pl-4 text-right align-top font-semibold tabular-nums sm:table-cell">
                {evenYear !== undefined ? evenYear : `Not by ${lastYear}`}
              </td>
              <td className="hidden py-2 pl-4 pr-1 text-right align-top sm:table-cell">
                <AiMarketBetButton contract={line.contract} line={line.label} />
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
