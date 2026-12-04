import clsx from 'clsx'
import { maxBy, range } from 'lodash'
import Link from 'next/link'
import { useState } from 'react'

import {
  AI_CURVE_EPOCH,
  AI_CURVE_HUMAN_LEVEL,
  AI_CURVE_SPAN_YEARS,
  AI_CURVES,
  AiCurveKey,
  AiCurveOdds,
  AiHubCurveSlice,
  aiCurveBands,
  aiCurveCrossing,
  aiCurveLevel,
  formatAiOdds,
  OPEN_ENDED_HALF_LIFE_YEARS,
} from 'common/ai-hub'
import { track } from 'web/lib/service/analytics'

// One colour per line, light and dark, in an order checked for colour-blind
// separation between neighbours on both page backgrounds. Marks take the
// colour; text stays in the page's own ink.
const LINE_COLOR: Record<AiCurveKey, string> = {
  factorial: 'text-[#257de0] dark:text-[#338ced]',
  exponential: 'text-[#f47230] dark:text-[#e76624]',
  quadratic: 'text-[#00b894] dark:text-[#00a888]',
  nlogn: 'text-[#f2a600] dark:text-[#d28e05]',
  linear: 'text-[#ee7fac] dark:text-[#e24d8b]',
  log: 'text-[#008a17] dark:text-[#0aac23]',
  constant: 'text-[#6a4ce2] dark:text-[#9887ef]',
}

// The drawing, in its own units.
const W = 420
const H = 290
const LEFT = 30
const RIGHT = 408
const TOP = 46
const BOTTOM = 262
// A little headroom above human level, so the fast lines visibly go through it.
const Y_MAX = 1.12
const HUMAN = AI_CURVE_HUMAN_LEVEL
const sx = (years: number) =>
  LEFT + (years / AI_CURVE_SPAN_YEARS) * (RIGHT - LEFT)
const sy = (level: number) => BOTTOM - (level / Y_MAX) * (BOTTOM - TOP)

const STEPS = 120
const LINES = AI_CURVES.map((curve) => {
  // Draw until the line leaves through the top, or the decade ends.
  const exit = aiCurveCrossing(curve.key, Y_MAX)
  const last = Math.min(exit, AI_CURVE_SPAN_YEARS)
  const at = (t: number) => Math.min(aiCurveLevel(curve.key, t), Y_MAX)
  const points = range(STEPS + 1).map((i) => {
    const t = (i / STEPS) * last
    return `${sx(t).toFixed(1)},${sy(at(t)).toFixed(1)}`
  })
  const human = aiCurveCrossing(curve.key, HUMAN)
  return {
    ...curve,
    path: `M${points.join('L')}`,
    endX: sx(last),
    endY: sy(at(last)),
    leavesTop: exit <= AI_CURVE_SPAN_YEARS,
    // Where it crosses human level, when that is on the chart.
    humanX: human <= AI_CURVE_SPAN_YEARS ? sx(human) : undefined,
  }
})

// 2029.4 -> "mid-2029". The bands are too rough for anything finer.
function yearWords(year: number) {
  const whole = Math.floor(year)
  const part = year - whole
  return part < 0.25
    ? `early ${whole}`
    : part < 0.75
    ? `mid-${whole}`
    : `late ${whole}`
}

// The years each line owns in a market on when AI reaches human level, in
// words: the same split the odds are made with.
const WHEN = (() => {
  const when = {} as Record<AiCurveKey, string>
  for (const band of aiCurveBands(HUMAN)) {
    const text = !Number.isFinite(band.from)
      ? `Before ${yearWords(band.to)}`
      : !Number.isFinite(band.to)
      ? `After ${yearWords(band.from)}, or never`
      : `${yearWords(band.from)} to ${yearWords(band.to)}`
    for (const key of band.keys)
      when[key] = text.charAt(0).toUpperCase() + text.slice(1)
  }
  return when
})()

export function AiCurveSection(props: {
  odds: AiCurveOdds
  slices: AiHubCurveSlice[]
}) {
  const { odds, slices } = props
  const [active, setActive] = useState<AiCurveKey>()
  const top = maxBy(AI_CURVES, (c) => odds[c.key])

  return (
    <div className="bg-canvas-0 border-ink-200 dark:border-ink-300 flex flex-col gap-4 rounded-xl border p-4 sm:p-5">
      {top && (
        <p className="text-ink-900 text-lg leading-snug">
          Traders&apos; favourite is{' '}
          <span className="font-semibold">{top.notation}</span>:{' '}
          <span className="italic">&ldquo;{top.caption}&rdquo;</span>{' '}
          <span className="text-ink-600 whitespace-nowrap">
            {formatAiOdds(odds[top.key])} chance
          </span>
        </p>
      )}
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <figure className="min-w-0">
          <CurveChart odds={odds} active={active} setActive={setActive} />
          <figcaption className="text-ink-500 pt-1 text-xs">
            A thicker line is a likelier one. After a chart by Chris Albon.
          </figcaption>
        </figure>
        <CurveOdds odds={odds} active={active} setActive={setActive} />
      </div>
      <CurveSources slices={slices} />
    </div>
  )
}

function CurveChart(props: {
  odds: AiCurveOdds
  active: AiCurveKey | undefined
  setActive: (key: AiCurveKey | undefined) => void
}) {
  const { odds, active, setActive } = props
  const most = Math.max(...AI_CURVES.map((c) => odds[c.key]), 0.0001)
  const summary = AI_CURVES.map(
    (c) => `${c.notation} ${formatAiOdds(odds[c.key])}`
  ).join(', ')

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="h-auto w-full select-none"
      role="img"
      aria-label={`AI capability over the ten years from ${AI_CURVE_EPOCH}, one line per growth rate, with the odds traders give each: ${summary}.`}
    >
      {/* Axes */}
      <line
        x1={LEFT}
        x2={LEFT}
        y1={TOP - 6}
        y2={BOTTOM}
        className="stroke-ink-300"
      />
      <line
        x1={LEFT}
        x2={RIGHT}
        y1={BOTTOM}
        y2={BOTTOM}
        className="stroke-ink-300"
      />
      <text
        transform={`rotate(-90 12 ${(TOP + BOTTOM) / 2})`}
        x={12}
        y={(TOP + BOTTOM) / 2}
        textAnchor="middle"
        className="fill-ink-500"
        style={{ fontSize: 10 }}
      >
        AI capability
      </text>
      {range(0, AI_CURVE_SPAN_YEARS + 1, 2).map((years) => (
        <g key={years}>
          <line
            x1={sx(years)}
            x2={sx(years)}
            y1={BOTTOM}
            y2={BOTTOM + 3}
            className="stroke-ink-300"
          />
          <text
            x={sx(years)}
            y={BOTTOM + 15}
            textAnchor={
              years === 0
                ? 'start'
                : years === AI_CURVE_SPAN_YEARS
                ? 'end'
                : 'middle'
            }
            className="fill-ink-500 tabular-nums"
            style={{ fontSize: 10 }}
          >
            {AI_CURVE_EPOCH + years}
          </text>
        </g>
      ))}

      {/* Human level: the question the markets ask is when a line gets here. */}
      <line
        x1={LEFT}
        x2={RIGHT}
        y1={sy(HUMAN)}
        y2={sy(HUMAN)}
        className="stroke-ink-500"
        strokeDasharray="4 3"
      />
      <text
        x={sx(7.2)}
        y={sy(HUMAN) - 5}
        textAnchor="middle"
        className="fill-ink-600"
        style={{ fontSize: 10 }}
      >
        Human-level AI
      </text>
      {LINES.map(
        (line) =>
          line.humanX !== undefined && (
            <line
              key={line.key}
              x1={line.humanX}
              x2={line.humanX}
              y1={sy(HUMAN)}
              y2={BOTTOM}
              className="stroke-ink-300"
              strokeDasharray="1 3"
            />
          )
      )}

      {LINES.map((line) => {
        const share = odds[line.key] / most
        const dimmed = active !== undefined && active !== line.key
        return (
          <g
            key={line.key}
            className={clsx(
              LINE_COLOR[line.key],
              'transition-opacity',
              dimmed && 'opacity-20'
            )}
          >
            <path
              d={line.path}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5 + 4.5 * share}
              strokeOpacity={0.6 + 0.4 * share}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {line.humanX !== undefined && (
              <circle
                cx={line.humanX}
                cy={sy(HUMAN)}
                r={3.5}
                fill="currentColor"
                className="stroke-canvas-0"
                strokeWidth={1.5}
              />
            )}
            {line.leavesTop ? (
              <>
                <text
                  x={line.endX}
                  y={TOP - 21}
                  textAnchor="middle"
                  className="fill-ink-900 font-semibold"
                  style={{ fontSize: 11 }}
                >
                  {line.notation}
                </text>
                <text
                  x={line.endX}
                  y={TOP - 8}
                  textAnchor="middle"
                  className="fill-ink-600 tabular-nums"
                  style={{ fontSize: 11 }}
                >
                  {formatAiOdds(odds[line.key])}
                </text>
              </>
            ) : (
              <text
                x={RIGHT - 3}
                y={line.endY - 6}
                textAnchor="end"
                style={{ fontSize: 11 }}
              >
                <tspan className="fill-ink-900 font-semibold">
                  {line.notation}
                </tspan>
                <tspan className="fill-ink-600 tabular-nums" dx={5}>
                  {formatAiOdds(odds[line.key])}
                </tspan>
              </text>
            )}
            {/* A wide invisible copy of the line, so it is easy to point at. */}
            <path
              d={line.path}
              fill="none"
              stroke="transparent"
              strokeWidth={14}
              pointerEvents="stroke"
              onPointerEnter={() => setActive(line.key)}
              onPointerLeave={() => setActive(undefined)}
            />
          </g>
        )
      })}
    </svg>
  )
}

// The same odds as a list: the chart's legend, and its table.
function CurveOdds(props: {
  odds: AiCurveOdds
  active: AiCurveKey | undefined
  setActive: (key: AiCurveKey | undefined) => void
}) {
  const { odds, active, setActive } = props
  return (
    <div className="min-w-0">
      <div className="text-ink-500 flex justify-between px-2 pb-1 text-xs">
        <span>Line, and when it reaches human-level AI</span>
        <span>Chance</span>
      </div>
      <ul className="flex flex-col">
        {AI_CURVES.map((curve) => {
          const share = Number.isFinite(odds[curve.key]) ? odds[curve.key] : 0
          return (
            <li
              key={curve.key}
              onPointerEnter={() => setActive(curve.key)}
              onPointerLeave={() => setActive(undefined)}
              className={clsx(
                'flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors',
                active === curve.key && 'bg-ink-100'
              )}
            >
              <span
                className={clsx(
                  'h-1 w-4 shrink-0 rounded-full bg-current',
                  LINE_COLOR[curve.key]
                )}
                aria-hidden
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-ink-1000 font-semibold">
                    {curve.notation}
                  </span>
                  <span className="text-ink-700 text-sm italic">
                    &ldquo;{curve.caption}&rdquo;
                  </span>
                </div>
                <div className="text-ink-500 text-xs">{WHEN[curve.key]}</div>
                <div className="bg-ink-100 dark:bg-ink-200 mt-1 h-1.5 overflow-hidden rounded-full">
                  <div
                    className={clsx(
                      'h-full rounded-full bg-current',
                      LINE_COLOR[curve.key]
                    )}
                    style={{
                      width: `${Math.max(0, Math.min(1, share)) * 100}%`,
                    }}
                  />
                </div>
              </div>
              <span className="text-ink-1000 w-12 shrink-0 text-right text-lg font-semibold tabular-nums">
                {formatAiOdds(share)}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function CurveSources(props: { slices: AiHubCurveSlice[] }) {
  const { slices } = props
  return (
    <details className="border-ink-200 dark:border-ink-300 group border-t pt-3 text-sm">
      <summary className="text-primary-700 cursor-pointer font-medium outline-none hover:underline group-open:pb-2">
        How these odds are worked out
      </summary>
      <div className="text-ink-700 flex max-w-3xl flex-col gap-2">
        <p>
          Each line reaches human-level AI at a different time. A market on when
          that happens puts odds on every year, so each line gets the odds for
          the years nearest its own date. The last two lines never get there,
          and split what is left.
        </p>
        <p>
          An &ldquo;or later&rdquo; answer is spread forward, half of it within{' '}
          {OPEN_ENDED_HALF_LIFE_YEARS} years. Where there are several markets,
          they are averaged by number of traders.
        </p>
        <ul className="flex flex-col gap-1">
          {slices.map((slice) => {
            const top = maxBy(AI_CURVES, (c) => slice.odds[c.key])
            return (
              <li key={slice.contractId} className="flex flex-wrap gap-x-2">
                <Link
                  href={`/${slice.creatorUsername}/${slice.slug}`}
                  onClick={() =>
                    track('click ai hub market', {
                      slug: slice.slug,
                      contractId: slice.contractId,
                      section: 'curve source',
                    })
                  }
                  className="text-primary-700 hover:underline"
                >
                  {slice.question}
                </Link>
                <span className="text-ink-500">
                  {slice.traders.toLocaleString('en-US')} traders
                  {top &&
                    `, mostly ${top.notation} (${formatAiOdds(
                      slice.odds[top.key]
                    )})`}
                </span>
              </li>
            )
          })}
        </ul>
      </div>
    </details>
  )
}
