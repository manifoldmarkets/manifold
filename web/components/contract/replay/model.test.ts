import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canCreateReplay } from './eligible'
import {
  assertMarket,
  choices,
  makePlan,
  priceLabel,
  tape,
  totalTraders,
  turningPoint,
  type Market,
  type Bet,
} from './model'
import { historyBets } from './market'
const m: Market = {
  id: 'a',
  question: 'Will the expedition reach the summit?',
  slug: 'summit',
  creatorUsername: 'e',
  createdTime: 1,
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
}
const bet = (id: number, d: Partial<Bet> = {}): Bet => ({
  id: 'b' + id,
  contractId: 'a',
  userId: 'u' + id,
  createdTime: id * 1000,
  amount: 10,
  shares: 20,
  outcome: 'YES',
  probBefore: 0.48,
  probAfter: 0.52,
  ...d,
})
test('offer replay on public markets with play-money activity only', () => {
  const q = {
    visibility: 'public',
    mechanism: 'cpmm-1',
    token: 'MANA',
    volume: 42,
    uniqueBettorCount: 1,
  } as const
  assert.equal(canCreateReplay(q), true)
  assert.equal(canCreateReplay({ ...q, mechanism: 'cpmm-multi-2' }), true)
  assert.equal(canCreateReplay({ ...q, visibility: 'unlisted' }), false)
  assert.equal(canCreateReplay({ ...q, deleted: true }), false)
  assert.equal(canCreateReplay({ ...q, token: 'CASH' }), false)
  assert.equal(canCreateReplay({ ...q, mechanism: 'perp' }), false)
  assert.equal(
    canCreateReplay({ ...q, volume: 0, uniqueBettorCount: 0 }),
    false
  )
})
test('deduplicates, sorts, omits liquidity, private and unfilled records, preserves executed partial orders and sales', () => {
  const fill = bet(1, {
    fills: [
      { timestamp: 9100, shares: 8, amount: 5 },
      { timestamp: 3050, shares: 7, amount: 3 },
      { timestamp: 3050, shares: 5, amount: 2 },
    ],
  })
  const t = tape(m, [
    bet(7, { amount: -110, shares: -123, outcome: 'NO', probAfter: 0.7 }),
    fill,
    bet(2, { amount: 0, shares: 0 }),
    bet(3, { isRedemption: true }),
    bet(4, { isAnte: true }),
    bet(5, { isLiquidityProvision: true }),
    bet(6, { visibility: 'unlisted' }),
    fill,
    bet(8, { contractId: 'other' }),
    bet(9, { amount: NaN }),
  ])
  assert.deepEqual(
    t.trades.map((x) => [x.time, x.shares, x.amount, x.side, x.price]),
    [
      [3050, 12, 5, 1, 0.52],
      [7000, -123, -110, -1, 0.7],
      [9100, 8, 5, 1, 0.7],
    ]
  )
  assert.equal(t.count, 2)
  assert.equal(t.open, 0.48)
  assert.equal(t.last, 0.7)
})
test('paginates through a tied timestamp without counting the same record twice', async () => {
  const prev = globalThis.fetch
  const page = Array.from({ length: 1000 }, (_, i) => bet(1100 - i))
  const more = [page.at(-1)!, bet(1, { createdTime: 101000 }), bet(2)]
  let calls = 0
  try {
    globalThis.fetch = async (url) => {
      const u = new URL(String(url))
      assert.equal(u.searchParams.get('contractId'), 'a')
      if (calls) assert.equal(u.searchParams.get('beforeTime'), '101001')
      return Response.json(calls++ ? more : page)
    }
    const history = await historyBets(m, new AbortController().signal, () => {})
    assert.equal(calls, 2)
    assert.equal(history.length, 1002)
    assert.equal(tape(m, history).trades.length, 1002)
  } finally {
    globalThis.fetch = prev
  }
})
test('one price for concurrent fills, one entry per order and instant', () => {
  const t = tape(m, [
    bet(1),
    bet(2, { createdTime: 1000, probAfter: 0.68 }),
    bet(3, { probBefore: 0.3, probAfter: 0.3 }),
  ])
  assert.deepEqual(
    t.trades.map((v) => v.price),
    [0.68, 0.68, 0.68]
  )
})
test('position switches sides and exits as signed exposure goes through zero', () => {
  const t = tape(m, [
    bet(1),
    bet(2, { userId: 'u1', outcome: 'NO', shares: 30 }),
    bet(3, { userId: 'u1', outcome: 'NO', shares: -10, amount: -9 }),
  ])
  const p = makePlan(t, 20, true)
  assert.deepEqual(
    p.snaps.map((s) => s.points.get('u1')?.side),
    [undefined, 1, -1, undefined]
  )
  assert.deepEqual(p.feed, [0, 1, 2])
})
test('versus normalizes both orientations and independent answers stay separate', () => {
  const a = { id: 'A', text: 'Green' },
    b = { id: 'B', text: 'Gold' }
  const market = {
    ...m,
    outcomeType: 'MULTIPLE_CHOICE',
    mechanism: 'cpmm-multi-1',
    shouldAnswersSumToOne: true,
    addAnswersMode: 'DISABLED',
    answers: [a, b],
    resolution: 'A',
  }
  const rs = [
    bet(1, { answerId: 'B' }),
    bet(2, { answerId: 'A' }),
    bet(3, { answerId: 'B', outcome: 'NO', probAfter: 0.75 }),
  ]
  assert.deepEqual(
    choices(market, rs).map((x) => x.n),
    [3, 3]
  )
  const x = tape(market, rs, a)
  assert.equal(x.resolution, 'YES')
  assert.equal(tape(market, rs, b).resolution, 'NO')
  assert.deepEqual(
    x.trades.map((t) => [t.side, t.price]),
    [
      [-1, 0.48],
      [1, 0.52],
      [1, 0.25],
    ]
  )
  const separate = {
    ...market,
    shouldAnswersSumToOne: false,
    resolution: undefined,
  }
  assert.deepEqual(
    choices(separate, rs).map((x) => x.n),
    [2, 1]
  )
  assert.equal(tape(separate, rs, a).trades.length, 1)
  assert.equal(tape(separate, rs, { ...b, resolution: 'NO' }).resolution, 'NO')
})
test('cash, log forecasts, and resolution are distinct from the final quote', () => {
  assert.equal(
    priceLabel(
      {
        ...m,
        outcomeType: 'PSEUDO_NUMERIC',
        min: 2,
        max: 101,
        isLogScale: true,
      },
      0.5
    ),
    '11'
  )
  assert.equal(priceLabel({ ...m, outcomeType: 'STONK' }, 0.5), 'M250')
  assert.equal(priceLabel(m, 0.001), '<1%')
  assert.equal(priceLabel(m, 0.996), '>99%')
  const x = tape({ ...m, resolution: 'MKT', resolutionProbability: 0.8 }, [
    bet(1),
  ])
  assert.equal(x.last, 0.52)
  assert.equal(x.resolution, '80%')
  assert.equal(
    tape({ ...m, resolution: 'CANCEL' }, [bet(1)]).resolution,
    'Canceled'
  )
  assert.throws(() => assertMarket({ ...m, outcomeType: 'POLL' }))
  assert.throws(() => tape(m, []))
  assert.throws(() => makePlan(x, NaN))
})
const busy = tape(
  { ...m, uniqueBettorCount: 85 },
  Array.from({ length: 14743 }, (_, i) =>
    bet(i + 1, {
      userId: String(i % 87),
      probBefore: i === 14001 ? 0.17 : 0.51,
      probAfter: i === 14000 ? 0.17 : i === 14001 ? 0.96 : 0.51,
      amount: i % 710 === 0 ? 8100 : 1,
    })
  )
)
test('prominent two-day swing receives time independent of large bets', () => {
  assert.equal(totalTraders(busy), 85)
  assert.equal(busy.count, 87)
  const swing = turningPoint(busy)!
  assert.equal(busy.trades[swing.from].price, 0.17)
  assert.equal(busy.trades[swing.to].price, 0.96)
  for (const len of [20, 37, 60]) {
    const p = makePlan(busy, len)
    assert.equal(p.length, len)
    assert.ok(p.moments[swing.to] - p.moments[swing.from] > len * 0.05)
    assert.equal(p.feed.at(-1), busy.trades.length - 1)
    assert.ok(
      [...p.stars].every(
        (i) => p.feed.includes(i) && p.selected.includes(busy.trades[i].uid)
      )
    )
    assert.ok(p.feed.every((v, i) => !i || v > p.feed[i - 1]))
    assert.equal(p.selected.length, 72)
  }
})
test('all-trades edit has enough frames for every entry at 30 and 60 fps', () => {
  const p = makePlan(busy, 20, true)
  assert.equal(p.feed.length, 14743)
  for (const fps of [30, 60]) {
    let previous = -1
    for (const [i, v] of p.moments.entries()) {
      const frame = Math.floor(v * fps) + 1
      assert.ok(frame > previous && frame / fps < p.end)
      assert.equal(p.feed[i], i)
      previous = frame
    }
  }
})
test('an individual transaction, an active market and sparse history have usable timing', () => {
  for (const count of [1, 2, 3, 8, 30, 401]) {
    const t = tape(
      m,
      Array.from({ length: count }, (_, i) =>
        bet(i + 1, { amount: i * 0.5 + 1 })
      )
    )
    const p = makePlan(t, 20)
    assert.equal(t.status, 'Open')
    assert.ok(p.moments[0] < p.start + 0.7)
    assert.ok(p.moments.at(-1)! < p.end)
    assert.ok(p.snaps.length >= 2)
  }
})
