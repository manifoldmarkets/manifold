import clsx from 'clsx'
import { maxBy, range } from 'lodash'
import Link from 'next/link'
import { useState } from 'react'

import {
  AI_CURVE_EPOCH,
  AI_CURVE_HUMAN_LEVEL,
  AI_CURVE_SPAN_YEARS,
  AI_CURVES,
  AiCurveGroup,
  AiCurveKey,
  aiCurveCrossing,
  aiCurveGroupOdds,
  aiCurveLevel,
  formatAiOdds,
} from 'common/ai-hub'
import { MultiContract, contractPath } from 'common/contract'
import { answerToRange } from 'common/number'
import { useLiveContract } from 'web/hooks/use-contract'
import { track } from 'web/lib/service/analytics'

import { AiCurveBetButton } from './ai-curve-bet-button'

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

// 2029.4 -> "mid-2029", for an answer that ends part of the way through a year.
function yearWords(year: number) {
  const whole = Math.floor(year)
  const part = year - whole
  return part < 0.25
    ? `early ${whole}`
    : part < 0.75
    ? `mid-${whole}`
    : `late ${whole}`
}

// The years a line's answers cover, as a label ("2029 or 2030") and as the end
// of a sentence ("in 2029 or 2030").
function groupYears(group: AiCurveGroup) {
  const { from, to, never } = group
  const whole = (year: number) => Number.isInteger(year)
  const text = (label: string, phrase: string) => ({ label, phrase })
  if (from === undefined) {
    // From today, or with no dated answer at all.
    if (to === undefined)
      return never ? text('Never', 'never') : text('Any time', 'at any time')
    const end = whole(to) ? `${to}` : yearWords(to)
    return text(`Before ${end}`, `before ${end}`)
  }
  if (to === undefined) {
    const start = whole(from) ? `${from}` : yearWords(from)
    const tail = never ? ', or never' : ''
    return text(`${start} or later${tail}`, `in ${start} or later${tail}`)
  }
  if (!whole(from) || !whole(to)) {
    const span = `${yearWords(from)} to ${yearWords(to)}`
    return text(span.charAt(0).toUpperCase() + span.slice(1), `from ${span}`)
  }
  const span =
    to - from <= 1
      ? `${from}`
      : to - from === 2
      ? `${from} or ${from + 1}`
      : `${from} to ${to - 1}`
  return text(span, to - from > 2 ? `from ${span}` : `in ${span}`)
}

type Row = {
  group: AiCurveGroup
  curves: typeof AI_CURVES
  // The lines' names, "O(log n) or O(1)" when two share the answers.
  name: string
  odds: number
  years: { label: string; phrase: string }
}

export function AiCurveSection(props: {
  contract: MultiContract
  groups: AiCurveGroup[]
}) {
  const { groups } = props
  const contract = useLiveContract(props.contract)
  const [active, setActive] = useState<AiCurveKey[]>()

  const rows: Row[] = groups.map((group) => {
    const curves = AI_CURVES.filter((c) => group.keys.includes(c.key))
    return {
      group,
      curves,
      name: curves.map((c) => c.notation).join(' or '),
      odds: aiCurveGroupOdds(group, contract.answers),
      years: groupYears(group),
    }
  })
  const top = maxBy(rows, (r) => r.odds)

  return (
    <div className="bg-canvas-0 border-ink-200 dark:border-ink-300 flex flex-col gap-4 rounded-xl border p-4 sm:p-5">
      <div className="flex flex-col gap-1.5">
        {top && (
          <p className="text-ink-900 text-lg leading-snug">
            Traders&apos; favourite is{' '}
            <span className="font-semibold">{top.name}</span>
            {top.curves.length === 1 && (
              <>
                :{' '}
                <span className="italic">
                  &ldquo;{top.curves[0].caption}&rdquo;
                </span>
              </>
            )}{' '}
            <span className="text-ink-600 whitespace-nowrap">
              {formatAiOdds(top.odds)} chance
            </span>
          </p>
        )}
        <CurveSource contract={contract} />
      </div>
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <figure className="min-w-0">
          <CurveChart rows={rows} active={active} setActive={setActive} />
          <figcaption className="text-ink-500 pt-1 text-xs">
            A thicker line is a likelier one. After a chart by Chris Albon.
          </figcaption>
        </figure>
        <CurveRows
          contract={contract}
          rows={rows}
          active={active}
          setActive={setActive}
        />
      </div>
    </div>
  )
}

// Where the odds come from, said in the open: one market, and how its answers
// become lines.
function CurveSource(props: { contract: MultiContract }) {
  const { contract } = props
  // A number market's top answer is written as one more year ("2049-2050"),
  // and is read as that year or any later one.
  const lastAnswer =
    contract.outcomeType === 'NUMBER'
      ? maxBy(contract.answers, (a) => a.index)
      : undefined
  return (
    <p className="text-ink-600 max-w-3xl text-sm">
      These odds come from one market,{' '}
      <Link
        href={contractPath(contract)}
        onClick={() =>
          track('click ai hub market', {
            slug: contract.slug,
            contractId: contract.id,
            section: 'curve source',
          })
        }
        className="text-primary-700 font-medium hover:underline"
      >
        {contract.question}
      </Link>{' '}
      ({contract.uniqueBettorCount.toLocaleString('en-US')} traders). Each line
      takes the market&apos;s answers for the years it would get to human-level
      AI, and its chance is those answers added up.
      {/* Only a number market's ticket opens with the answers picked. */}
      {contract.outcomeType === 'NUMBER' &&
        ' Bet on a line and you buy those answers.'}
      {lastAnswer &&
        ` The market's last answer, ${lastAnswer.text}, is read as ${
          answerToRange(lastAnswer)[0]
        } or later.`}
    </p>
  )
}

function CurveChart(props: {
  rows: Row[]
  active: AiCurveKey[] | undefined
  setActive: (keys: AiCurveKey[] | undefined) => void
}) {
  const { rows, active, setActive } = props
  const rowOf = (key: AiCurveKey) =>
    rows.find((r) => r.group.keys.includes(key))
  // Lines that share their answers share the odds between them, for how thick
  // each is drawn. Only a line with answers of its own gets a figure.
  const drawn = (key: AiCurveKey) => {
    const row = rowOf(key)
    return row ? row.odds / row.group.keys.length : 0
  }
  const figure = (key: AiCurveKey) => {
    const row = rowOf(key)
    return row && row.group.keys.length === 1
      ? formatAiOdds(row.odds)
      : undefined
  }
  const most = Math.max(...AI_CURVES.map((c) => drawn(c.key)), 0.0001)
  const summary = rows
    .map((r) => `${r.name} ${formatAiOdds(r.odds)}`)
    .join(', ')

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
        const share = drawn(line.key) / most
        const dimmed = active !== undefined && !active.includes(line.key)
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
                  {figure(line.key)}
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
                  {figure(line.key)}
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
              onPointerEnter={() =>
                setActive(rowOf(line.key)?.group.keys ?? [line.key])
              }
              onPointerLeave={() => setActive(undefined)}
            />
          </g>
        )
      })}
    </svg>
  )
}

// The same odds as a list: the chart's legend, its table, and where to bet.
function CurveRows(props: {
  contract: MultiContract
  rows: Row[]
  active: AiCurveKey[] | undefined
  setActive: (keys: AiCurveKey[] | undefined) => void
}) {
  const { contract, rows, active, setActive } = props
  return (
    <div className="min-w-0">
      <div className="text-ink-500 px-2 pb-1 text-xs">
        Line, the years it gets to human-level AI, and the chance
      </div>
      <ul className="flex flex-col">
        {rows.map((row) => {
          const { group, curves, odds } = row
          const share = Number.isFinite(odds) ? odds : 0
          const first = curves[0]
          if (!first) return null
          return (
            <li
              key={first.key}
              onPointerEnter={() => setActive(group.keys)}
              onPointerLeave={() => setActive(undefined)}
              className={clsx(
                'flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors',
                active?.includes(first.key) && 'bg-ink-100'
              )}
            >
              <div className="min-w-0 flex-1">
                {curves.map((curve) => (
                  <div
                    key={curve.key}
                    className="flex flex-wrap items-baseline gap-x-2"
                  >
                    <span
                      className={clsx(
                        'h-1 w-4 shrink-0 self-center rounded-full bg-current',
                        LINE_COLOR[curve.key]
                      )}
                      aria-hidden
                    />
                    <span className="text-ink-1000 font-semibold">
                      {curve.notation}
                    </span>
                    <span className="text-ink-700 text-sm italic">
                      &ldquo;{curve.caption}&rdquo;
                    </span>
                  </div>
                ))}
                <div className="text-ink-500 text-xs">
                  {row.years.label}
                  {curves.length > 1 &&
                    ' · the market can’t tell these lines apart'}
                </div>
                <div className="bg-ink-100 dark:bg-ink-200 mt-1 h-1.5 overflow-hidden rounded-full">
                  <div
                    className={clsx(
                      'h-full rounded-full bg-current',
                      LINE_COLOR[first.key]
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
              <AiCurveBetButton
                contract={contract}
                group={group}
                line={row.name}
                years={row.years.phrase}
              />
            </li>
          )
        })}
      </ul>
    </div>
  )
}
