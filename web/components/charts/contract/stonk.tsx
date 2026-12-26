import { useMemo } from 'react'
import { last, maxBy, minBy } from 'lodash'
import { scaleTime, scaleLinear } from 'd3-scale'
import { getInitialProbability, getProbability } from 'common/calculate'
import { formatLargeNumber } from 'common/util/format'
import { floatingEqual } from 'common/util/math'
import { StonkContract } from 'common/contract'
import { getEndDate, getRightmostVisibleDate, ZoomParams } from '../helpers'
import { SingleValueHistoryChart } from '../generic-charts'
import { getStonkPriceAtProb } from 'common/stonk'
import { YES_GRAPH_COLOR } from 'common/envs/constants'
import { SingleContractChartTooltip, SingleContractPoint } from './single-value'

const getScaleP = () => {
  return (p: number) => getStonkPriceAtProb({} as StonkContract, p)
}

const getBetPoints = (
  bets: SingleContractPoint[],
  scaleP: (p: number) => number
) => {
  return bets.map((pt) => ({ x: pt.x, y: scaleP(pt.y), obj: pt.obj }))
}

// A price that hasn't moved would give the axis no height. It then opens by 5
// percentage points of the chance behind the price, each way.
export const getPriceRange = (
  contract: StonkContract,
  minProb: number,
  maxProb: number
) => {
  const pad = floatingEqual(minProb, maxProb) ? 0.05 : 0
  return [minProb - pad, maxProb + pad].map((p) =>
    getStonkPriceAtProb(contract, p)
  )
}

export const StonkContractChart = (props: {
  contract: StonkContract
  betPoints: SingleContractPoint[]
  width: number
  height: number
  zoomParams?: ZoomParams
  showZoomer?: boolean
}) => {
  const { contract, width, height, zoomParams, showZoomer } = props

  const start = contract.createdTime
  const end = getEndDate(contract)
  const betPointsInRange = useMemo(
    () => props.betPoints.filter((pt) => pt.x >= start),
    [props.betPoints, start]
  )
  const minProb = useMemo(
    () => minBy(betPointsInRange, (pt) => pt.y)?.y ?? 0.0001,
    [betPointsInRange]
  )
  const maxProb = useMemo(
    () => maxBy(betPointsInRange, (pt) => pt.y)?.y ?? 0.9999,
    [betPointsInRange]
  )
  const [min, max] = getPriceRange(contract, minProb, maxProb)
  const scaleP = useMemo(getScaleP, [])
  const startP = scaleP(getInitialProbability(contract))
  const endP = scaleP(getProbability(contract))
  const betPoints = useMemo(
    () => getBetPoints(props.betPoints, scaleP),
    [props.betPoints, scaleP]
  )

  const now = useMemo(Date.now, [])

  const data = useMemo(
    () => [{ x: start, y: startP }, ...betPoints, { x: end ?? now, y: endP }],
    [betPoints, start, startP, end, endP]
  )
  const rightmostDate = getRightmostVisibleDate(end, last(betPoints)?.x, now)
  const xScale = scaleTime([start, rightmostDate], [0, width])
  // clamp log scale to make sure zeroes go to the bottom
  const yScale = scaleLinear([min, max], [height, 0])
  return (
    <SingleValueHistoryChart
      w={width}
      h={height}
      xScale={xScale}
      yScale={yScale}
      zoomParams={zoomParams}
      showZoomer={showZoomer}
      data={data}
      Tooltip={(props) => (
        <SingleContractChartTooltip
          ttProps={props}
          formatY={formatLargeNumber}
          xScale={zoomParams?.viewXScale ?? xScale}
        />
      )}
      color={YES_GRAPH_COLOR}
    />
  )
}
