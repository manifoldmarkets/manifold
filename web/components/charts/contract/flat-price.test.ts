import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { StonkContract } from 'common/contract'
import { getStonkPriceAtProb } from 'common/stonk'
import { ZoomParams } from '../helpers'
import { getVisibleYRange } from './binary'
import { getPriceRange } from './stonk'

// Run (from web/):
//   node -r ./test-register.cjs --test components/charts/contract/flat-price.test.ts

const scale = (min: number, max: number) => ({
  domain: () => [new Date(min), new Date(max)],
})
const lastDay = {
  xScale: scale(0, 100),
  viewXScale: scale(90, 100),
} as unknown as ZoomParams

const rangeOf = (probs: number[], zoomParams = lastDay) =>
  getVisibleYRange({
    data: probs.map((y, i) => ({ x: 90 + i, y })),
    zoomY: true,
    zoomParams,
  })

describe('the axis of a yes/no chart in a chosen time range', () => {
  it('has height when the price stands still on a gridline', () => {
    assert.deepEqual(rangeOf([0.5, 0.5]), [0.45, 0.55])
  })

  it('stays between 0 and 100%', () => {
    assert.deepEqual(rangeOf([0, 0]), [0, 0.05])
    assert.deepEqual(rangeOf([1, 1]), [0.95, 1])
  })

  it('still fits a price that moves', () => {
    assert.deepEqual(rangeOf([0.5, 0.52]), [0.5, 0.55])
    assert.deepEqual(rangeOf([0.31, 0.74]), [0.3, 0.75])
  })
})

describe('the axis of a stock chart', () => {
  const stock = {} as StonkContract
  const price = (prob: number) => getStonkPriceAtProb(stock, prob)

  it('has height when the price stands still', () => {
    assert.deepEqual(getPriceRange(stock, 0.5, 0.5), [225, 275])
  })

  it('stays between the lowest and the highest price', () => {
    for (const prob of [0.0001, 0.9999]) {
      const [min, max] = getPriceRange(stock, prob, prob)
      assert.ok(min < max && min >= price(0) && max <= price(1))
      assert.ok(price(prob) >= min && price(prob) <= max)
    }
  })

  it('still fits a price that moves', () => {
    assert.deepEqual(getPriceRange(stock, 0.5, 0.501), [
      price(0.5),
      price(0.501),
    ])
  })
})
