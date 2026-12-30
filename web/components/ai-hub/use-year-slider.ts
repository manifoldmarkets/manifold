import { minBy, range } from 'lodash'
import { KeyboardEvent, PointerEvent, useRef, useState } from 'react'

// Where a hover box `boxWidth` wide goes for a mark at `x` on a chart `width`
// wide: beside the mark, on the side with more room, and never off the chart.
// On a chart too narrow to fit it beside the mark, it covers the mark.
export function hoverBoxLeft(x: number, width: number, boxWidth: number) {
  const gap = 10
  const left = x > width / 2 ? x - gap - boxWidth : x + gap
  return Math.max(0, Math.min(width - boxWidth, left))
}

// A chart of odds by year that works as a slider. A year is picked with the
// pointer, a tap or the arrow keys, so every year's numbers can be reached
// without a pointer and are read out as they change. A year picked by a
// click, a tap or a key stays until the chart loses focus.
//
// `xs` is where each year sits across the chart and `width` is how wide the
// chart is drawn, both in the units it is drawn in. The years need not be
// evenly spaced: the pointer picks the nearest.
export function useYearSlider(opts: { xs: number[]; width: number }) {
  const { xs, width } = opts
  const [picked, setPicked] = useState<number>()
  const chart = useRef<HTMLDivElement>(null)
  const last = Math.max(0, xs.length - 1)
  const clamp = (i: number) => Math.max(0, Math.min(last, i))

  const onPointer = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.ownerSVGElement?.getBoundingClientRect()
    if (!box || box.width === 0) return
    const x = ((e.clientX - box.left) / box.width) * width
    setPicked(minBy(range(xs.length), (i) => Math.abs(xs[i] - x)))
  }

  const onPointerLeave = () => {
    if (document.activeElement !== chart.current) setPicked(undefined)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      setPicked(undefined)
      return
    }
    const step: ((at: number) => number) | undefined =
      e.key === 'ArrowRight' || e.key === 'ArrowUp'
        ? (at) => at + 1
        : e.key === 'ArrowLeft' || e.key === 'ArrowDown'
        ? (at) => at - 1
        : e.key === 'PageUp'
        ? (at) => at + 3
        : e.key === 'PageDown'
        ? (at) => at - 3
        : e.key === 'Home'
        ? () => 0
        : e.key === 'End'
        ? () => last
        : undefined
    if (!step) return
    e.preventDefault()
    // From the year held now, not the one this handler was made with: a held
    // key can repeat faster than the chart redraws.
    setPicked((at) => clamp(step(at ?? 0)))
  }

  return {
    // Never past the end, should the chart lose a year while one is held.
    picked: picked === undefined ? undefined : clamp(picked),
    chart,
    onPointer,
    onPointerLeave,
    onKeyDown,
    onFocus: () => setPicked((at) => at ?? 0),
    onBlur: () => setPicked(undefined),
  }
}
