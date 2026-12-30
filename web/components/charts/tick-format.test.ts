import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { scaleLinear } from 'd3-scale'
import { getTickFormat } from './generic-charts'

// Run (from web/):
//   node -r ./test-register.cjs --test components/charts/tick-format.test.ts

const labels = (ticks: number[]) => ticks.map(getTickFormat(ticks))

describe('getTickFormat', () => {
  it('shows the decimals of a narrow range', () => {
    assert.deepEqual(labels(scaleLinear([2.46, 2.7], [0, 1]).ticks(3)), [
      '2.5',
      '2.6',
      '2.7',
    ])
    assert.deepEqual(labels([2.5, 2.55, 2.6]), ['2.50', '2.55', '2.60'])
    assert.deepEqual(labels([-0.5, 0, 0.5]), ['-0.5', '0.0', '0.5'])
  })

  it('writes whole numbers without decimals', () => {
    assert.deepEqual(labels([0, 20, 40]), ['0', '20', '40'])
    assert.deepEqual(labels([500_000, 1_000_000]), ['500,000', '1,000,000'])
  })

  it('does not write out endless decimals', () => {
    assert.deepEqual(labels([1, 4 / 3, 5 / 3]), ['1.000', '1.333', '1.667'])
  })
})
