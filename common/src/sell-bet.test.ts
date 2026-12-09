import { getCpmmMultiSellSharesInfo, getSharesByAnswerId } from './sell-bet'
import { MultiContract } from './contract'
import { noFees } from './fees'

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
