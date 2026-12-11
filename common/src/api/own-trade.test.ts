import {
  OWN_TRADE_PATHS,
  isContractReadCurrent,
  ownTradeBets,
  isOwnTradePath,
  ownTradeContractId,
} from './own-trade'
import { API } from './schema'

describe('ownTradeContractId', () => {
  it('names the market of a bet, a limit order and a sale', () => {
    expect(
      ownTradeContractId('bet', { contractId: 'c1', amount: 10 }, {})
    ).toBe('c1')
    expect(
      ownTradeContractId(
        'bet',
        { contractId: 'c1', amount: 10, limitProb: 0.4 },
        {}
      )
    ).toBe('c1')
    expect(
      ownTradeContractId(
        'market/:contractId/sell',
        { contractId: 'c2', outcome: 'YES' },
        {}
      )
    ).toBe('c2')
  })

  it('names the market of a multiple choice buy and sale', () => {
    expect(
      ownTradeContractId(
        'multi-bet',
        { contractId: 'c3', amount: 10, answerIds: ['a'] },
        []
      )
    ).toBe('c3')
    expect(
      ownTradeContractId(
        'multi-sell',
        { contractId: 'c4', answerIds: ['a'] },
        []
      )
    ).toBe('c4')
  })

  it('takes a cancelled order’s market from the reply', () => {
    expect(
      ownTradeContractId(
        'bet/cancel/:betId',
        { betId: 'b1' },
        { id: 'b1', contractId: 'c5', isCancelled: true }
      )
    ).toBe('c5')
    expect(
      ownTradeContractId('bet/cancel/:betId', { betId: 'b1' }, null)
    ).toBeUndefined()
    expect(
      ownTradeContractId('bet/cancel/:betId', { betId: 'b1' }, { id: 'b1' })
    ).toBeUndefined()
  })

  it('names the market of a perp order and a close', () => {
    expect(
      ownTradeContractId(
        'place-perp-trade',
        { contractId: 'p1', direction: 'long', mana: 10, leverage: 2 },
        { order: { id: 'o1' } }
      )
    ).toBe('p1')
    expect(
      ownTradeContractId(
        'close-perp-position',
        { contractId: 'p1', direction: 'long' },
        { order: { id: 'o2' } }
      )
    ).toBe('p1')
  })

  it('ignores a dry run', () => {
    expect(
      ownTradeContractId(
        'bet',
        { contractId: 'c1', amount: 10, dryRun: true },
        {}
      )
    ).toBeUndefined()
    expect(
      ownTradeContractId(
        'bet',
        { contractId: 'c1', amount: 10, dryRun: false },
        {}
      )
    ).toBe('c1')
  })

  it('ignores calls that are not trades, and malformed params', () => {
    expect(
      ownTradeContractId('markets-by-ids', { ids: ['c1'] }, [])
    ).toBeUndefined()
    expect(ownTradeContractId('bet', undefined, {})).toBeUndefined()
    expect(ownTradeContractId('bet', { contractId: '' }, {})).toBeUndefined()
    expect(ownTradeContractId('bet', { contractId: 7 }, {})).toBeUndefined()
  })

  it('lists only real POST endpoints', () => {
    for (const path of OWN_TRADE_PATHS) {
      expect(isOwnTradePath(path)).toBe(true)
      expect(API[path].method).toBe('POST')
    }
    expect(isOwnTradePath('bets')).toBe(false)
  })
})

describe('ownTradeBets', () => {
  it("holds a cancel's reply, the order in full", () => {
    const cancelled = { id: 'b1', contractId: 'c1', isCancelled: true }
    expect(ownTradeBets('bet/cancel/:betId', cancelled)).toEqual([cancelled])
  })

  it('holds nothing for other trades or an incomplete reply', () => {
    expect(
      ownTradeBets('bet', { betId: 'b1', contractId: 'c1' })
    ).toBeUndefined()
    expect(
      ownTradeBets('bet/cancel/:betId', { contractId: 'c1' })
    ).toBeUndefined()
    expect(ownTradeBets('bet/cancel/:betId', undefined)).toBeUndefined()
  })
})

describe('isContractReadCurrent', () => {
  it('orders reads by their last trade', () => {
    expect(
      isContractReadCurrent({ lastBetTime: 200 }, { lastBetTime: 100 })
    ).toBe(true)
    expect(
      isContractReadCurrent({ lastBetTime: 100 }, { lastBetTime: 100 })
    ).toBe(true)
    expect(
      isContractReadCurrent({ lastBetTime: 100 }, { lastBetTime: 200 })
    ).toBe(false)
  })

  it('ignores lastUpdatedTime between two unresolved copies', () => {
    // A comment moved the shown copy's lastUpdatedTime; no trade since.
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 100, lastBetTime: 100 },
        { lastUpdatedTime: 150, lastBetTime: 100 }
      )
    ).toBe(true)
  })

  it('takes a resolution, though it sets lastUpdatedTime back', () => {
    // Closed at 1000, commented on at 3000, resolved at 5000.
    const shown = { lastUpdatedTime: 3000, lastBetTime: 900 }
    const resolved = {
      lastUpdatedTime: 1000,
      lastBetTime: 900,
      isResolved: true,
      resolutionTime: 5000,
    }
    expect(isContractReadCurrent(resolved, shown)).toBe(true)
    expect(isContractReadCurrent(shown, resolved)).toBe(false)
  })

  it('takes a resolution missed before a comment', () => {
    // Resolved at 5000, then commented on at 6000; shown missed the
    // resolution but saw the comment.
    const resolved = {
      lastUpdatedTime: 1000,
      lastBetTime: 900,
      isResolved: true,
      resolutionTime: 5000,
    }
    const shown = { lastUpdatedTime: 6000, lastBetTime: 900 }
    expect(isContractReadCurrent(resolved, shown)).toBe(true)
  })

  it('orders an unresolved read against a resolution by its time', () => {
    const resolved = {
      lastUpdatedTime: 1000,
      lastBetTime: 900,
      isResolved: true,
      resolutionTime: 5000,
    }
    // Unresolved at 6000, or read before the resolution (commented at 4000).
    const unresolved = { lastUpdatedTime: 6000, lastBetTime: 900 }
    const before = { lastUpdatedTime: 4000, lastBetTime: 900 }
    expect(isContractReadCurrent(unresolved, resolved)).toBe(true)
    expect(isContractReadCurrent(before, resolved)).toBe(false)
  })

  it('takes the later of two resolutions', () => {
    const first = {
      lastUpdatedTime: 1000,
      lastBetTime: 900,
      isResolved: true,
      resolutionTime: 5000,
    }
    const second = { ...first, resolutionTime: 7000 }
    expect(isContractReadCurrent(second, first)).toBe(true)
    expect(isContractReadCurrent(first, second)).toBe(false)
  })

  it('treats a missing or non-finite time as zero', () => {
    expect(isContractReadCurrent({ lastBetTime: 100 }, {})).toBe(true)
    expect(
      isContractReadCurrent({ lastBetTime: NaN }, { lastBetTime: 100 })
    ).toBe(false)
    expect(
      isContractReadCurrent(
        { lastBetTime: 100 },
        { lastBetTime: Number.POSITIVE_INFINITY }
      )
    ).toBe(true)
  })
})
