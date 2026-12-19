import { useConditionOverlay } from '../../contract/condition-overlay-context'
import { Answer } from 'common/answer'
import { getAnswerProbability, getContractBetMetrics } from 'common/calculate'
import { HistoryPoint, MultiPoints } from 'common/chart'
import { ChartPosition } from 'common/chart-position'
import {
  Contract,
  CPMMMultiContract,
  getMainBinaryMCAnswer,
  isBinaryMulti,
  MultiContract,
} from 'common/contract'
import { getFittedProbDomain } from 'common/multi-chart'
import { ChartAnnotation } from 'common/supabase/chart-annotations'
import { buildArray } from 'common/util/array'
import { formatWithToken, maybePluralize } from 'common/util/format'
import { floatingEqual } from 'common/util/math'
import { scaleLinear, scaleTime } from 'd3-scale'
import { first, last, pick, sortBy, uniq } from 'lodash'
import { useMemo } from 'react'
import { Row } from 'web/components/layout/row'
import { MultiValueHistoryChart } from '../generic-charts'
import {
  formatDateInRange,
  formatPct,
  getEndDate,
  getRightmostVisibleDate,
  PointerMode,
  TooltipProps,
  ZoomParams,
} from '../helpers'
import { GRAPH_Y_DIVISOR } from './binary'

const CHOICE_ANSWER_COLORS = [
  '#99DDFF', // sky
  '#FFDD99', // sand
  '#FFAABB', // pink
  '#77F299', // light green
  '#CD46EA', // 🍆
  '#F23542', // blood red
  '#FF8C00', // orange
  '#44BB99', // forest
  '#FFD700', // gold
  '#77AADD', // navy
  '#F76B40', // orange-red
  '#C195F0', // Grimace shake purple
  '#0C7AE1', // octarine??
  '#E3E369', // yellow
  '#3F9FFF',
  '#2ECC71',
  '#F1C40F', // dehydrated yellow
  '#E04AC0',
  '#CCB374', // drab tan
  '#96E047',
  '#FFA500',
  '#F0C0DE',
  '#FF69B4',
  '#F9C74F',
  '#F93028',
  '#F49F1C',
  '#DEADFE',
  '#EFD1CC',
  '#5EE7B7',
  '#F96969',
  '#A3DE83',
  '#FFD166',
  '#BAEBE4',
  '#FF85A1',
  '#45EDEA',
  '#FFBF69',
  '#AED0D6',
  '#FFA69E',
  '#DBD56E',
]

export const CHOICE_OTHER_COLOR = '#C2C3DB'

export const nthColor = (index: number) =>
  CHOICE_ANSWER_COLORS[index % CHOICE_ANSWER_COLORS.length]

export function getAnswerColor(answer: Answer | undefined) {
  if (!answer) return CHOICE_OTHER_COLOR

  const index = answer.index

  if (answer.text === 'Democratic Party') return '#adc4e3'
  if (answer.text === 'Republican Party') return '#ecbab5'

  return answer.isOther ? CHOICE_OTHER_COLOR : answer.color ?? nthColor(index)
}

export const getPseudonym = (contract: Contract) => {
  if (!isBinaryMulti(contract) || !('answers' in contract)) return undefined
  const mainBinaryMCAnswer = getMainBinaryMCAnswer(contract)
  const otherBinaryMCAnswer = contract.answers.find(
    (a) => a.id !== mainBinaryMCAnswer?.id
  )

  return {
    YES: {
      pseudonymName: mainBinaryMCAnswer?.text ?? '',
      pseudonymColor: getAnswerColor(mainBinaryMCAnswer),
    },
    NO: {
      pseudonymName: otherBinaryMCAnswer?.text ?? '',
      pseudonymColor: getAnswerColor(otherBinaryMCAnswer),
    },
  }
}

const getAnswers = (contract: MultiContract) => {
  const { answers, outcomeType } = contract
  const validAnswers = (answers ?? []).filter(
    (answer) => answer.id !== '0' || outcomeType === 'MULTIPLE_CHOICE'
  )
  return sortBy(validAnswers, (answer) => answer.index)
}

export function useChartAnswers(contract: MultiContract) {
  return useMemo(() => getAnswers(contract), [contract])
}

export const ChoiceContractChart = (props: {
  contract: CPMMMultiContract
  multiPoints: MultiPoints
  width: number
  height: number
  chartAnnotations?: ChartAnnotation[]
  zoomParams?: ZoomParams
  showZoomer?: boolean
  highlightAnswerId?: string
  selectedAnswerIds?: string[]
  hoveredAnnotation?: number | null
  setHoveredAnnotation?: (id: number | null) => void
  pointerMode?: PointerMode
  chartPositions?: ChartPosition[]
  hoveredChartPosition?: ChartPosition | null
  setHoveredChartPosition?: (position: ChartPosition | null) => void
  zoomY?: boolean
}) => {
  const {
    contract,
    multiPoints = {},
    width,
    height,
    zoomParams,
    showZoomer,
    highlightAnswerId,
    selectedAnswerIds,
    pointerMode,
    setHoveredAnnotation,
    hoveredAnnotation,
    chartAnnotations,
    chartPositions,
    hoveredChartPosition,
    setHoveredChartPosition,
    zoomY,
  } = props

  const start = contract.createdTime
  const end = getEndDate(contract)
  const answers = useChartAnswers(contract)
  const rightestPointX = useMemo(
    () =>
      Math.max(
        ...Object.values(multiPoints).map((p) => last(p)?.x ?? 0),
        contract.lastBetTime ?? 0
      ),
    [multiPoints, contract.lastBetTime]
  )
  // The time of the latest change to the data, not of the latest render.
  const now = useMemo(() => Date.now(), [multiPoints, rightestPointX])

  const data = useMemo(() => {
    const ret = {} as Record<
      string,
      { points: HistoryPoint<never>[]; color: string }
    >

    answers.forEach(
      (a) => {
        const startingPoints = multiPoints[a.id] ?? []
        const additionalPoints = []

        if (a.resolution) {
          if (a.resolutionTime) {
            additionalPoints.push({
              x: a.resolutionTime,
              y: getAnswerProbability(contract, a.id),
            })
          }
        } else {
          additionalPoints.push({
            // Never to the left of the last bet, whose time is the server's
            // and can be ahead of this clock.
            x: end ?? Math.max(now, rightestPointX),
            y: getAnswerProbability(contract, a.id),
          })
        }

        const color = getAnswerColor(a)
        ret[a.id] = { points: [...startingPoints, ...additionalPoints], color }
      },
      [multiPoints]
    )

    return ret
    // `answers` changes with every update to the market, which keeps each
    // line's last point at the answer's current probability.
  }, [answers, multiPoints, start, end, now, rightestPointX])

  const overlay = useConditionOverlay()
  const chartStart = Math.min(start, first(overlay)?.x ?? Infinity)
  const rightmostDate = Math.max(
    getRightmostVisibleDate(end, rightestPointX, now),
    last(overlay)?.x ?? 0
  )
  const chosenAnswerIds = buildArray(selectedAnswerIds, highlightAnswerId)
  const chosenKey = chosenAnswerIds.join(',')

  const graphedData = useMemo(
    () => pick(data, chosenAnswerIds),
    [data, chosenKey]
  )

  // What is on screen, in milliseconds, when the chart can be zoomed.
  const viewDomain = zoomParams?.viewXScale.domain()
  const viewMin = viewDomain?.[0]?.getTime()
  const viewMax = viewDomain?.[1]?.getTime()

  const [lowestPoint, highestPoint] = useMemo(() => {
    if (!zoomY || overlay) return [0, 1]

    let minX = start
    let maxX = end

    if (viewMin !== undefined && viewMax !== undefined) {
      minX = viewMin - 1
      maxX = viewMax + 1
    }

    let min = Infinity
    let max = -Infinity

    // Single pass through the data
    Object.values(graphedData).forEach(({ points }) => {
      let foundInRange = false
      let lastTimestamp = null
      let lastTimestampMin = Infinity
      let lastTimestampMax = -Infinity

      for (const point of points) {
        if (point.x >= minX && point.x <= (maxX ?? Infinity)) {
          foundInRange = true
          min = Math.min(min, point.y)
          max = Math.max(max, point.y)
        } else if (point.x < minX) {
          // Only the last timestamp before the window counts: it is the level
          // the line enters the window at. Earlier ones are off screen.
          if (point.x !== lastTimestamp) {
            lastTimestamp = point.x
            lastTimestampMin = point.y
            lastTimestampMax = point.y
          } else {
            // Same timestamp, update min/max
            lastTimestampMin = Math.min(lastTimestampMin, point.y)
            lastTimestampMax = Math.max(lastTimestampMax, point.y)
          }
        } else if (foundInRange) {
          break
        }
      }

      // Don't forget to include the last timestamp's min/max if we found any
      if (lastTimestamp !== null) {
        min = Math.min(min, lastTimestampMin)
        max = Math.max(max, lastTimestampMax)
      }
    })

    return getFittedProbDomain(min, max, GRAPH_Y_DIVISOR)
  }, [graphedData, zoomY, start, end, viewMin, viewMax, overlay])

  // The same scale objects from render to render unless something they
  // depend on changes, so the lines are not rebuilt when only the highlighted
  // answer does.
  const xScale = useMemo(
    () => scaleTime([chartStart, rightmostDate], [0, width]),
    [chartStart, rightmostDate, width]
  )
  const yScale = useMemo(
    () => scaleLinear([lowestPoint, highestPoint], [height, 0]),
    [lowestPoint, highestPoint, height]
  )

  return (
    <MultiValueHistoryChart
      w={width}
      h={height}
      xScale={xScale}
      yScale={yScale}
      zoomParams={zoomParams}
      rightmostDate={rightmostDate}
      showZoomer={showZoomer}
      data={graphedData}
      hoveringId={highlightAnswerId}
      Tooltip={
        !zoomParams
          ? undefined
          : (props) => (
              <ChoiceTooltip
                answers={answers}
                xScale={zoomParams.viewXScale}
                ttProps={props}
              />
            )
      }
      contractId={contract.id}
      hoveredAnnotation={hoveredAnnotation}
      setHoveredAnnotation={setHoveredAnnotation}
      pointerMode={pointerMode}
      chartAnnotations={chartAnnotations}
      chartPositions={chartPositions}
      hoveredChartPosition={hoveredChartPosition}
      setHoveredChartPosition={setHoveredChartPosition}
    />
  )
}

export const ChoiceTooltip = (props: {
  ttProps: TooltipProps<HistoryPoint> & { ans: string }
  xScale: any
  answers: Answer[]
}) => {
  const { ttProps, xScale, answers } = props
  const { prev, next, x, ans } = ttProps

  if (!prev) return null

  const [start, end] = xScale.domain()

  const d = xScale.invert(x)

  const answer = answers.find((a) => a.id === ans)?.text ?? 'Other'
  const value = formatPct(prev.y)

  const dateLabel = !next ? 'Now' : formatDateInRange(d, start, end)

  return (
    <>
      <span className="font-semibold">{dateLabel}</span>
      <div className="flex max-w-xs flex-row justify-between gap-4">
        <Row className="items-center gap-2 overflow-hidden">
          <span className="overflow-hidden text-ellipsis">{answer}</span>
        </Row>
        <span className="text-ink-600">{value}</span>
      </div>
    </>
  )
}

export const PositionsTooltip = (props: {
  chartPositions: ChartPosition[]
  hoveredPosition: ChartPosition | null | undefined
}) => {
  const { chartPositions, hoveredPosition } = props
  const firstPosition = first(chartPositions)
  if (!firstPosition) return null
  const { contract, answerId } = firstPosition
  const bets = chartPositions.flatMap((p) => p.bets)
  const contractMetric = getContractBetMetrics(contract, bets, answerId)
  const answerIds = uniq(bets.map((b) => b.answerId))
  const { profit } = contractMetric

  const isCashContract = contract.token === 'CASH'

  return (
    <Row className="text-ink-600 border-ink-200 dark:border-ink-300 bg-canvas-0/70 absolute -top-3 left-0 z-10 max-w-xs justify-between gap-1 rounded border px-3 py-1.5 text-sm ">
      {hoveredPosition ? (
        <>
          <span className="">
            {hoveredPosition.amount > 0 ? 'Bought' : 'Sold'}:
          </span>
          <span>
            {formatWithToken({
              amount: hoveredPosition.amount,
              token: isCashContract ? 'CASH' : 'M$',
            }).replace('-', '')}
          </span>

          <span
            className={
              hoveredPosition.outcome === 'YES'
                ? 'text-green-500'
                : 'text-red-500'
            }
          >
            {hoveredPosition.outcome === 'YES' ? 'Yes' : 'No'}
          </span>
        </>
      ) : (
        <>
          <span className="">
            {floatingEqual(profit, 0) ? 'Profit' : profit > 0 ? 'Made' : 'Lost'}
            :
          </span>
          <span
            className={
              profit > 0 ? 'text-green-500' : profit < 0 ? 'text-red-500' : ''
            }
          >
            {formatWithToken({
              amount: profit,
              token: isCashContract ? 'CASH' : 'M$',
            }).replace('-', '')}
          </span>
          <span>
            {answerIds.length === 1 && contractMetric.maxSharesOutcome
              ? ` on ${contractMetric.maxSharesOutcome}`
              : ` on ${answerIds.length} ${maybePluralize(
                  'answer',
                  answerIds.length
                )}`}
          </span>
        </>
      )}
    </Row>
  )
}
