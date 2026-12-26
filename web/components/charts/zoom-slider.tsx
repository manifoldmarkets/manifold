import { RangeSlider } from '../widgets/slider'
import { ZoomParams, formatDateInRange } from './helpers'
import clsx from 'clsx'
import { useMemo } from 'react'
import { Col } from '../layout/col'
import { clamp } from 'lodash'

// How far an arrow key moves a handle: a 500th of the range (ten times that with
// Shift). Dragging moves in the same steps, which are too small to notice.
// Rounded up, so that on all but the shortest ranges the last step still
// reaches the end.
const getSliderStep = (min: Date, max: Date) =>
  Math.max(1, Math.ceil((max.valueOf() - min.valueOf()) / 500))

// assumes x is time and we're zooming over a time period
export const ZoomSlider = (props: {
  zoomParams: ZoomParams
  className?: string
  color?: 'light-green' | 'indigo'
}) => {
  const { zoomParams, className, color } = props
  const { xScale, viewXScale, rescaleBetween } = zoomParams
  const [min, max] = xScale.domain()
  const [low, hi] = viewXScale.domain()
  const maxPx = xScale(max)
  const lowPx = clamp(xScale(low), 50, maxPx - 48)
  const hiPx = clamp(xScale(hi), 50, maxPx - 48)

  const now = useMemo(() => new Date(), [])

  const ttColor =
    color === 'light-green'
      ? 'bg-emerald-200 dark:bg-teal-200'
      : 'bg-primary-200'

  return (
    <Col className={clsx('w-full items-stretch', className)}>
      <RangeSlider
        lowValue={low.valueOf()}
        highValue={hi.valueOf()}
        min={min.valueOf()}
        max={max.valueOf()}
        step={getSliderStep(min, max)}
        setValues={rescaleBetween}
        color={color}
        ariaLabel="Chart date range"
        ariaValueText={(time) => formatDateInRange(time, min, max)}
      />
      <div className="relative -top-1 text-xs">
        <span
          className={clsx(
            'absolute left-0 py-1 transition-opacity',
            lowPx < 100 && 'opacity-0'
          )}
        >
          {formatDateInRange(min, min, max)}
        </span>
        <div
          className={clsx(
            'absolute right-0 py-1 transition-opacity',
            hiPx > maxPx - 100 && 'opacity-0'
          )}
        >
          {formatDateInRange(max, min, now)}
        </div>
        <div
          className={clsx(
            ttColor,
            'absolute -translate-x-full transform whitespace-nowrap rounded px-2 py-1'
          )}
          style={{ left: lowPx }}
        >
          {formatDateInRange(low, min, max)}
        </div>
        <div
          className={clsx(
            ttColor,
            'absolute whitespace-nowrap rounded px-2 py-1'
          )}
          style={{ left: hiPx }}
        >
          {formatDateInRange(hi, min, max)}
        </div>
      </div>
    </Col>
  )
}
