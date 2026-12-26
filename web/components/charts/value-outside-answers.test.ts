import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getVisibleNumericYRange, widenToValues, ZoomParams } from './helpers'

const dates = [2027, 2028, 2029, 2030].map((year) => Date.UTC(year, 6, 2))
const [contractMin, contractMax] = [dates[0], dates[3]]
const afterLast = Date.UTC(2031, 1, 1)

const scale = (min: number, max: number) => ({
  domain: () => [new Date(min), new Date(max)],
})
const view = (from: number, to: number) =>
  ({
    xScale: scale(0, 100),
    viewXScale: scale(from, to),
  } as unknown as ZoomParams)

const rangeOf = (values: number[], from: number) => {
  const data = values.map((y, i) => ({ x: 50 + i, y }))
  const range = widenToValues({ min: contractMin, max: contractMax }, data)
  return getVisibleNumericYRange({
    data,
    contractMin: range.min,
    contractMax: range.max,
    zoomY: true,
    zoomParams: view(from, 100),
  })
}

describe('the axis when the expected value lies outside the answers', () => {
  it('reaches the value in the whole view', () => {
    assert.deepEqual(rangeOf([dates[3], afterLast], 0), [
      contractMin,
      afterLast,
    ])
  })

  it('covers the whole line then', () => {
    const evenLater = Date.UTC(2031, 5, 1)
    assert.deepEqual(rangeOf([evenLater, NaN, afterLast], 0), [
      contractMin,
      evenLater,
    ])
  })

  it('holds the value in a short range where it has not moved', () => {
    const [min, max] = rangeOf([afterLast, afterLast], 40)
    assert.ok(min < afterLast && max >= afterLast)
  })

  it('holds an earlier value in a short range', () => {
    const [min, max] = rangeOf([afterLast, dates[2]], 40)
    assert.ok(min < dates[2] && max >= afterLast)
  })

  it('is unchanged when the value lies between the answers', () => {
    // An "above ..." market starts far below its answers.
    const early = Date.UTC(2026, 0, 1)
    assert.deepEqual(rangeOf([early, dates[1], dates[2]], 0), [
      contractMin,
      contractMax,
    ])
  })
})

describe('the axis in a short range', () => {
  const [low, high] = [dates[1], dates[2]]

  it('holds the value at which the line enters the range', () => {
    // The market stood at `low` until its one trade in the range.
    const [min, max] = rangeOf([high, low, high, high], 52)
    assert.ok(min < low && max > high)
  })

  it('does not zoom in on a difference in the last digits', () => {
    // No trades in the range: the line enters at `low` and ends at `low`, give
    // or take a rounding error. The axis labels never ended on such a range.
    const day = 24 * 60 * 60 * 1000
    for (const noise of [0, 2 ** -12, 2 ** -10]) {
      const [min, max] = rangeOf([low, low, low + noise], 52)
      assert.ok(max - min > 30 * day)
      assert.ok(min < low && max > low)
    }
  })

  it('leaves out what came before that', () => {
    const [min] = rangeOf([low, high, high, high], 52)
    assert.ok(min > low)
  })

  it('takes the last of several values at the same time', () => {
    const at = (x: number, y: number) => ({ x, y })
    const [min] = getVisibleNumericYRange({
      data: [at(50, low), at(50, high), at(60, high)],
      contractMin,
      contractMax,
      zoomY: true,
      zoomParams: view(55, 100),
    })
    assert.ok(min > low)
  })
})
