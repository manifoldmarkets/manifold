import {
  OWN_TRADE_PATHS,
  isContractReadCurrent,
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

describe('isContractReadCurrent', () => {
  it('accepts a read at or after what is shown', () => {
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 200, lastBetTime: 200 },
        { lastUpdatedTime: 100, lastBetTime: 100 }
      )
    ).toBe(true)
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 100, lastBetTime: 100 },
        { lastUpdatedTime: 100, lastBetTime: 100 }
      )
    ).toBe(true)
  })

  it('rejects a read that is behind a live update already shown', () => {
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 100, lastBetTime: 100 },
        { lastUpdatedTime: 200, lastBetTime: 200 }
      )
    ).toBe(false)
    // A comment or edit moved lastUpdatedTime past the read
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 100, lastBetTime: 100 },
        { lastUpdatedTime: 150, lastBetTime: 100 }
      )
    ).toBe(false)
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 300, lastBetTime: 100 },
        { lastUpdatedTime: 200, lastBetTime: 200 }
      )
    ).toBe(false)
  })

  it('treats a missing or non-finite time as zero', () => {
    expect(isContractReadCurrent({ lastUpdatedTime: 100 }, {})).toBe(true)
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 100, lastBetTime: 50 },
        { lastUpdatedTime: 100 }
      )
    ).toBe(true)
    expect(
      isContractReadCurrent({ lastUpdatedTime: NaN }, { lastUpdatedTime: 100 })
    ).toBe(false)
    expect(
      isContractReadCurrent(
        { lastUpdatedTime: 100 },
        { lastUpdatedTime: Number.POSITIVE_INFINITY }
      )
    ).toBe(true)
  })
})
