import { Answer } from './answer'
import { Bet, LimitBet } from './bet'
import { Contract } from './contract'
import {
  keepNewerMarket,
  mergeReadBets,
  reconcileOpenOrders,
} from './live-reads'

const bet = (id: string, createdTime: number, extra: Partial<Bet> = {}) =>
  ({ id, createdTime, amount: 10, shares: 20, ...extra } as Bet)

const order = (
  id: string,
  createdTime: number,
  extra: Partial<LimitBet> = {}
) =>
  ({
    id,
    createdTime,
    amount: 0,
    shares: 0,
    orderAmount: 50,
    isFilled: false,
    isCancelled: false,
    ...extra,
  } as LimitBet)

const none = () => false
const only =
  (...ids: string[]) =>
  (id: string) =>
    ids.includes(id)

describe('mergeReadBets', () => {
  it('adds the bets only the read has, in time order', () => {
    const shown = [bet('a', 1), bet('c', 3)]
    const merged = mergeReadBets(shown, [bet('b', 2)], none)
    expect(merged.map((b) => b.id)).toEqual(['a', 'b', 'c'])
  })

  it('updates an order the read shows filled further', () => {
    const shown = [order('o', 1, { amount: 10 })]
    const merged = mergeReadBets(shown, [order('o', 1, { amount: 30 })], none)
    expect(merged[0].amount).toBe(30)
  })

  it('keeps a bet a live update may have changed since the read', () => {
    const shown = [order('o', 1, { amount: 30 })]
    const read = [order('o', 1, { amount: 10 })]
    expect(mergeReadBets(shown, read, only('o'))).toBe(shown)
  })

  it('returns the same list when the read adds nothing', () => {
    const shown = [bet('a', 1), bet('b', 2)]
    expect(mergeReadBets(shown, [bet('a', 1), bet('b', 2)], none)).toBe(shown)
  })
})

describe('reconcileOpenOrders', () => {
  const now = 1000

  it('drops an order the read no longer has: filled or cancelled unseen', () => {
    const shown = [order('a', 1), order('b', 2)]
    const result = reconcileOpenOrders(shown, [order('b', 2)], none, now)
    expect(result.map((b) => b.id)).toEqual(['b'])
  })

  it('adds orders placed while the socket was down', () => {
    const result = reconcileOpenOrders([], [order('a', 1)], none, now)
    expect(result.map((b) => b.id)).toEqual(['a'])
  })

  it('keeps an order a live update placed after the read', () => {
    const shown = [order('a', 1), order('new', 5)]
    const result = reconcileOpenOrders(shown, [order('a', 1)], only('new'), now)
    expect(result.map((b) => b.id)).toEqual(['a', 'new'])
  })

  it("doesn't bring back an order a live update closed after the read", () => {
    const shown = [order('a', 1)]
    const read = [order('a', 1), order('closed', 2)]
    const result = reconcileOpenOrders(shown, read, only('closed'), now)
    expect(result).toBe(shown)
  })

  it("isn't held back by live updates to other orders", () => {
    // A busy market: b and c changed live, a was cancelled unseen.
    const shown = [order('a', 1), order('b', 2), order('c', 3)]
    const read = [order('b', 2), order('c', 3)]
    const result = reconcileOpenOrders(shown, read, only('b', 'c'), now)
    expect(result.map((b) => b.id)).toEqual(['b', 'c'])
  })

  it('drops expired orders, from the read too', () => {
    const read = [order('a', 1, { expiresAt: now - 1 }), order('b', 2)]
    const result = reconcileOpenOrders([], read, none, now)
    expect(result.map((b) => b.id)).toEqual(['b'])
  })

  it('takes a fill from the read, and keeps unchanged copies as shown', () => {
    const same = order('a', 1)
    const shown = [same, order('b', 2, { amount: 5 })]
    const read = [order('a', 1), order('b', 2, { amount: 20 })]
    const result = reconcileOpenOrders(shown, read, none, now)
    expect(result[0]).toBe(same)
    expect(result[1].amount).toBe(20)
  })

  it('returns the same list when nothing changed', () => {
    const shown = [order('a', 1), order('b', 2)]
    const read = [order('a', 1), order('b', 2)]
    expect(reconcileOpenOrders(shown, read, none, now)).toBe(shown)
  })
})

describe('keepNewerMarket', () => {
  const answer = (id: string, prob = 0.5) => ({ id, prob } as Answer)
  const market = (
    times: { updated: number; bet: number },
    answers?: Answer[],
    id = 'm'
  ) =>
    ({
      id,
      lastUpdatedTime: times.updated,
      lastBetTime: times.bet,
      ...(answers ? { answers } : {}),
    } as unknown as Contract)

  it('takes a load as new as the market shown', () => {
    const shown = market({ updated: 5, bet: 5 })
    const loaded = market({ updated: 5, bet: 5 })
    expect(keepNewerMarket(loaded, shown)).toBe(loaded)
  })

  it('keeps a live update the load is older than', () => {
    const shown = market({ updated: 9, bet: 9 })
    expect(keepNewerMarket(market({ updated: 5, bet: 5 }), shown)).toBe(shown)
  })

  it('takes a load of another market', () => {
    const loaded = market({ updated: 1, bet: 1 }, undefined, 'other')
    expect(keepNewerMarket(loaded, market({ updated: 9, bet: 9 }))).toBe(loaded)
  })

  it('completes the answers of a partial page from an older load', () => {
    // The page started with a and c; a live update moved a and added d.
    const liveA = answer('a', 0.7)
    const liveD = answer('d', 0.1)
    const shown = market({ updated: 9, bet: 9 }, [liveA, answer('c'), liveD])
    const loaded = market({ updated: 5, bet: 5 }, [
      answer('a', 0.4),
      answer('b'),
      answer('c'),
    ])
    const result = keepNewerMarket(loaded, shown) as Contract & {
      answers: Answer[]
    }
    expect(result.answers.map((a) => a.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(result.answers[0]).toBe(liveA)
    expect(result.lastUpdatedTime).toBe(9)
  })

  it('keeps the market shown when it has every answer the load has', () => {
    const shown = market({ updated: 9, bet: 9 }, [answer('a'), answer('b')])
    const loaded = market({ updated: 5, bet: 5 }, [answer('a')])
    expect(keepNewerMarket(loaded, shown)).toBe(shown)
  })
})
