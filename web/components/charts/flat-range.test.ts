import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getOptimalTickValues } from './generic-charts'
import { getVisibleNumericYRange, ZoomParams } from './helpers'

const DAY = 24 * 60 * 60 * 1000
const contractMin = Date.UTC(2027, 0, 1)
const contractMax = Date.UTC(2028, 0, 1)

const zoomedTo = (from: number, to: number) => {
  const scale = (min: number, max: number) => ({
    domain: () => [new Date(min), new Date(max)],
  })
  return {
    xScale: scale(0, 100),
    viewXScale: scale(from, to),
  } as unknown as ZoomParams
}

const rangeOf = (values: number[], [min, max] = [contractMin, contractMax]) =>
  getVisibleNumericYRange({
    data: values.map((y, i) => ({ x: 50 + i, y })),
    contractMin: min,
    contractMax: max,
    zoomY: true,
    zoomParams: zoomedTo(40, 100),
  })

describe('the axis of a chart whose value has not moved', () => {
  const expected = Date.UTC(2027, 7, 15)

  it('treats a difference in the last digits as no change', () => {
    const noise = 2 ** -12 // the smallest difference between two dates in ms
    assert.notEqual(expected, expected + noise)
    const [min, max] = rangeOf([expected, expected + noise])
    assert.ok(max - min > 30 * DAY)
    const [flatMin, flatMax] = rangeOf([expected, expected])
    assert.ok(Math.abs(min - flatMin) < 1 && Math.abs(max - flatMax) < 1)
  })

  it('still fits the axis to a small real move', () => {
    const [min, max] = rangeOf([expected, expected + DAY / 24])
    assert.ok(max - min < DAY)
  })

  it('fits the axis to a move that is small beside a huge range', () => {
    const [min, max] = rangeOf([5, 14], [0, 10_000_000])
    assert.ok(min > 4 && max < 15)
  })
})

describe('getOptimalTickValues', () => {
  it('finishes when the range is too small to step through', () => {
    for (const min of [Date.UTC(2027, 7, 15), 50, -50]) {
      // the next number up
      const gap = 2 ** (Math.floor(Math.log2(Math.abs(min))) - 52)
      for (const steps of [1, 2, 3, 7]) {
        const max = min + gap * steps
        const ticks = getOptimalTickValues(min, max)
        assert.ok(ticks.length < 20)
        assert.ok(ticks.every((tick) => tick >= min && tick <= max))
      }
    }
  })

  it('gives round steps for an ordinary range', () => {
    assert.deepEqual(getOptimalTickValues(0, 1), [0, 0.5, 1])
    assert.deepEqual(getOptimalTickValues(12, 47), [20, 30, 40])
  })
})
