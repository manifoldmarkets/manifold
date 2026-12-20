import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boardResult, capacity } from './leaderboard'
import { palette, presets } from './themes'
import { canCreateReplay } from './eligible'
import {
  assertMarket,
  impactLabel,
  impactOdds,
  choices,
  makePlan,
  priceLabel,
  tape,
  totalTraders,
  turningPoint,
  type Market,
  type Bet,
} from './model'
import { historyBets, replayView } from './market'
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
test('counts include everyone, repeat buys count once and closing a position removes it', () => {
  const buys = Array.from({ length: 130 }, (_, i) => bet(i + 1))
  const replay = makePlan(
    tape(m, [
      ...buys,
      bet(131, { userId: 'u1' }),
      bet(132, { userId: 'u2', shares: -20, amount: -10 }),
      bet(133, { userId: 'u3', shares: 35, outcome: 'NO' }),
    ]),
    37
  )
  assert.equal(replay.selected.length, 72)
  assert.deepEqual(replay.counts.slice(-4), [
    { yes: 130, no: 0 },
    { yes: 130, no: 0 },
    { yes: 129, no: 0 },
    { yes: 128, no: 1 },
  ])
})

const answers = [
  { id: 'x', text: 'Apple' },
  { id: 'y', text: 'Orange' },
  { id: 'z', text: 'Pear', probability: 0.2 },
]
const multi: Market = {
  ...m,
  mechanism: 'cpmm-multi-1',
  outcomeType: 'MULTIPLE_CHOICE',
  shouldAnswersSumToOne: true,
  answers,
}
const records = [
  bet(1, { answerId: 'x', probBefore: 0.3, probAfter: 0.6 }),
  bet(2, {
    answerId: 'y',
    createdTime: 1000,
    probBefore: 0.5,
    probAfter: 0.2,
    isRedemption: true,
    shares: 0,
    amount: 0,
  }),
  bet(3, {
    answerId: 'y',
    userId: 'u1',
    shares: 33,
    probBefore: 0.2,
    probAfter: 0.55,
  }),
  bet(4, {
    answerId: 'x',
    createdTime: 3000,
    probBefore: 0.6,
    probAfter: 0.25,
    isRedemption: true,
    shares: 0,
    amount: 0,
  }),
  bet(5, {
    answerId: 'y',
    userId: 'u1',
    shares: -33,
    amount: -13,
    probBefore: 0.55,
    probAfter: 0.45,
  }),
  bet(6, {
    answerId: 'x',
    createdTime: 5000,
    probBefore: 0.25,
    probAfter: 0.35,
    isRedemption: true,
    shares: 0,
    amount: 0,
  }),
]
test('all-answer replay uses each quote, counts real fills only, and moves one face between rows', () => {
  const s = tape(multi, records)
  const p = makePlan(s, 20)
  assert.equal(s.trades.length, 3)
  assert.deepEqual(
    s.trades.map((e) => e.price),
    [0.6, 0.55, 0.45]
  )
  assert.deepEqual(
    p.board?.map((frame) => frame.rows.map((r) => r.answer.id).join('')),
    ['yxz', 'xyz', 'yxz', 'yxz']
  )
  assert.deepEqual(
    p.board?.map((frame) =>
      frame.rows.filter((r) => r.people.includes('u1')).map((r) => r.answer.id)
    ),
    [[], ['x'], ['y'], ['x']]
  )
  assert.deepEqual(
    p.board?.at(-1)?.rows.map((r) => r.price),
    [0.45, 0.35, 0.2]
  )
  assert.equal(p.board?.at(-1)?.rows[2].count, 0)
  assert.equal(p.swing, undefined)
  assert.equal(tape(multi, records, answers[1]).trades.length, 2)
  assert.equal(
    boardResult({ ...multi, resolution: 'x', isResolved: true }),
    'Apple'
  )
  assert.equal(boardResult({ ...multi, resolution: 'CANCEL' }), 'Canceled')
  assert.equal(
    boardResult({ ...multi, isResolved: true, resolution: 'MKT' }),
    'Market resolved'
  )
})
test('linked market paging explicitly requests the price-only redemption rows', async () => {
  const saved = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      const params = new URL(String(url)).searchParams
      assert.equal(params.get('includeZeroShareRedemptions'), 'true')
      return Response.json(records)
    }
    const rows = await historyBets(
      multi,
      new AbortController().signal,
      () => {}
    )
    assert.equal(rows.length, records.length)
  } finally {
    globalThis.fetch = saved
  }
})
test('independent odds can exceed 100% together, no fabricated support for negative positions or future answers', () => {
  const q = {
    ...multi,
    shouldAnswersSumToOne: false,
    answers: [answers[0], answers[1], { ...answers[2], createdTime: 2300 }],
  }
  const quotes = [
    bet(1, { answerId: 'x', probBefore: 0.5, probAfter: 0.87 }),
    bet(2, { answerId: 'y', outcome: 'NO', probBefore: 0.8, probAfter: 0.67 }),
    bet(3, { answerId: 'z', probBefore: 0.5, probAfter: 0.89 }),
  ]
  const p = makePlan(tape(q, quotes), 20)
  assert.equal(p.board![0].rows.length, 2)
  assert.deepEqual(
    p.board!.at(-1)!.rows.map((r) => r.price),
    [0.89, 0.87, 0.67]
  )
  assert.deepEqual(
    p.board!.at(-1)!.rows.flatMap((r) => r.people),
    ['u3', 'u1']
  )
  assert.equal(p.board!.at(-1)!.rows[2].count, 0)
})
test('two-way leaderboard counts NO on an opponent and updates both prices', () => {
  const matchup = {
    ...multi,
    answers: answers.slice(0, 2),
    addAnswersMode: 'DISABLED',
  }
  const p = makePlan(
    tape(matchup, [
      bet(1, { answerId: 'x', outcome: 'NO', probBefore: 0.5, probAfter: 0.3 }),
    ]),
    20
  )
  assert.deepEqual(
    p.board!.at(-1)!.rows.map((r) => [r.answer.id, r.price, r.people]),
    [
      ['y', 0.7, ['u1']],
      ['x', 0.3, []],
    ]
  )
})
test('a crowded field rotates the lower ranks and always keeps the leaders visible', () => {
  const field = Array.from({ length: 27 }, (_, i) => ({
    id: String(i),
    text: 'Option ' + i,
    probability: 1 - i / 30,
  }))
  const p = makePlan(
    tape({ ...multi, answers: field, shouldAnswersSumToOne: false }, [
      bet(1, { answerId: '0', probBefore: 0.99, probAfter: 1 }),
    ]),
    20
  )
  const seen = new Set<string>()
  for (const f of p.board!) {
    assert.equal(f.rows.length, capacity)
    assert.deepEqual(
      f.rows.slice(0, 3).map((r) => r.answer.id),
      ['0', '1', '2']
    )
    f.rows.forEach((r) => seen.add(r.answer.id))
  }
  assert.equal(seen.size, field.length)
})
test('theme settings are independent and never change the side colors', () => {
  for (const preset of presets) {
    const initial = palette(preset)
    const changed = palette({
      ...preset,
      accent: preset.accent === 'Indigo' ? 'Amber' : 'Indigo',
      backdrop: 'Plain',
      type: 'Modern',
    })
    assert.equal(initial.yes, changed.yes)
    assert.equal(initial.no, changed.no)
    assert.notEqual(initial.accent, changed.accent)
    assert.equal(new Set(initial.series).size, 8)
  }
})

test('all 200 ranks get screen time even when added at the last trade', () => {
  const field = Array.from({ length: 200 }, (_, i) => ({
    id: String(i),
    text: 'Option ' + i,
    createdTime: i < 2 ? 100 : 2000,
    probability: 1 - i / 210,
  }))
  const p = makePlan(
    tape({ ...multi, answers: field, shouldAnswersSumToOne: false }, [
      bet(1, { answerId: '0' }),
      bet(2, { answerId: '1' }),
    ]),
    20
  )
  assert.equal(p.board![0].rows.length, 2)
  assert.equal(
    new Set(p.board!.flatMap((f) => f.rows.map((r) => r.answer.id))).size,
    field.length
  )
  assert.ok(p.length > 20 && p.board!.at(-1)!.at < p.end - 0.6)
})
test('a returning trader has a slot at both ends of their move even in a crowded row', () => {
  const buys = Array.from({ length: 25 }, (_, k) =>
    bet(k + 1, { answerId: 'x' })
  )
  const p = makePlan(
    tape(multi, [
      ...buys,
      bet(26, { answerId: 'y', userId: 'u1', shares: 55 }),
    ]),
    60
  )
  const rows = p.board!.slice(-2)
  assert.equal(rows[0].rows.find((r) => r.answer.id === 'x')!.count, 25)
  assert.deepEqual(
    rows.map((f) => f.rows.find((r) => r.people.includes('u1'))?.answer.id),
    ['x', 'y']
  )
  assert.ok(rows.every((f) => f.rows.every((r) => r.people.length <= 7)))
})

test('studio preserves the chosen answer when the fetched list changes order', () => {
  const reversed = [...answers].reverse()
  assert.equal(replayView(answers, true, undefined, 'x').answer, undefined)
  assert.equal(replayView(answers, true, 'y').answer?.id, 'y')
  assert.equal(replayView(reversed, true, 'y').answer?.id, 'y')
  assert.deepEqual(replayView([answers[0]], true, 'y'), {
    answer: undefined,
    unavailable: true,
  })
  assert.equal(replayView(answers, false, undefined, 'x').answer?.id, 'x')
  assert.equal(replayView(answers, false, 'z', 'x').answer?.id, 'z')
})
test('impact uses the individual order even when a larger opposite trade follows in the same millisecond', () => {
  const t = tape(m, [
    bet(1, { probBefore: 0.32, probAfter: 0.4 }),
    bet(2, {
      createdTime: 1000,
      outcome: 'NO',
      probBefore: 0.4,
      probAfter: 0.29,
    }),
  ])
  assert.equal(t.trades[0].price, 0.29)
  assert.equal(impactLabel(t.trades[0].impact!), '↑ 8 pts')
  assert.equal(impactLabel(t.trades[1].impact!), '↓ 11 pts')
  assert.equal(impactLabel({ before: 0.35, after: 0.25 }), '↓ 10 pts')
  assert.equal(impactLabel({ before: 0.12, after: 0.120005 }), '↑ <0.01 pts')
})
test('only unambiguous initial fills get a quote move, including sales', () => {
  const t = tape(m, [
    bet(1, {
      fills: [
        { timestamp: 1000, amount: 4, shares: 8 },
        { timestamp: 5500, amount: 6, shares: 12 },
      ],
    }),
    bet(2, { shares: -40, amount: -20, probBefore: 0.6, probAfter: 0.585 }),
    bet(3, { probBefore: 0.4, probAfter: 0.4 }),
    bet(4, { outcome: 'NO', probBefore: 0.4, probAfter: 0.5 }),
    bet(6, { probBefore: NaN }),
  ])
  assert.deepEqual(
    t.trades.map((e) => e.impact && impactLabel(e.impact)),
    ['↑ 4 pts', '↓ 1.5 pts', undefined, undefined, undefined, undefined]
  )
  assert.equal(
    tape({ ...m, outcomeType: 'STONK' }, [bet(1)]).trades[0].impact,
    undefined
  )
})

test('taker legs timestamped before order creation share exactly one impact', () => {
  const t = tape(m, [
    bet(1, {
      fills: [
        { timestamp: 998, amount: 4, shares: 8 },
        { timestamp: 999, amount: 6, shares: 12 },
      ],
      probBefore: 0.703,
      probAfter: 0.779,
    }),
  ])
  assert.equal(t.trades.length, 1)
  const trade = t.trades[0]
  assert.equal(trade.time, 1000)
  assert.equal(trade.price, 0.779)
  assert.equal(impactOdds(trade.impact!), '70.3% → 77.9%')
  assert.equal(impactLabel(trade.impact!), '↑ 7.6 pts')
  assert.equal(impactOdds({ before: 0.8003, after: 0.80031 }), 'YES chance')
})
