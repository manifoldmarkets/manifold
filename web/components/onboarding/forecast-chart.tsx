import clsx from 'clsx'
import { useId } from 'react'

import { STARTING_FORECAST } from 'common/practice-market'

// Illustrative history for the practice market. The last segment is the
// user's own quote. Keep its beginning fixed while the end moves.
const history = [
  0.37,
  0.4,
  0.36,
  0.44,
  0.46,
  0.43,
  0.49,
  0.5,
  0.47,
  0.55,
  0.51,
  0.54,
  0.62,
  0.57,
  0.64,
  0.62,
  STARTING_FORECAST,
]
export function ForecastChart({
  forecast,
  highlightTrade = false,
}: {
  forecast: number
  highlightTrade?: boolean
}) {
  const id = useId().replace(/:/g, '')
  // Zoom the fixed practice market to make the price impact legible on phones.
  const heightAt = (p: number) =>
    highlightTrade ? ((0.8 - p) * 76) / 0.55 : (1 - p) * 76
  const line = history
    .map((p, i) => (i === 0 ? 'M' : 'L') + i * 16 + ' ' + heightAt(p))
    .join(' ')
  const startY = heightAt(STARTING_FORECAST)
  const impact = highlightTrade && forecast !== STARTING_FORECAST
  const color = !impact
    ? undefined
    : forecast > STARTING_FORECAST
    ? 'text-teal-700'
    : 'text-scarlet-700'
  const endY = heightAt(forecast)
  return (
    <svg
      viewBox="0 0 300 76"
      aria-hidden
      className="text-primary-500 w-full overflow-visible"
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".24" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".015" />
        </linearGradient>
      </defs>
      {(highlightTrade ? [0.3, 0.5, 0.7] : [0.25, 0.5, 0.75]).map((p) => (
        <path
          key={p}
          d={`M0 ${heightAt(p)}H300`}
          className="stroke-ink-200"
          strokeDasharray="3 4"
          strokeWidth=".8"
        />
      ))}
      <path
        d={`${line} L294 ${endY} V76 H0 Z`}
        fill={`url(#${id})`}
        className="motion-safe:transition-[d] motion-safe:duration-500"
      />
      <path
        d={`${line} L294 ${endY}`}
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinejoin="round"
        strokeLinecap="round"
        fill="none"
        className="motion-safe:transition-[d] motion-safe:duration-500"
      />
      {highlightTrade && (
        <path
          d={`M256 ${startY} L294 ${endY}`}
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          className={clsx(
            'motion-safe:transition-[d,color] motion-safe:duration-500',
            color
          )}
        />
      )}
      {forecast !== STARTING_FORECAST && (
        <circle cx="256" cy={startY} r="3" fill="currentColor" />
      )}
      <g
        style={{ transform: `translate(294px, ${endY}px)` }}
        className={clsx(
          'motion-safe:transition-[transform,color] motion-safe:duration-500',
          color
        )}
        fill="currentColor"
      >
        <circle r="9" opacity=".18" />
        <circle r="4.5" strokeWidth="1.5" className="stroke-canvas-0" />
      </g>
    </svg>
  )
}
