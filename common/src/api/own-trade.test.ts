import {
  OWN_TRADE_PATHS,
  ownTradeBets,
  isCommentReplyTrade,
  isOwnTradePath,
  mayHaveCommitted,
  ownTradeContractId,
} from './own-trade'
import { API } from './schema'
import { APIError, ErrorCode } from './utils'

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

describe('isCommentReplyTrade', () => {
  it('counts a bet made in reply to a comment', () => {
    const params = { contractId: 'c1', amount: 10, replyToCommentId: 'k1' }
    expect(isCommentReplyTrade('bet', params)).toBe(true)
  })

  it('counts no other bet or trade', () => {
    expect(isCommentReplyTrade('bet', { contractId: 'c1', amount: 10 })).toBe(
      false
    )
    expect(
      isCommentReplyTrade('bet', { contractId: 'c1', replyToCommentId: '' })
    ).toBe(false)
    expect(
      isCommentReplyTrade('market/:contractId/sell', {
        contractId: 'c1',
        replyToCommentId: 'k1',
      })
    ).toBe(false)
    expect(isCommentReplyTrade('bet', undefined)).toBe(false)
  })

  it("counts the cancel of a bet made in reply to a comment, from the cancel's reply", () => {
    const cancelled = { id: 'b1', contractId: 'c1', replyToCommentId: 'k1' }
    expect(
      isCommentReplyTrade('bet/cancel/:betId', { betId: 'b1' }, cancelled)
    ).toBe(true)
    expect(
      isCommentReplyTrade(
        'bet/cancel/:betId',
        { betId: 'b1' },
        { id: 'b1', contractId: 'c1' }
      )
    ).toBe(false)
    expect(
      isCommentReplyTrade('bet/cancel/:betId', { betId: 'b1' }, undefined)
    ).toBe(false)
  })
})

describe('mayHaveCommitted', () => {
  it('counts a lost reply and a server or gateway failure', () => {
    expect(mayHaveCommitted(new TypeError('Failed to fetch'))).toBe(true)
    expect(mayHaveCommitted(new APIError(500, 'Internal error'))).toBe(true)
    // The client passes any HTTP status through as the code.
    const gatewayTimeout = new APIError(504 as number as ErrorCode, 'Timeout')
    expect(mayHaveCommitted(gatewayTimeout)).toBe(true)
  })

  it("doesn't count a refusal", () => {
    expect(mayHaveCommitted(new APIError(400, 'Bad input'))).toBe(false)
    expect(mayHaveCommitted(new APIError(403, 'Not allowed'))).toBe(false)
  })
})
