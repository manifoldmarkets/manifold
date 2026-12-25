import {
  calculateMetricsFromProbabilityChanges,
  calculateUpdatedMetricsForContracts,
  getDefaultMetric,
} from './calculate-metrics'
import { Contract } from './contract'
import { ContractMetric } from './contract-metric'

// The nightly period job recomputes positions nobody traded lately from the
// last probability, up to eight days after their market resolved. A market or
// answer resolved N/A keeps its last probability, but its bets were refunded,
// so the job has to leave the worth and the profit as the resolution wrote
// them.

const probChanges = { day: 0.1, week: 0.2, month: 0.3 }

const binary = (resolution?: string) =>
  ({
    id: 'market',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    prob: 0.7,
    probChanges,
    resolution,
  } as unknown as Contract)

const multi = (answerResolution?: string, resolution?: string) =>
  ({
    id: 'market',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    resolution,
    answers: [
      { id: 'a', prob: 0.7, probChanges, resolution: answerResolution },
      { id: 'b', prob: 0.7, probChanges },
    ],
  } as unknown as Contract)

// 100 YES bought for 40, worth 70 at the last probability.
const position = (answerId: string | null): ContractMetric => ({
  ...getDefaultMetric('user', 'market', answerId),
  id: 1,
  totalShares: { YES: 100, NO: 0 },
  hasShares: true,
  invested: 40,
  totalAmountInvested: 40,
})

const worth = ({ payout, profit, profitPercent }: ContractMetric) => ({
  payout: Math.round(payout),
  profit: Math.round(profit),
  profitPercent: Math.round(profitPercent),
})

const nightly = (contract: Contract, answerId: string | null) => {
  const [resolved] = calculateUpdatedMetricsForContracts([
    { contract, metrics: [position(answerId)] },
  ]).metricsByContract.market as ContractMetric[]
  const [updated] = calculateMetricsFromProbabilityChanges([resolved], {
    market: contract,
  })
  return { resolved, updated }
}

const refunded = { payout: 40, profit: 0, profitPercent: 0 }
const atLastPrice = { payout: 70, profit: 30, profitPercent: 75 }

it.each([
  ['a cancelled yes/no market', binary('CANCEL'), null],
  ['a cancelled multiple choice market', multi(undefined, 'CANCEL'), 'a'],
  ['a cancelled answer of an open market', multi('CANCEL'), 'a'],
])('keeps the refund of %s', (_name, contract, answerId) => {
  const { resolved, updated } = nightly(contract, answerId)
  expect(worth(resolved)).toEqual(refunded)
  expect(worth(updated)).toEqual(refunded)
  // What the price did before the cancellation still counts for the periods.
  expect(updated.from?.week.profit).toBeCloseTo(20)
})

it.each([
  ['an open yes/no market', binary(), null],
  ['the open answer next to a cancelled one', multi('CANCEL'), 'b'],
])('still follows the price of %s', (_name, contract, answerId) => {
  expect(worth(nightly(contract, answerId).updated)).toEqual(atLastPrice)
})
