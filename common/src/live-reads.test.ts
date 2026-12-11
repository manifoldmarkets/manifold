import { Bet, LimitBet } from './bet'
import {
  asCancelled,
  combineCopies,
  isFurther,
  MarketChanges,
  mergeMarketRead,
  mergeReadBets,
  noMarketChanges,
  reconcileOpenOrders,
  unionCopies,
} from './live-reads'

const bet = (id: string, createdTime: number, extra: Partial<Bet> = {}) =>
  ({ id, createdTime, amount: 10, shares: 20, ...extra } as Bet)

const fill = (amount: number) =>
  ({ amount, shares: amount * 2, timestamp: 0, matchedBetId: null } as const)

// An order with one fill per amount given.
const order = (
  id: string,
  createdTime: number,
  fills: number[] = [],
  extra: Partial<LimitBet> = {}
) =>
  ({
    id,
    createdTime,
    amount: fills.reduce((sum, amount) => sum + amount, 0),
    shares: 0,
    orderAmount: 50,
    isFilled: false,
    isCancelled: false,
    fills: fills.map(fill),
    ...extra,
  } as LimitBet)

// No live update left a copy.
const none = () => undefined
// Live updates left these copies.
const live =
  <B extends Bet>(...copies: B[]) =>
  (id: string) =>
    copies.find((copy) => copy.id === id)

describe('isFurther', () => {
  it('orders copies of an order by how far along they are', () => {
    const open = order('o', 1, [10])
    const filledMore = order('o', 1, [10, 20])
    const cancelled = order('o', 1, [10], { isCancelled: true })
    expect(isFurther(filledMore, open)).toBe(true)
    expect(isFurther(open, filledMore)).toBe(false)
    expect(isFurther(cancelled, filledMore)).toBe(true)
    expect(isFurther(open, open)).toBe(false)
  })
})

describe('mergeReadBets', () => {
  it('adds the bets only the read has, in time order', () => {
    const shown = [bet('a', 1), bet('c', 3)]
    const merged = mergeReadBets(shown, [bet('b', 2)], none)
    expect(merged.map((b) => b.id)).toEqual(['a', 'b', 'c'])
  })

  it('shows filled an order the read alone has, marked filled and cancelled', () => {
    // It filled before its cancel ran, and the cancel's reply was lost.
    const read = order('o', 1, [10, 90], { isFilled: true, isCancelled: true })
    const [merged] = mergeReadBets([], [read], none)
    expect(merged.isFilled).toBe(true)
    expect(merged.isCancelled).toBe(false)
  })

  it('takes a copy filled further', () => {
    const shown = [order('o', 1, [10])]
    const merged = mergeReadBets(shown, [order('o', 1, [10, 20])], none)
    expect(merged[0].amount).toBe(30)
  })

  it("never rolls a bet back to an older read's copy", () => {
    const shown = [order('o', 1, [10, 20])]
    expect(mergeReadBets(shown, [order('o', 1, [10])], none)).toBe(shown)
  })

  it('takes the newest of the read and a live copy for a bet not shown', () => {
    // A fill was broadcast for an order whose placement was missed.
    const filled = order('o', 1, [10, 20])
    expect(mergeReadBets([], [order('o', 1, [10])], live(filled))).toEqual([
      filled,
    ])
    // The read can also be the newer: a second fill was missed.
    const read = order('o', 1, [10, 20, 5])
    expect(mergeReadBets([], [read], live(filled))).toEqual([read])
  })

  it('returns the same list when the read adds nothing', () => {
    const shown = [bet('a', 1), bet('b', 2)]
    expect(mergeReadBets(shown, [bet('a', 1), bet('b', 2)], none)).toBe(shown)
  })

  it("takes a read's fill that a cancel shown lacks", () => {
    // The cancel's broadcast holds the order as read before the cancel was
    // queued; the read saw a fill that landed before it.
    const shown = [order('o', 1, [10], { isCancelled: true })]
    const [merged] = mergeReadBets(shown, [order('o', 1, [10, 20])], none)
    expect(merged.fills).toHaveLength(2)
    expect(merged.isCancelled).toBe(true)
  })

  it('takes a live copy further along than the shown and read copies of a bet shown', () => {
    // A fill broadcast arrived before the order was shown; a load then showed
    // it unfilled, and the read is a cached copy from before the fill.
    const shown = [order('o', 1)]
    const filled = order('o', 1, [25])
    const [merged] = mergeReadBets(shown, [order('o', 1)], live(filled))
    expect(merged).toEqual(filled)
  })
})

describe('reconcileOpenOrders', () => {
  const now = 1000

  it('drops an order the read no longer has: filled or cancelled unseen', () => {
    const shown = [order('a', 1), order('b', 2)]
    const result = reconcileOpenOrders(shown, [order('b', 2)], none, now)
    expect(result.map((b) => b.id)).toEqual(['b'])
  })

  it('keeps every order shown when the read may be cut short', () => {
    const shown = [order('a', 1), order('b', 2)]
    const read = [order('b', 2)]
    expect(reconcileOpenOrders(shown, read, none, now, false)).toBe(shown)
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
    const closed = order('closed', 2, [], { isCancelled: true })
    const result = reconcileOpenOrders(shown, read, live(closed), now)
    expect(result).toBe(shown)
  })

  it('takes the further copy, whichever side has it', () => {
    // Two fills: the first seen live, the second missed.
    const shown = [order('o', 1, [10])]
    const read = [order('o', 1, [10, 20])]
    const result = reconcileOpenOrders(shown, read, live(shown[0]), now)
    expect(result[0].amount).toBe(30)
    // An older read can't undo a fill shown.
    expect(reconcileOpenOrders(read, shown, none, now)).toBe(read)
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
    const read = [order('a', 1, [], { expiresAt: now - 1 }), order('b', 2)]
    const result = reconcileOpenOrders([], read, none, now)
    expect(result.map((b) => b.id)).toEqual(['b'])
  })

  it('returns the same list when nothing changed', () => {
    const shown = [order('a', 1), order('b', 2)]
    const read = [order('a', 1), order('b', 2)]
    expect(reconcileOpenOrders(shown, read, none, now)).toBe(shown)
  })
})

describe('reconcileOpenOrders with closed live copies', () => {
  it('drops an order shown open that a live copy closed', () => {
    // A late fill broadcast showed the order again after its cancel.
    const shown = [order('o', 1, [10])]
    const closed = order('o', 1, [10], { isCancelled: true })
    expect(reconcileOpenOrders(shown, [], live(closed), 0)).toEqual([])
  })
})

describe('asCancelled', () => {
  it('keeps the copy with the most fills: the reply can be older', () => {
    const shown = order('o', 1, [10, 20])
    const reply = order('o', 1, [10])
    const result = asCancelled(reply, shown)
    expect(result.amount).toBe(30)
    expect(result.isCancelled).toBe(true)
  })

  it('takes a fill a live update left for an order not shown', () => {
    const reply = order('o', 1, [10])
    const liveFill = order('o', 1, [10, 20])
    expect(asCancelled(reply, undefined, liveFill).amount).toBe(30)
  })

  it('keeps a fill shown since the reply was read, though the reply is cancelled', () => {
    // The endpoint's reply: the order as read before the queue, cancelled.
    const reply = order('o', 1, [10], { isCancelled: true })
    const shown = order('o', 1, [10, 20])
    const result = asCancelled(reply, shown)
    expect(result.amount).toBe(30)
    expect(result.fills).toHaveLength(2)
    expect(result.isCancelled).toBe(true)
  })

  it("takes the reply's fills when no copy has more", () => {
    const shown = order('o', 1, [10])
    const reply = order('o', 1, [10, 20])
    expect(asCancelled(reply, shown).amount).toBe(30)
    expect(asCancelled(reply).isCancelled).toBe(true)
  })

  it('keeps an order filled when its last fill came before the cancel', () => {
    // The reply, read before the cancel was queued, has fewer fills than the
    // copy shown, which is filled.
    const reply = order('o', 1, [10], { isCancelled: true })
    const filled = order('o', 1, [10, 40], { isFilled: true })
    for (const result of [
      asCancelled(reply, filled),
      asCancelled(reply, undefined, filled),
    ]) {
      expect(result.isFilled).toBe(true)
      expect(result.isCancelled).toBe(false)
      expect(result.amount).toBe(50)
    }
  })

  it('shows a reply marked filled and cancelled as filled', () => {
    // The order filled before the cancel read it, and no other copy is known.
    const reply = order('o', 1, [10, 90], { isFilled: true, isCancelled: true })
    const result = asCancelled(reply)
    expect(result.isFilled).toBe(true)
    expect(result.isCancelled).toBe(false)
  })
})

describe('combineCopies', () => {
  it('keeps the fills a later, older copy lacks, and its close', () => {
    // A fill's broadcast, then the cancel's, built from the order as read
    // before the cancel was queued.
    const filled = order('o', 1, [10, 20])
    const cancelled = order('o', 1, [10], { isCancelled: true })
    const result = combineCopies(cancelled, filled)
    expect(result.fills).toHaveLength(2)
    expect(result.isCancelled).toBe(true)
    expect(combineCopies(filled, cancelled)).toEqual(result)
  })

  it('takes a newer copy as it is', () => {
    const before = order('o', 1, [10])
    const after = order('o', 1, [10, 20], { isFilled: true })
    expect(combineCopies(after, before)).toBe(after)
    expect(combineCopies(before)).toBe(before)
  })

  it('leaves a bet that is not an order unmarked', () => {
    const placed = bet('b', 1)
    const result = combineCopies(placed, { ...placed })
    expect(result).toBe(placed)
    expect('isCancelled' in result).toBe(false)
  })

  it('never marks an order both filled and cancelled', () => {
    const filled = order('o', 1, [50], { isFilled: true })
    const cancelled = order('o', 1, [10], { isCancelled: true })
    const result = combineCopies(cancelled, filled)
    expect(result.isFilled).toBe(true)
    expect(result.isCancelled).toBe(false)
  })
})

describe('unionCopies', () => {
  it("keeps a fill either list's copy has, whichever list is first", () => {
    // E.g. a read after the user's trade, and the page's own load from
    // after the order filled.
    const open = order('o', 1)
    const filled = order('o', 1, [50], { isFilled: true })
    expect(unionCopies([open], [filled])).toEqual([filled])
    expect(unionCopies([filled], [open])).toEqual([filled])
  })

  it('keeps every bet once, the first list in its order, then the rest', () => {
    const [a, b, c] = [bet('a', 1), bet('b', 2), bet('c', 3)]
    const result = unionCopies([b, a], [a, c])
    expect(result.map((x) => x.id)).toEqual(['b', 'a', 'c'])
    expect(result[1]).toBe(a)
  })
})

describe('mergeMarketRead', () => {
  type Market = {
    id: string
    prob: number
    lastCommentTime?: number
    isResolved?: boolean
    answers?: { id: string; prob: number; resolution?: string }[]
  }
  const floor = 1000
  const changes = (
    all: number,
    fields: [string, number][] = [],
    answers: [string, [string, number][]][] = []
  ): MarketChanges => ({
    all,
    fields: new Map(fields),
    answers: new Map(answers.map(([id, f]) => [id, new Map(f)])),
  })

  it('takes the read when nothing shown was set at or after its floor', () => {
    const shown: Market = { id: 'm', prob: 0.4 }
    const read: Market = { id: 'm', prob: 0.6 }
    expect(mergeMarketRead(shown, read, floor, changes(500))).toEqual(read)
  })

  it('reads again when a page load replaced the market after the floor', () => {
    const shown: Market = { id: 'm', prob: 0.4 }
    const read: Market = { id: 'm', prob: 0.6 }
    expect(mergeMarketRead(shown, read, floor, changes(1000))).toBeUndefined()
  })

  it('keeps a field a live update set after the floor', () => {
    const shown: Market = { id: 'm', prob: 0.7, lastCommentTime: 5 }
    const read: Market = { id: 'm', prob: 0.6, lastCommentTime: 4 }
    const merged = mergeMarketRead(
      shown,
      read,
      floor,
      changes(0, [
        ['prob', 1200],
        ['lastCommentTime', 900],
      ])
    )
    expect(merged).toEqual({ id: 'm', prob: 0.7, lastCommentTime: 4 })
  })

  it('takes a resolution missed before a later comment', () => {
    const shown: Market = { id: 'm', prob: 0.6, lastCommentTime: 9 }
    const read: Market = {
      id: 'm',
      prob: 0.6,
      lastCommentTime: 8,
      isResolved: true,
    }
    const merged = mergeMarketRead(
      shown,
      read,
      floor,
      changes(0, [['lastCommentTime', 1100]])
    )
    expect(merged).toEqual({ ...read, lastCommentTime: 9 })
  })

  it('merges answers field by field', () => {
    const shown: Market = {
      id: 'm',
      prob: 0,
      answers: [
        { id: 'a', prob: 0.3, resolution: 'YES' },
        { id: 'b', prob: 0.5 },
        { id: 'live', prob: 0.1 },
      ],
    }
    const read: Market = {
      id: 'm',
      prob: 0,
      answers: [
        { id: 'a', prob: 0.4 },
        { id: 'b', prob: 0.6 },
        { id: 'c', prob: 0.2 },
      ],
    }
    const merged = mergeMarketRead(
      shown,
      read,
      floor,
      changes(
        0,
        [],
        [
          // Answer a resolved after the floor; b's update came before it.
          ['a', [['resolution', 1100]]],
          ['b', [['prob', 900]]],
          ['live', [['*', 1050]]],
        ]
      )
    )
    expect(merged?.answers).toEqual([
      { id: 'a', prob: 0.4, resolution: 'YES' },
      { id: 'b', prob: 0.6 },
      { id: 'c', prob: 0.2 },
      { id: 'live', prob: 0.1 },
    ])
  })

  it('takes the read of an answer added live after the floor but for the fields set live since', () => {
    const shown: Market = {
      id: 'm',
      prob: 0,
      answers: [{ id: 'b', prob: 0.7, resolution: 'YES' }],
    }
    const read: Market = {
      id: 'm',
      prob: 0,
      answers: [{ id: 'b', prob: 0.5, resolution: 'NO' }],
    }
    // b was added at 1100; its prob set live at 1200.
    const merged = mergeMarketRead(
      shown,
      read,
      floor,
      changes(
        0,
        [],
        [
          [
            'b',
            [
              ['*', 1100],
              ['prob', 1200],
            ],
          ],
        ]
      )
    )
    expect(merged?.answers).toEqual([{ id: 'b', prob: 0.7, resolution: 'NO' }])
  })

  it("gives an answer the view didn't show the values live updates set after the floor", () => {
    const shown: Market = {
      id: 'm',
      prob: 0,
      answers: [{ id: 'a', prob: 0.3 }],
    }
    const read: Market = {
      id: 'm',
      prob: 0,
      answers: [
        { id: 'a', prob: 0.3 },
        { id: 'b', prob: 0.4 },
        { id: 'c', prob: 0.5 },
      ],
    }
    const merged = mergeMarketRead(shown, read, floor, {
      ...changes(
        0,
        [],
        [
          // b moved to 70% after the floor; c's update came before it.
          ['b', [['prob', 1100]]],
          ['c', [['prob', 900]]],
        ]
      ),
      answerValues: new Map([
        ['b', { prob: 0.7 }],
        ['c', { prob: 0.1 }],
      ]),
    })
    expect(merged?.answers).toEqual([
      { id: 'a', prob: 0.3 },
      { id: 'b', prob: 0.7 },
      { id: 'c', prob: 0.5 },
    ])
  })

  it('keeps the market shown, same object, when the read changes nothing', () => {
    const shown: Market = {
      id: 'm',
      prob: 0.4,
      answers: [{ id: 'a', prob: 1 }],
    }
    const read: Market = { id: 'm', prob: 0.4, answers: [{ id: 'a', prob: 1 }] }
    expect(mergeMarketRead(shown, read, floor, changes(0))).toBe(shown)
  })

  it("doesn't change the read's object", () => {
    const shown: Market = { id: 'm', prob: 0.7 }
    const read: Market = { id: 'm', prob: 0.6 }
    mergeMarketRead(shown, read, floor, changes(0, [['prob', 1200]]))
    expect(read.prob).toBe(0.6)
  })

  it('starts with no changes but the given page load', () => {
    expect(noMarketChanges(5).all).toBe(5)
  })
})
