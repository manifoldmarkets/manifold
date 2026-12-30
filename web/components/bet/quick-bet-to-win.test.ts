// What a bet is said to win before it is placed. From web/:
//   node -r ./test-register.cjs --test components/bet/quick-bet-to-win.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getLimitBetReturns, MultiBetProps } from 'client-common/lib/bet'
import type { MarketContract } from 'common/contract'
import { getBinaryCpmmBetInfo, getNewMultiCpmmBetInfo } from 'common/new-bet'

const near = (a: number, b: number) =>
  assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${a} vs ${b}`)

const market = (liquidity: number, prob = 0.37) =>
  ({
    id: 'c1',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    pool: { YES: liquidity, NO: liquidity },
    p: prob,
    prob,
    collectedFees: { creatorFee: 0, platformFee: 0, liquidityFee: 0 },
  } as any)

const returns = (
  contract: MarketContract,
  outcome: 'YES' | 'NO',
  amount: number,
  {
    limitProb,
    slippageProtection = false,
    multi,
  }: {
    limitProb?: number
    slippageProtection?: boolean
    multi?: MultiBetProps
  } = {}
) =>
  getLimitBetReturns(
    outcome,
    amount,
    [],
    {},
    contract,
    multi,
    limitProb,
    slippageProtection
  )

test('more than a small market can sell: what you get, for what is spent', () => {
  const contract = market(100)
  for (const outcome of ['YES', 'NO'] as const) {
    // What the server does with the same bet.
    const { newBet } = getBinaryCpmmBetInfo(
      contract,
      outcome,
      5000,
      undefined,
      [],
      {}
    )
    assert.ok(newBet.amount < 4000)
    const quote = returns(contract, outcome, 5000)
    near(quote.amount, newBet.amount)
    near(quote.currentPayout, newBet.shares)
    near(quote.currentReturn, newBet.shares / newBet.amount - 1)
  }
})

test('the same with slippage protection, which stops 10 points away', () => {
  const quote = returns(market(100), 'YES', 500, { slippageProtection: true })
  near(quote.probAfter, 0.47)
  assert.ok(quote.amount < 50)
  near(quote.currentPayout, quote.shares)
})

test('a stock stops earlier, as on the server', () => {
  const contract = { ...market(100, 0.34), outcomeType: 'STONK' }
  for (const outcome of ['YES', 'NO'] as const) {
    const { newBet } = getBinaryCpmmBetInfo(
      contract,
      outcome,
      500,
      undefined,
      [],
      {}
    )
    assert.ok(newBet.amount < 499)
    const quote = returns(contract, outcome, 500)
    near(quote.amount, newBet.amount)
    near(quote.currentPayout, newBet.shares)
  }
  // With slippage protection the limit is sent along, and that one counts.
  const quote = returns(contract, 'NO', 500, { slippageProtection: true })
  near(quote.probAfter, 0.24)
})

test('on one answer of several, linked or not', () => {
  const answers = [0.5, 0.3, 0.2].map((prob, i) => ({
    id: `a${i}`,
    // A pool of 100 at this probability.
    poolYes: 100 * Math.sqrt((1 - prob) / prob),
    poolNo: 100 * Math.sqrt(prob / (1 - prob)),
    prob,
  })) as any[]
  for (const shouldAnswersSumToOne of [true, false]) {
    const contract = {
      ...market(100),
      mechanism: 'cpmm-multi-1',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne,
      answers,
    } as any
    const multi = { answers, answerToBuy: answers[0] }
    for (const amount of [20, 5000]) {
      const { newBet } = getNewMultiCpmmBetInfo(
        contract,
        answers,
        answers[0],
        'YES',
        amount,
        undefined,
        [],
        {}
      )
      const quote = returns(contract, 'YES', amount, { multi })
      near(quote.currentPayout, newBet.shares)
      near(quote.amount, newBet.amount)
    }
  }
})

test('a limit order still counts what waits, at its own price', () => {
  const quote = returns(market(100), 'YES', 2000, { limitProb: 0.5 })
  assert.ok(quote.amount > 0 && quote.amount < 100)
  near(quote.currentPayout, quote.shares + (2000 - quote.amount) / 0.5)
  near(quote.currentReturn, quote.currentPayout / 2000 - 1)

  const waiting = returns(market(100), 'NO', 100, { limitProb: 0.6 })
  assert.equal(waiting.amount, 0)
  near(waiting.currentPayout, 100 / 0.4)

  // The ends of the range of a number market.
  for (const [outcome, limitProb] of [
    ['YES', 0.004],
    ['NO', 0.996],
  ] as const) {
    const { currentPayout } = returns(market(100), outcome, 100, { limitProb })
    assert.ok(Number.isFinite(currentPayout))
  }
})

test('nothing to say yet, and nothing left to buy', () => {
  assert.equal(returns(market(100), 'YES', 0).currentReturn, 0)
  const full = returns(market(100, 0.99), 'YES', 100)
  near(full.currentPayout, 0)
  assert.ok(Number.isFinite(full.currentReturn))
})
