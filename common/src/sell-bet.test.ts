import {
  getCpmmMultiSellSharesInfo,
  getSaleResult,
  getSharesByAnswerId,
} from './sell-bet'
import { Answer } from './answer'
import { LimitBet } from './bet'
import { CPMMContract, CPMMMultiContract, MultiContract } from './contract'
import * as feesModule from './fees'
import { getFeeTotal, noFees } from './fees'

// The profile trades table gets its contracts from
// get-user-contract-metrics-with-contracts, which sends only the fields the
// table shows: the pool and p, but not collectedFees. Pricing a sale for the
// sell panel there threw "Cannot convert undefined or null to object".
describe('getSaleResult for a contract without collectedFees', () => {
  const collectedFees = { creatorFee: 2, platformFee: 3, liquidityFee: 4 }
  const binary = {
    id: 'binary',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    pool: { YES: 1200, NO: 800 },
    p: 0.45,
    collectedFees,
  } as unknown as CPMMContract
  const answer = {
    id: 'a',
    index: 0,
    prob: 0.25,
    poolYes: 300,
    poolNo: 100,
  } as Answer
  const independentMulti = {
    id: 'multi',
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: false,
    answers: [answer],
    collectedFees,
  } as unknown as CPMMMultiContract

  const withoutCollectedFees = <T extends CPMMContract | MultiContract>(
    contract: T
  ) => {
    const { collectedFees: _, ...rest } = contract
    return rest as T
  }

  // A resting YES order at 30%. The market is at 35%, so a large YES sale
  // partly fills it on the way down.
  const order = {
    id: 'order',
    userId: 'maker',
    contractId: 'binary',
    outcome: 'YES',
    limitProb: 0.3,
    orderAmount: 50,
    amount: 0,
    shares: 0,
    isFilled: false,
    isCancelled: false,
    fills: [],
    createdTime: 0,
  } as unknown as LimitBet

  const priced = (result: ReturnType<typeof getSaleResult>) => ({
    saleValue: result.saleValue,
    buyAmount: result.buyAmount,
    initialProb: result.initialProb,
    resultProb: result.resultProb,
    probChange: result.probChange,
    fees: result.fees,
    makers: result.makers,
    pool: result.cpmmState.pool,
    p: result.cpmmState.p,
  })

  describe.each(['YES', 'NO'] as const)('selling %s', (outcome) => {
    // 0 is what the sell panel prices while its input is empty.
    it.each([0, 1, 50, 400])(
      'prices %s shares of a binary market the same as with collectedFees',
      (shares) => {
        const sale = getSaleResult(
          withoutCollectedFees(binary),
          shares,
          outcome,
          [],
          {}
        )
        expect(priced(sale)).toEqual(
          priced(getSaleResult(binary, shares, outcome, [], {}))
        )
        expect(Number.isFinite(sale.saleValue)).toBe(true)
        expect(Number.isFinite(sale.resultProb)).toBe(true)
      }
    )

    it('prices an answer of an independent market the same as with collectedFees', () => {
      const sale = getSaleResult(
        withoutCollectedFees(independentMulti),
        50,
        outcome,
        [],
        {},
        answer
      )
      expect(priced(sale)).toEqual(
        priced(getSaleResult(independentMulti, 50, outcome, [], {}, answer))
      )
      expect(Number.isFinite(sale.saleValue)).toBe(true)
    })
  })

  it('prices a sale that fills a resting limit order the same as with collectedFees', () => {
    const balances = { maker: 1000 }
    const sale = getSaleResult(
      withoutCollectedFees(binary),
      400,
      'YES',
      [order],
      balances
    )
    expect(sale.makers).toEqual([order])
    expect(priced(sale)).toEqual(
      priced(getSaleResult(binary, 400, 'YES', [order], balances))
    )
    expect(Number.isFinite(sale.saleValue)).toBe(true)
  })

  it('keeps the collectedFees total of a contract that has one', () => {
    const { cpmmState } = getSaleResult(binary, 50, 'YES', [], {})
    expect(cpmmState.collectedFees).toEqual(collectedFees)
  })

  // Trading fees are zero today, so the tests above never add anything to the
  // total. These switch a 7% taker fee on to check the total still stays out
  // of the price when a sale does charge one.
  describe('with a taker fee', () => {
    beforeEach(() => {
      jest
        .spyOn(feesModule, 'getTakerFee')
        .mockImplementation((shares, prob) => 0.07 * prob * (1 - prob) * shares)
    })
    afterEach(() => {
      jest.restoreAllMocks()
    })

    it.each([
      ['the pool', [] as LimitBet[]],
      ['a resting limit order', [order]],
    ])('prices a sale into %s the same as with collectedFees', (_, orders) => {
      const balances = { maker: 1000 }
      const sale = getSaleResult(
        withoutCollectedFees(binary),
        400,
        'YES',
        orders,
        balances
      )
      expect(getFeeTotal(sale.fees)).toBeGreaterThan(0)
      expect(sale.makers).toEqual(orders)
      expect(priced(sale)).toEqual(
        priced(getSaleResult(binary, 400, 'YES', orders, balances))
      )
    })

    it("adds the sale's fees to the total, starting from zero without one", () => {
      const full = getSaleResult(binary, 50, 'YES', [], {})
      const trimmed = getSaleResult(
        withoutCollectedFees(binary),
        50,
        'YES',
        [],
        {}
      )
      const feeKeys = ['creatorFee', 'platformFee', 'liquidityFee'] as const
      expect(getFeeTotal(full.fees)).toBeGreaterThan(0)
      for (const key of feeKeys) {
        expect(full.cpmmState.collectedFees[key]).toBeCloseTo(
          collectedFees[key] + full.fees[key],
          10
        )
        expect(trimmed.cpmmState.collectedFees[key]).toBeCloseTo(
          full.fees[key],
          10
        )
      }
    })
  })
})

// getCpmmMultiSellSharesInfo redeems full YES sets at M$1 each, which is only
// correct when the market's answers are constrained to sum to one. On an
// independent market the probabilities can add up to less than one, so this
// would pay sellers more than their shares are worth.
describe('getCpmmMultiSellSharesInfo', () => {
  const baseContract = {
    mechanism: 'cpmm-multi-1',
    answers: [],
    collectedFees: noFees,
  }

  it('throws when the answers do not sum to one', () => {
    const contract = {
      ...baseContract,
      shouldAnswersSumToOne: false,
    } as unknown as MultiContract
    expect(() => getCpmmMultiSellSharesInfo(contract, {}, [], {}, {})).toThrow(
      /sum to one/i
    )
  })

  it('does not trip the guard on a sum-to-one market', () => {
    const contract = {
      ...baseContract,
      shouldAnswersSumToOne: true,
    } as unknown as MultiContract
    expect(() =>
      getCpmmMultiSellSharesInfo(contract, {}, [], {}, {})
    ).not.toThrow(/sum to one/i)
  })
})

// Multi-sell added up a trader's shares in an answer whatever their outcome,
// and sold the total as YES.
describe('getSharesByAnswerId', () => {
  const bet = (
    answerId: string | undefined,
    outcome: string,
    shares: number
  ) => ({
    answerId,
    outcome,
    shares,
  })

  it('keeps YES and NO shares apart, and nets each', () => {
    expect(
      getSharesByAnswerId([
        bet('a', 'YES', 30),
        bet('a', 'YES', -12),
        bet('a', 'NO', 40),
        bet('b', 'NO', 7),
        bet('b', 'NO', -7),
        bet('c', 'YES', 0),
        // A bet on no answer is no part of any answer's position.
        bet(undefined, 'YES', 99),
      ])
    ).toEqual({
      a: { YES: 18, NO: 40 },
      b: { YES: 0, NO: 0 },
      c: { YES: 0, NO: 0 },
    })
  })

  it('has nothing for an answer with no bets', () => {
    expect(getSharesByAnswerId([])).toEqual({})
  })
})
