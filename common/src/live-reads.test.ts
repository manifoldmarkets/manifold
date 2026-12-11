import { Bet, LimitBet } from './bet'
import { asCancelled, mergeReadBets, reconcileOpenOrders } from './live-reads'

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
    fills: [],
    ...extra,
  } as LimitBet)

const fill = (amount: number) =>
  ({ amount, shares: amount * 2, timestamp: 0, matchedBetId: null } as const)

// No live update since the read.
const none = () => undefined
// Live updates since the read left these copies.
const live =
  <B extends Bet>(...copies: B[]) =>
  (id: string) =>
    copies.find((copy) => copy.id === id)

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
    expect(mergeReadBets(shown, read, live(shown[0]))).toBe(shown)
  })

  it("adds a live update's copy of a bet that isn't shown", () => {
    // A fill was broadcast for an order whose placement was missed.
    const filled = order('o', 1, { amount: 30 })
    const read = [order('o', 1, { amount: 10 })]
    const merged = mergeReadBets([], read, live(filled))
    expect(merged).toEqual([filled])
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
    const placed = order('new', 5)
    const shown = [order('a', 1), placed]
    const result = reconcileOpenOrders(
      shown,
      [order('a', 1)],
      live(placed),
      now
    )
    expect(result.map((b) => b.id)).toEqual(['a', 'new'])
  })

  it("doesn't bring back an order a live update closed after the read", () => {
    const shown = [order('a', 1)]
    const read = [order('a', 1), order('closed', 2)]
    const closed = order('closed', 2, { isCancelled: true })
    const result = reconcileOpenOrders(shown, read, live(closed), now)
    expect(result).toBe(shown)
  })

  it("shows a live update's copy of an open order that isn't shown", () => {
    // A partial fill was broadcast for an order whose placement was missed.
    const filled = order('o', 1, { amount: 20 })
    const result = reconcileOpenOrders([], [order('o', 1)], live(filled), now)
    expect(result).toEqual([filled])
  })

  it("isn't held back by live updates to other orders", () => {
    // A busy market: b and c changed live, a was cancelled unseen.
    const shown = [order('a', 1), order('b', 2), order('c', 3)]
    const read = [order('b', 2), order('c', 3)]
    const result = reconcileOpenOrders(
      shown,
      read,
      live(shown[1], shown[2]),
      now
    )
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

describe('asCancelled', () => {
  it("keeps the shown copy's fills: the reply can be older", () => {
    const shown = order('o', 1, { amount: 30, fills: [fill(10), fill(20)] })
    const reply = order('o', 1, { amount: 10, fills: [fill(10)] })
    const result = asCancelled(reply, shown)
    expect(result.amount).toBe(30)
    expect(result.isCancelled).toBe(true)
  })

  it("takes the reply's fills when the shown copy missed one", () => {
    const shown = order('o', 1, { amount: 10, fills: [fill(10)] })
    const reply = order('o', 1, { amount: 30, fills: [fill(10), fill(20)] })
    expect(asCancelled(reply, shown).amount).toBe(30)
  })

  it("cancels the reply's copy when none is shown", () => {
    const result = asCancelled(order('o', 1, { amount: 10 }), undefined)
    expect(result).toMatchObject({ id: 'o', amount: 10, isCancelled: true })
  })
})
