import { addAnswerToCpmmMulti2Pools } from 'common/calculate-cpmm'
import { positionLabel } from './story-picture'
import { labelPositions, labelY } from './event-lines'
import { test } from 'node:test'
import type { Contract } from 'common/contract'
import { defaultSettings, matchesTemplate, replayTemplates } from './templates'
import { profitAxis, spotlightProfit } from './spotlight-profit'
import {
  chooseTrader,
  traderCounts,
  traderSteps,
  traderHistory,
  marketProfit,
  shareYes,
  goal,
  goalReversals,
  hasMatch,
  turningPoints,
  elapsedClock,
  compactNote,
} from './replay-stories'
import {
  captionFor,
  chartEvents,
  chartFrame,
  markerTimeAt,
  frameSnapshot,
  markerRange,
  markerPreview,
  eventOdds,
  filmTime,
  withChartEvents,
  type ChartNote,
} from './chart-events'
import { day, formatTime, zone, pacificInstants, pacificInput } from './pacific'
import { detectStory, StoryMusic } from './story'
import { bounds } from './crowd'
import {
  crossingOffsets,
  crossingRadius,
  currentMove,
  holdersAt,
  uniformGrid,
} from './holders'
import { rate, tradeCues, tradePreview, TradeSounds } from './sound'
import assert from 'node:assert/strict'
import { flagKey, plainLabel } from './replay-flags'
import { answerTrails, boardResult, capacity, matchResult } from './leaderboard'
import { defaultTheme, palette, presets } from './themes'
import { canCreateReplay, MAX_REPLAY_RECORDS } from './eligible'
import { currentNotes } from './market-notes'
import {
  assertMarket,
  readableOdds,
  tradeRaisesYes,
  highlightTime,
  upper,
  impactLabel,
  impactOdds,
  choices,
  makePlan,
  closingFacts,
  priceLabel,
  sideLabel,
  tape,
  totalTraders,
  turningPoint,
  type Market,
  type Bet,
} from './model'
import { captionUrl, historyBets, portraitRoster, replayView } from './market'
import { checkReplayAbort, finalizeReplay, replaySignal } from './requests'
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
test('caption links omit both kinds of referral when private or uncredited, preserving the answer', () => {
  const contract = m as Contract
  for (const credit of ['Alice', 'Ålice山']) {
    const normal = new URL(
      captionUrl(contract, { private: false, credit }, 'x')
    )
    assert.ok(normal.searchParams.has(credit === 'Alice' ? 'r' : 'referrer'))
    for (const style of [{ private: true, credit }, { private: false }]) {
      const link = new URL(captionUrl(contract, style, 'x'))
      assert.equal(link.pathname, '/e/summit')
      assert.equal(link.search, '?answerId=x')
      assert.equal(new URL(captionUrl(contract, style)).search, '')
    }
  }
})
test('a direct export honors cancellation up to, but not after, committing the file', async () => {
  for (const cancel of ['before', 'during', 'after', 'never']) {
    const control = new AbortController()
    const calls: string[] = []
    const output = {
      finalize: async () => {
        calls.push('finalize')
        if (cancel === 'during') control.abort()
      },
    }
    const file = {
      close: async () => {
        calls.push('close')
        if (cancel === 'after') control.abort()
      },
    }
    if (cancel === 'before') control.abort()
    const result = finalizeReplay(output, control.signal, file, () =>
      calls.push('lock')
    )
    if (cancel === 'before' || cancel === 'during') {
      await assert.rejects(result, { name: 'AbortError' })
      assert.deepEqual(calls, cancel === 'before' ? [] : ['finalize'])
    } else {
      await result
      assert.deepEqual(calls, ['finalize', 'lock', 'close'])
    }
  }
})
test('templates open on market history and each selects a distinct, complete layout', () => {
  const cards = replayTemplates({ board: false, percent: true, match: false })
  assert.equal(cards[0].settings, defaultSettings)
  assert.equal(cards.length, 6)
  for (const item of cards) {
    assert.deepEqual(
      cards.filter((choice) => matchesTemplate({ ...item.settings }, choice)),
      [item]
    )
  }
  const preset = (key: string) => cards.find((t) => t.id === key)!.settings
  assert.equal(preset('trader').mode, 'spotlight')
  assert.equal(preset('trader').profitFocus, true)
  assert.equal(preset('quick').cut, '20')
  assert.equal(preset('quick').crowd, 'none')
  assert.equal(preset('quick').showFeed, false)
  assert.equal(preset('log').tradeFocus, true)
  assert.equal(preset('log').showFeed, true)
  assert.equal(preset('log').crowd, 'none')
  assert.ok(
    !cards.some((card) =>
      matchesTemplate({ ...defaultSettings, cut: 'all' }, card)
    )
  )
})
test('templates respect ranking, score and percentage capabilities', () => {
  const match = replayTemplates({ board: true, percent: true, match: true })
  assert.equal(match[0].name, 'Leaderboard')
  assert.ok(match.some((card) => card.settings.mode === 'match'))
  assert.equal(matchesTemplate(defaultSettings, match[0], true), false)
  const board = replayTemplates({ board: true, percent: true, match: false })
  assert.ok(!board.some((card) => card.settings.mode === 'match'))
  const prices = replayTemplates({ board: false, percent: false, match: false })
  assert.ok(
    prices.every(({ settings }) =>
      ['history', 'spotlight'].includes(settings.mode)
    )
  )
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
  assert.equal(canCreateReplay(q, MAX_REPLAY_RECORDS), true)
  assert.equal(canCreateReplay(q, MAX_REPLAY_RECORDS + 1), false)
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
test('a full page of simultaneous bets widens the same boundary once', async () => {
  const prev = globalThis.fetch
  const page = Array.from({ length: 1000 }, (_, i) =>
    bet(i + 1, { createdTime: 2000 })
  )
  let calls = 0
  try {
    globalThis.fetch = async (url) => {
      const query = new URL(String(url)).searchParams
      if (calls > 0) assert.equal(query.get('beforeTime'), '2001')
      if (++calls <= 2) return Response.json(page)
      assert.ok(Number(query.get('limit')) > page.length)
      return Response.json([
        ...page,
        bet(1001, { createdTime: 2000 }),
        bet(1002, { createdTime: 1000 }),
      ])
    }
    const bets = await historyBets(m, new AbortController().signal, () => {})
    assert.equal(bets.length, 1002)
    assert.equal(calls, 3)
    assert.equal(bets[0].createdTime, 1000)
  } finally {
    globalThis.fetch = prev
  }
})
test('deadlines and closing the modal work without AbortSignal.any', async () => {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  Object.defineProperty(AbortSignal, 'any', {
    configurable: true,
    value: undefined,
  })
  try {
    const ctrl = new AbortController()
    const timed = replaySignal(ctrl.signal, 1)
    await new Promise<void>((resolve) =>
      timed.addEventListener('abort', () => resolve(), { once: true })
    )
    assert.equal(ctrl.signal.aborted, false)
    const pending = replaySignal(ctrl.signal, 60000)
    ctrl.abort()
    assert.throws(() => checkReplayAbort(pending), { name: 'AbortError' })
    assert.equal(replaySignal(ctrl.signal, 60000).aborted, true)
  } finally {
    if (original) Object.defineProperty(AbortSignal, 'any', original)
    else Reflect.deleteProperty(AbortSignal, 'any')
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
    for (const outcomeType of ['MULTIPLE_CHOICE', 'NUMBER', 'DATE']) {
      const rows = await historyBets(
        { ...multi, outcomeType },
        new AbortController().signal,
        () => {}
      )
      assert.equal(rows.length, records.length)
    }
  } finally {
    globalThis.fetch = saved
  }
})
test('oversized linked histories stop without returning a partial replay', async () => {
  const saved = globalThis.fetch
  let fetched = 0
  let calls = 0
  try {
    globalThis.fetch = async (url) => {
      const query = new URL(String(url)).searchParams
      const size = Number(query.get('limit'))
      assert.equal(query.get('includeZeroShareRedemptions'), 'true')
      assert.ok(++calls <= Math.ceil(MAX_REPLAY_RECORDS / size))
      return Response.json(
        Array.from({ length: size }, () => ({
          id: String(++fetched),
          contractId: multi.id,
          createdTime: MAX_REPLAY_RECORDS * 2 - fetched,
          shares: 0,
        }))
      )
    }
    await assert.rejects(
      historyBets(multi, new AbortController().signal, () => {}),
      /too much history/
    )
    assert.ok(fetched > MAX_REPLAY_RECORDS)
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
test('replays start with Manifold and no template supplies a theme', () => {
  assert.equal(defaultTheme.palette, 'Manifold')
  assert.ok(presets.includes(defaultTheme))
  for (const match of [false, true]) {
    const cards = replayTemplates({ board: match, percent: true, match })
    for (const card of cards) assert.ok(!('theme' in card.settings), card.name)
  }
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

test('lingering changes pacing independently of length, log, crowd and large-trade selection', () => {
  const t = tape(
    m,
    Array.from({ length: 480 }, (_, i) =>
      bet(i + 1, { amount: i === 240 ? 10000 : 5 })
    )
  )
  for (const seconds of [20, 37, 60, 'all'] as const) {
    const all = seconds === 'all'
    const len = seconds === 'all' ? 20 : seconds
    const slow = makePlan(t, len, all, { showFeed: false })
    const fast = makePlan(t, len, all, { linger: false, crowd: 'all' })
    assert.equal(slow.length, fast.length)
    assert.deepEqual([...slow.stars], [240])
    assert.deepEqual(fast.stars, slow.stars)
    assert.ok(slow.moments[241] - slow.moments[240] > 1)
    assert.ok(fast.moments[241] - fast.moments[240] < 0.14)
    for (const p of [slow, fast]) {
      const at = highlightTime(p, 240)
      assert.equal(
        p.feed[
          upper(
            p.feed.map((i) => p.moments[i]),
            at
          ) - 1
        ],
        240
      )
      if (all) {
        assert.equal(p.feed.length, t.trades.length)
        assert.ok(
          p.moments.every((v, i) => !i || v - p.moments[i - 1] > 1 / 30)
        )
      }
    }
  }
})
test('250 one-sided positions fit the available space with or without the log', () => {
  const t = tape(
    m,
    Array.from({ length: 250 }, (_, i) => bet(i + 1))
  )
  for (const showFeed of [true, false]) {
    const p = makePlan(t, 20, false, { crowd: 'all', showFeed })
    assert.equal(p.holders?.people.length, 250)
    const { height } = bounds(showFeed)
    const { cells, steps } = uniformGrid(438, height, 250, 126)
    const pitch = steps.at(-1)!
    const coords = new Set<string>()
    for (const person of p.holders!.people) {
      const spot = currentMove(person, p.end)!.to!
      assert.equal(spot.lane, 'YES')
      const pos = cells[spot.slot]
      assert.ok((Math.abs(pos.x) + 0.452) * pitch <= 219)
      assert.ok((Math.abs(pos.y) + 0.452) * pitch <= height / 2)
      coords.add(pos.x + ',' + pos.y)
    }
    assert.equal(coords.size, 250)
    const rep = makePlan(t, 20, false, { showFeed })
    assert.equal(rep.selected.length, showFeed ? 72 : 144)
    assert.deepEqual(rep.counts, p.counts)
  }
})
test('every active holder has exactly one face or dot after exits and side changes', () => {
  const t = tape(m, [
    ...Array.from({ length: 2500 }, (_, i) =>
      bet(i + 1, { outcome: i % 2 ? 'YES' : 'NO' })
    ),
    bet(2501, { userId: 'u1', outcome: 'NO', amount: -10, shares: -20 }),
    bet(2502, { userId: 'u2', outcome: 'NO', shares: 31 }),
    bet(2503, { userId: 'u3', outcome: 'NO' }),
  ])
  for (const showFeed of [true, false]) {
    const p = makePlan(t, 37, false, { crowd: 'all', showFeed })
    const last = p
      .holders!.people.map((person) => currentMove(person, p.end)?.to)
      .filter(Boolean)
    assert.equal(last.filter((pos) => pos?.lane === 'YES').length, 1249)
    assert.equal(last.filter((pos) => pos?.lane === 'NO').length, 1250)
    assert.equal(
      new Set(last.map((spot) => spot!.lane + spot!.slot)).size,
      2499
    )
    assert.equal(p.holders!.switches, 1)
  }
})
test('all mode gives each positive holder a persistent identity on the leaderboard with and without the log', () => {
  const t = tape(multi, [
    ...Array.from({ length: 250 }, (_, i) => bet(i + 1, { answerId: 'x' })),
    bet(251, { userId: 'u12', answerId: 'y', shares: 24 }),
    bet(252, { userId: 'outsider', answerId: 'z', outcome: 'NO' }),
  ])
  for (const showFeed of [true, false]) {
    const p = makePlan(t, 37, false, { crowd: 'all', showFeed })
    const rows = p.board!.at(-1)!.rows
    const x = rows.find((r) => r.answer.id === 'x')!
    assert.equal(x.count, 249)
    const people = p.holders!.people
    assert.equal(
      people.filter((h) => currentMove(h, p.end)?.to?.lane === 'x').length,
      249
    )
    assert.equal(p.holders!.switches, 1)
    assert.equal(
      rows.reduce((s, r) => s + r.count, 0),
      250
    )
    assert.equal(
      currentMove(people.find((h) => h.id === 'u12')!, p.end)?.to?.lane,
      'y'
    )
    assert.equal(
      currentMove(people.find((h) => h.id === 'outsider')!, p.end)?.to,
      undefined
    )
  }
})
test('trade accents follow executed direction, distinguish the largest order and leave room for its tail', () => {
  const t = tape(
    m,
    Array.from({ length: 120 }, (_, i) =>
      bet(
        i + 1,
        i === 40
          ? { amount: -1000, shares: -1600 }
          : i === 80
          ? { amount: 750 }
          : {}
      )
    )
  )
  for (const linger of [true, false]) {
    const p = makePlan(t, 20, false, { linger, showFeed: false })
    const cues = tradeCues(p)
    const headline = cues.find((c) => c.kind === 'largest')!
    assert.equal(headline.direction, -1)
    assert.equal(headline.at, p.moments[40])
    assert.equal(cues.find((c) => c.kind === 'large')?.direction, 1)
    assert.ok(
      cues
        .filter((c) => c.kind === 'tap')
        .every((c) => c.at < headline.at - 0.18 || c.at > headline.at + 0.62)
    )
  }
})
test('faster taps follow real executions, ease back after bursts, and preserve large accents', () => {
  const trades = Array.from({ length: 2000 }, (_, i) =>
    bet(i + 1, { amount: i === 1280 ? 1200 : 2, outcome: i % 2 ? 'YES' : 'NO' })
  )
  const p = makePlan(tape(m, trades), 20, false, { showFeed: false })
  const original = tradeCues(p)
  const quick = tradeCues(p, true)
  assert.deepEqual(original, tradeCues(p, false))
  assert.deepEqual(
    quick.filter((c) => c.kind !== 'tap'),
    original.filter((c) => c.kind !== 'tap')
  )
  const taps = quick.filter((c) => c.kind === 'tap')
  assert.ok(taps.length > original.length * 2)
  assert.ok(taps.some((c) => !p.feed.includes(p.moments.indexOf(c.at))))
  const accent = p.moments[1280]
  for (const [j, c] of taps.entries()) {
    const i = p.moments.indexOf(c.at)
    assert.ok(i >= 0)
    assert.equal(c.direction, i % 2 ? 1 : -1)
    assert.ok(!j || c.at - taps[j - 1].at >= 0.032)
    assert.ok(c.at < accent - 0.18 || c.at > accent + 0.62)
  }
  const slow = makePlan(tape(m, trades.slice(0, 10)), 37)
  assert.deepEqual(tradeCues(slow, true), tradeCues(slow))
  const a = tradePreview(p, false),
    b = tradePreview(p, true)
  assert.equal(a.start, b.start)
  assert.deepEqual(a.cues, original)
  assert.deepEqual(b.cues, quick)
  assert.ok(a.start >= 0 && a.start + 4 <= p.length)
  assert.ok(
    tradePreview(undefined, true).cues.length >
      tradePreview(undefined, false).cues.length
  )
})
test('fast trade audio is deterministic and bounded across preview seeks and export chunks', () => {
  const p = makePlan(
    tape(
      m,
      Array.from({ length: 4000 }, (_, i) => bet(i + 1))
    ),
    20
  )
  const { start, cues } = tradePreview(p, true)
  const mix = new TradeSounds(cues)
  const whole = new Float32Array(4 * rate)
  const split = new Float32Array(whole.length)
  mix.mix(whole, start, 1)
  for (const i of [2, 0, 3, 1])
    mix.mix(split.subarray(rate * i, rate * (i + 1)), start + i, 1)
  assert.deepEqual(whole, split)
  assert.ok(whole.some((x) => x !== 0))
  assert.ok(whole.every((x) => Number.isFinite(x) && Math.abs(x) < 1))
})
test('event sound is identical across random seeks, preview chunks and export boundaries', () => {
  const mix = new TradeSounds([
    { at: 1.037, direction: 1, kind: 'largest', gain: 1 },
    { at: 2.358, direction: -1, kind: 'tap', gain: 0.95 },
  ])
  const whole = new Float32Array(3 * rate)
  mix.mix(whole, 0, 0)
  const split = new Float32Array(whole.length)
  for (const i of [2, 0, 1])
    mix.mix(split.subarray(rate * i, rate * (i + 1)), i, 0)
  assert.deepEqual(whole, split)
  assert.ok(whole.every((x) => Number.isFinite(x) && Math.abs(x) < 1))
  assert.ok(whole.slice(0, rate).some((x) => x !== 0))
  assert.ok(whole.slice(rate, 2 * rate).some((x) => x > 0.22))
})

const recoveryTrades = [
  0.52, 0.7, 0.83, 0.42, 0.19, 0.35, 0.55, 0.48, 0.51, 0.66, 0.79,
]
const curve = (quotes: number[], resolution?: string) =>
  tape(
    { ...m, resolution },
    quotes.map((price, i) =>
      bet(i + 1, {
        probBefore: quotes[i - 1] ?? 0.5,
        probAfter: price,
        amount: i === 5 ? 1000 : 5,
      })
    )
  )

test('comeback tracks the eventual winner and the same sustained recovery at each edit length', () => {
  for (const winner of ['YES', 'NO']) {
    const t = curve(
      winner === 'YES' ? recoveryTrades : recoveryTrades.map((v) => 1 - v),
      winner
    )
    for (const seconds of [20, 37, 60, 'all'] as const) {
      for (const linger of [true, false]) {
        const p = makePlan(
          t,
          seconds === 'all' ? 20 : seconds,
          seconds === 'all',
          { linger }
        )
        const story = detectStory(p)
        assert.ok(story.kind === 'Comeback')
        assert.equal(story.subject, winner)
        assert.equal(story.at, p.moments[8])
        assert.equal(story.lowAt, p.moments[4])
        assert.equal(Math.round(story.high * 100), 83)
        assert.equal(Math.round(story.low * 100), 19)
      }
    }
  }
})
test('do not infer a comeback from a resolution, a drop without recovery, an underdog rising or a temporary lead', () => {
  for (const t of [
    curve(recoveryTrades),
    curve(recoveryTrades, 'CANCEL'),
    curve([0.7, 0.1, 0.44], 'YES'),
    curve([0.1, 0.51, 0.72], 'YES'),
    curve([0.8, 0.23, 0.77, 0.35], 'YES'),
  ]) {
    assert.notEqual(detectStory(makePlan(t, 20)).kind, 'Comeback')
  }
  assert.equal(
    detectStory(makePlan(curve(Array(22).fill(0.63)), 20)).kind,
    'Market pulse'
  )
  assert.equal(detectStory(makePlan(curve(recoveryTrades), 20)).kind, 'Drop')
  assert.equal(
    detectStory(makePlan(curve([...Array(10).fill(0.12), 0.93]), 20)).kind,
    'Surge'
  )
})
test('winning linked answer has its own comeback score, independent sets do not infer a winner', () => {
  const rows = recoveryTrades.map((price, i) =>
    bet(i + 1, {
      answerId: 'x',
      probBefore: recoveryTrades[i - 1] ?? 0.5,
      probAfter: price,
    })
  )
  for (const linked of [true, false]) {
    const p = makePlan(
      tape({ ...multi, shouldAnswersSumToOne: linked, resolution: 'x' }, rows),
      37
    )
    const story = detectStory(p)
    if (linked) {
      assert.ok(story.kind === 'Comeback')
      assert.equal(story.subject, 'Apple')
      assert.equal(story.at, p.moments[8])
    } else assert.equal(story.kind, 'Market pulse')
  }
})
test('generated music stays sample-aligned when seeking, including across the comeback', () => {
  const p = makePlan(curve(recoveryTrades, 'YES'), 20)
  const samples = new Float32Array(36 * rate).fill(0.08)
  const music = new StoryMusic(p, { getChannelData: () => samples })
  const full = new Float32Array(rate * 3)
  const t = Math.floor(detectStory(p).at) - 1
  music.mix(full, t, 0)
  assert.ok(full.every((v) => Number.isFinite(v) && Math.abs(v) <= 1))
  assert.ok(full.some((v) => v > 0.01))
  const check = new Float32Array(full.length)
  for (const i of [2, 0, 1])
    music.mix(check.subarray(i * rate, (i + 1) * rate), t + i, 0)
  assert.deepEqual(check, full)
})

test('round trips, closing and reopening, and repeat flips persist outside the representative sample', () => {
  const history = Array.from({ length: 600 }, (_, i) => bet(i + 1))
  const uid = 'u601'
  const updates = [
    bet(601, { userId: uid }),
    // A small hedge leaves this wallet on YES.
    bet(602, { userId: uid, outcome: 'NO', shares: 1 }),
    bet(603, { userId: uid, outcome: 'NO', shares: 39 }),
    // Close out, reopen NO and close again in the same burst.
    bet(604, { userId: uid, outcome: 'NO', shares: -20, amount: -10 }),
    bet(605, { userId: uid, outcome: 'NO' }),
    bet(606, { userId: uid, outcome: 'NO', shares: -20, amount: -10 }),
    bet(607, { userId: uid }),
    bet(608, { userId: uid, outcome: 'NO', shares: 40 }),
    bet(609, { userId: uid, shares: 40 }),
  ]
  const t = tape(m, [
    ...history,
    ...updates,
    ...Array.from({ length: 600 }, (_, i) => bet(610 + i)),
  ])
  for (const showFeed of [false, true]) {
    for (const linger of [false, true]) {
      const p = makePlan(t, 20, false, { crowd: 'all', showFeed, linger })
      const actor = p.holders!.people.find((h) => h.id === uid)!
      const moves = actor.moves.filter((v) => v.crossing)
      assert.equal(p.holders!.switches, 4)
      assert.deepEqual(
        moves.map((v) => [v.trade, v.from!.lane, v.to!.lane]),
        [
          [602, 'YES', 'NO'],
          [606, 'NO', 'YES'],
          [607, 'YES', 'NO'],
          [608, 'NO', 'YES'],
        ]
      )
      // Scrub backward and forward. A seek must find exactly the same mover.
      for (const move of moves.reverse()) {
        assert.equal(currentMove(actor, move.at + move.duration / 2), move)
        assert.ok(move.at >= p.moments[move.trade] - 1e-6)
        assert.ok(move.at - p.moments[move.trade] <= 0.161)
        assert.ok(move.duration >= 2 / 30)
      }
      assert.equal(currentMove(actor, p.start), undefined)
      assert.equal(currentMove(actor, p.end)?.to?.lane, 'YES')
    }
  }
})
test('simultaneous switches get separate paths without moving any trades on the clock', () => {
  const rows = Array.from({ length: 5 }, (_, i) => bet(i + 1))
  const p = makePlan(
    tape(m, [
      ...rows,
      ...rows.map((row, i) =>
        bet(i + 6, { userId: row.userId, outcome: 'NO', shares: 40 })
      ),
    ]),
    20,
    false,
    { crowd: 'all' }
  )
  const holders = p.holders!
  const moves = holders.people.flatMap((h) => h.moves.filter((m) => m.crossing))
  for (const m of moves) m.at = 4
  const grid = uniformGrid(438, 268, 5, 126)
  const offsets = crossingOffsets(holders, grid, 268)
  const centers = moves.map(
    (m) =>
      offsets.get(m.trade)! +
      ((grid.cells[m.from!.slot].y + grid.cells[m.to!.slot].y) *
        grid.steps[4]) /
        2
  )
  assert.equal(new Set(centers.map((c) => Math.round(c))).size, 5)
  assert.ok(moves.every((m) => m.at === 4))
  assert.deepEqual(crossingOffsets(holders, grid, 268), offsets)
})
test('faces lift only in flight and fit tighter groups and leaderboard lanes', () => {
  for (const board of [true, false]) {
    for (const radius of [2, 8, 30]) {
      const size = (phase: number, traffic = 1) =>
        crossingRadius(radius, phase, traffic, board)
      assert.equal(size(0), radius)
      assert.equal(size(1), radius)
      assert.ok(size(0.5) > size(0.15) && size(0.15) > radius)
      assert.equal(size(0.5), size(0.38))
      assert.ok(Math.abs(size(0.15) - size(0.85)) < 1e-6)
      assert.ok(size(0.5, 60) > radius && size(0.5, 60) <= size(0.5))
    }
  }
  assert.ok(crossingRadius(3, 0.5, 1, true) < crossingRadius(3, 0.5, 1, false))
})
test('switchers beyond the initial portrait budget get their own bounded photo queue', () => {
  const history = Array.from({ length: 1200 }, (_, i) => bet(i + 1))
  const otherSide = history.map((e, i) =>
    bet(i + 1201, { userId: e.userId, outcome: 'NO', shares: 40 })
  )
  const p = makePlan(tape(m, [...history, ...otherSide]), 20, false, {
    crowd: 'all',
    showFeed: false,
  })
  const off = portraitRoster(p, false, false)
  const on = portraitRoster(p, false, true)
  const all = portraitRoster(p, true, true)
  assert.equal(off.photos.size, 280)
  assert.equal(on.photos.size, 280 + 512)
  assert.deepEqual(on.high, off.high)
  assert.ok([...off.photos].every((id) => on.photos.has(id)))
  assert.equal(all.photos.size, 1200)
  assert.equal(all.photos.size, on.total)
  const smaller = makePlan(
    tape(m, [...history, ...otherSide.slice(-180)]),
    37,
    false,
    { crowd: 'all', showFeed: true }
  )
  const images = portraitRoster(smaller, false, true)
  assert.ok(otherSide.slice(-180).every((e) => images.photos.has(e.userId)))
  assert.ok(
    smaller.feed.every((i) =>
      images.roster.includes(smaller.tape.trades[i].uid)
    )
  )
})
test('an unrelated grant cannot crowd hundreds of rapid switches out of the replay', () => {
  const market = {
    ...multi,
    answers: [...answers, { id: 'other', text: 'Other', isOther: true }],
  }
  const rows = [
    bet(2001, { userId: 's', answerId: 'other', createdTime: 100 }),
    bet(2002, {
      userId: 's',
      answerId: 'z',
      createdTime: 510,
      amount: 0,
      isRedemption: true,
      probBefore: 0.2,
      probAfter: 0.2,
    }),
    ...Array.from({ length: 352 }, (_, i) =>
      bet(i + 1, {
        userId: 'u',
        answerId: i % 2 ? 'y' : 'x',
        shares: i ? 40 : 20,
        probBefore: 0.3,
        probAfter: 0.31,
      })
    ),
  ]
  for (const all of [true, false]) {
    const p = makePlan(tape(market, rows), 20, all, { crowd: 'all' })
    const switches = p
      .holders!.people.find((h) => h.id === 'u')!
      .moves.filter((e) => e.crossing)
    assert.equal(switches.length, 351)
    assert.equal(switches.at(-1)!.to!.lane, 'y')
    assert.ok(switches.every((s) => s.at + s.duration < p.end))
    assert.ok(
      p.moments.every(
        (at, i) => !i || at - p.moments[i - 1] > (all ? 1 / 22 - 1e-8 : 0)
      )
    )
    assert.equal(p.moments.length, 353)
    assert.equal(p.positionMoments.length, 354)
  }
})
test('a dense sequence of side changes gets screen time at both export rates', () => {
  const t = tape(
    m,
    Array.from({ length: 351 }, (_, i) =>
      bet(i + 1, {
        userId: 'same',
        outcome: i % 2 ? 'NO' : 'YES',
        shares: i ? 40 : 20,
      })
    )
  )
  for (const all of [false, true]) {
    const p = makePlan(t, 20, all, { crowd: 'all' })
    assert.equal(p.holders!.switches, 350)
    assert.ok(p.length > 20)
    assert.ok(p.moments.every((v, i) => !i || v > p.moments[i - 1]))
    const actor = p.holders!.people[0]
    for (const move of actor.moves.filter((m) => m.crossing)) {
      for (const fps of [30, 60]) {
        const frame = Math.ceil(move.at * fps)
        assert.equal(currentMove(actor, (frame + 1) / fps), move)
        assert.ok((frame + 1) / fps < move.at + move.duration)
      }
      assert.ok(move.at + move.duration < p.end)
    }
    if (all) assert.equal(p.feed.length, t.trades.length)
  }
})
test('all holders switch in a crowded board row even when the same answer leads both sampled frames', () => {
  const users = Array.from({ length: 80 }, (_, i) => 'person' + i)
  const rows = users.flatMap((userId, i) => [
    bet(i + 1, { userId, answerId: 'x' }),
    bet(i + 81, { userId, answerId: 'y', shares: 32 }),
    bet(i + 161, { userId, answerId: 'x', shares: 28 }),
  ])
  const p = makePlan(tape(multi, rows), 20, false, { crowd: 'all' })
  assert.equal(p.holders!.switches, 160)
  for (const h of p.holders!.people) {
    const flights = h.moves.filter((m) => m.crossing)
    assert.deepEqual(
      flights.map((v) => v.to!.lane),
      ['y', 'x']
    )
    assert.ok(flights.every((m) => m.duration >= 2 / 30))
  }
})

const note = (
  id: number,
  event_time: number,
  answer_id: string | null = null
): ChartNote => ({
  id,
  event_time,
  answer_id,
  contract_id: m.id,
  text: 'An event ' + id,
})
test('the match closing card distinguishes open, closed, resolved and canceled markets', () => {
  const result = (state: Partial<Market>) =>
    matchResult(tape({ ...multi, ...state }, records))
  assert.equal(result({}), 'Market open')
  assert.equal(result({ closeTime: 5000 }), 'Market closed')
  assert.equal(
    result({ closeTime: 5000, isResolved: true, resolution: 'x' }),
    answers[0].text
  )
  assert.equal(result({ isResolved: true, resolution: 'CANCEL' }), 'Canceled')
})
test('untraded independent answers first show their payout at settlement, including chart events', () => {
  for (const [resolution, probability] of [
    ['YES', 1],
    ['NO', 0],
    ['MKT', 0.37],
  ] as const) {
    const market = {
      ...multi,
      shouldAnswersSumToOne: false,
      answers: [
        answers[0],
        {
          ...answers[1],
          resolution,
          probability,
          resolutionProbability: probability,
          resolutionTime: 3000,
        },
      ],
    }
    for (const bets of [
      [records[0]],
      [records[0], bet(5, { answerId: 'x' })],
    ]) {
      const p = makePlan(tape(market, bets), 20)
      assert.equal(p.board![0].rows[0].answer.id, 'x')
      const odds = p.board!.map(
        (f) => f.rows.find((r) => r.answer.id === 'y')?.price
      )
      assert.equal(odds[0], undefined)
      assert.equal(odds[1], undefined)
      assert.equal(odds.at(-1), probability)
      assert.deepEqual(
        chartEvents(p, [note(1, 2999, 'y'), note(2, 3000, 'y')]).map(
          (e) => e.price
        ),
        [undefined, probability]
      )
    }
  }
})
test('a settlement advances the playhead past a stale marker, except while explicitly held', () => {
  const day = (d: number) => Date.UTC(2026, 1, d, 12)
  const market = {
    ...multi,
    createdTime: day(2),
    shouldAnswersSumToOne: false,
    answers: [
      answers[0],
      {
        ...answers[1],
        resolution: 'YES',
        probability: 1,
        resolutionTime: day(6),
      },
    ],
  }
  const p = makePlan(
    tape(market, [
      bet(1, { answerId: 'x', createdTime: day(3) }),
      bet(2, { answerId: 'x', createdTime: day(9) }),
    ]),
    20,
    false,
    { crowd: 'none' }
  )
  const [marker] = chartEvents(p, [note(1, day(4), 'y')])
  const snapshot = frameSnapshot(p, 12, marker)
  assert.equal(snapshot.anchor, undefined)
  assert.equal(snapshot.now, day(6))
  assert.equal(markerTimeAt(p, 12, [marker]), day(6))
  assert.equal(p.board![snapshot.boardIndex].rows[0].price, 1)
  assert.equal(frameSnapshot(p, 12, marker, marker).now, day(4))
  assert.equal(frameSnapshot(p, marker.cursor, marker).anchor, marker)
})
test('linked notes use current public text and never fall back to a stale copy', () => {
  const direct = { ...note(1, 1), comment_id: null }
  const linked = { ...note(2, 2), comment_id: 'c' }
  const comment = {
    id: 'c',
    contractId: m.id,
    visibility: 'public' as const,
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Edited' }] },
      ],
    },
  }
  assert.deepEqual(currentNotes([direct, linked], [comment]), [
    direct,
    { ...linked, text: 'Edited' },
  ])
  assert.deepEqual(currentNotes([direct, linked], []), [direct])
  for (const patch of [
    { hidden: true },
    { deleted: true },
    { contractId: 'other' },
    { visibility: 'unlisted' as const },
    { content: { type: 'doc' } },
  ])
    assert.deepEqual(currentNotes([linked], [{ ...comment, ...patch }]), [])
})
test('color indicates the direction of a trade on YES, including a sale', () => {
  assert.equal(tradeRaisesYes({ side: 1, amount: 12 }), true)
  assert.equal(tradeRaisesYes({ side: -1, amount: 12 }), false)
  assert.equal(tradeRaisesYes({ side: 1, amount: -12 }), false)
  assert.equal(tradeRaisesYes({ side: -1, amount: -12 }), true)
})
test('Pacific time keeps the correct day across UTC midnight and switches offsets with DST', () => {
  const winter = Date.parse('2025-01-01T07:59:00Z')
  assert.equal(day(winter), '31 Dec 2024')
  assert.equal(formatTime.format(winter), '23:59')
  const spring = Date.parse('2025-03-09T10:00:00Z')
  assert.equal(formatTime.format(spring - 1), '01:59')
  assert.equal(zone(spring - 1), 'PST')
  assert.equal(formatTime.format(spring), '03:00')
  assert.equal(zone(spring), 'PDT')
})
test('readable odds sample observed quotes, preserve large bets and end on the exact final price', () => {
  const data = tape(
    m,
    Array.from({ length: 1800 }, (_, i) =>
      bet(i + 1, { probAfter: 0.4 + i / 20000, amount: i === 950 ? 600 : 1 })
    )
  )
  const p = makePlan(data, 20)
  const odds = readableOdds(p)
  assert.equal(odds(0), data.open)
  let changes = 0,
    last = data.open
  for (let frame = 0; frame < 60 * p.length; frame++) {
    const time = frame / 60
    const i = upper(p.moments, time) - 1
    const v = odds(time)
    if (v !== last) changes++
    if (i < 0) assert.equal(v, data.open)
    else assert.ok(v !== data.open ? v <= data.trades[i].price : true)
    last = v
  }
  assert.ok(changes > 10 && changes <= 60)
  for (const i of p.stars)
    assert.equal(odds(p.moments[i]), data.trades[i].price)
  assert.equal(odds(p.end), data.last)
  assert.equal(odds(0), data.open)
})
test('chart events use historical quotes through that instant and skip unrelated or invalid notes', () => {
  const data = tape(m, [
    bet(1, { probAfter: 0.43872 }),
    bet(2, { probAfter: 0.3 }),
    bet(3, { probAfter: 0.97 }),
  ])
  data.loaded = 4800
  const p = makePlan(data, 20)
  const events = chartEvents(p, [
    note(3, 1500),
    note(2, 1000),
    note(4, 4700),
    note(1, 500),
    note(2, 1000),
    note(5, 0),
    note(6, 5000),
    note(7, NaN),
    note(8, 1500, 'x'),
    { ...note(9, 1500), contract_id: 'other' },
    { ...note(10, 1000), text: '   ' },
  ])
  assert.deepEqual(
    events.map((e) => [e.id, e.price]),
    [
      [1, 0.48],
      [2, 0.43872],
      [3, 0.43872],
      [4, 0.97],
    ]
  )
  assert.equal(eventOdds(m, events[1].price!), '43.87%')
  assert.equal(eventOdds(m, 0.000001), '<0.01%')
  assert.equal(events[1].cursor, p.moments[0])
  assert.ok(events[2].cursor > p.moments[0] && events[2].cursor < p.moments[1])
  assert.equal(withChartEvents(p, []), p)
})
test('Pacific marker input works across time zones, missing hours and repeated hours', () => {
  const winter = Date.parse('2026-12-20T08:00:00Z')
  assert.equal(pacificInput(winter), '2026-12-20T00:00:00')
  assert.deepEqual(pacificInstants('2026-12-20T00:00'), [winter])
  assert.deepEqual(pacificInstants('2026-07-04T12:20:03'), [
    Date.parse('2026-07-04T19:20:03Z'),
  ])
  assert.deepEqual(pacificInstants('2026-03-08T02:30'), [])
  assert.deepEqual(pacificInstants('2026-11-01T01:23'), [
    Date.parse('2026-11-01T08:23Z'),
    Date.parse('2026-11-01T09:23Z'),
  ])
  assert.deepEqual(pacificInstants(''), [])
})
test('moving pop-ups use the historical quote without changing the clock, audio or trade times', () => {
  const p = makePlan(tape(m, [bet(1), bet(2), bet(3)]), 20)
  const events = chartEvents(p, [note(-1, 1250), note(1, 1320), note(-2, 2000)])
  const film = withChartEvents(p, events)
  assert.equal(film.length, p.length)
  assert.equal(film.moments, p.moments)
  assert.deepEqual(tradeCues(film, true), tradeCues(p, true))
  for (const event of events) {
    const at = markerPreview(film, event)
    const frame = chartFrame(film.chart, at)
    assert.equal(frame.index, -1)
    assert.equal(frame.card?.event, event)
    assert.equal(frame.time, at)
    assert.equal(filmTime(film, at), at)
  }
  assert.equal(chartFrame(film.chart, events[0].cursor - 0.01).card, undefined)
  assert.equal(chartFrame(film.chart, events[1].cursor).card?.event, events[1])
  assert.equal(chartFrame(film.chart, events[2].cursor + 1.81).card, undefined)
  assert.equal(withChartEvents(p, events, 'line'), p)
})
test('mixed marker holds keep moving cues, hidden cards and big trade jumps in sync', () => {
  const p = makePlan(tape(m, [bet(1), bet(2, { amount: 150 }), bet(3)]), 20)
  const events = chartEvents(p, [
    note(-1, 1100),
    note(2, 1500),
    note(-3, 2000),
    note(-4, 2500),
  ])
  const film = withChartEvents(p, events, 2, { 2: 0, [-3]: 3, [-4]: 'line' })
  assert.equal(film.length, p.length + 5)
  assert.deepEqual(film.moments, [
    p.moments[0],
    p.moments[1] + 2,
    p.moments[2] + 5,
  ])
  assert.equal(highlightTime(film, 1), highlightTime(p, 1) + 5)
  assert.equal(filmTime(film, events[3].cursor), events[3].cursor + 5)
  assert.equal(
    chartFrame(film.chart, markerPreview(film, events[3])).card,
    undefined
  )
  for (const fps of [30, 60]) {
    const counts = [0, 0, 0]
    for (let i = 0; i < film.length * fps; i++) {
      const at = i / fps
      const frame = chartFrame(film.chart, at)
      if (frame.index >= 0) {
        counts[frame.index]++
        assert.equal(frame.card?.event, events[frame.index])
        assert.equal(markerTimeAt(film, at, events), events[frame.index].time)
      } else assert.ok(Math.abs(filmTime(film, frame.time) - at) < 1e-8)
    }
    assert.deepEqual(counts, [2 * fps, 0, 3 * fps])
  }
})
test('marker playhead matches the displayed trade or note through quiet gaps and the closing card', () => {
  const t = tape({ ...m, closeTime: 99999 }, [
    bet(1, { createdTime: 1234 }),
    bet(2),
    bet(3),
  ])
  t.loaded = 5000
  const p = makePlan(t, 20)
  const events = chartEvents(p, [note(-1, 1728), note(-2, 5000)])
  const film = withChartEvents(p, events)
  assert.deepEqual(markerRange(film), { start: 1, end: 5000 })
  assert.equal(markerTimeAt(film, 0, events), 1)
  assert.equal(markerTimeAt(film, p.moments[0], events), 1234)
  assert.equal(markerTimeAt(film, events[0].cursor, events), 1728)
  assert.equal(markerTimeAt(film, p.end, events), 5000)
  assert.equal(chartFrame(film.chart, film.end + 0.3).card, undefined)
  assert.equal(
    markerRange(makePlan({ ...t, market: { ...m, resolutionTime: 4100 } }, 20))
      .end,
    4100
  )
})
test('one second per note including coincident notes, at 30 and 60 fps, without losing a trade or misplacing its sound', () => {
  const p = makePlan(tape(m, [bet(1), bet(2, { amount: 150 }), bet(3)]), 20)
  const events = chartEvents(p, [note(2, 1500), note(1, 1500), note(3, 2000)])
  const film = withChartEvents(p, events, 1)
  assert.equal(film.length, p.length + 3)
  assert.equal(chartFrame(film.chart, highlightTime(film, 1)).index, -1)
  assert.deepEqual(
    events.map((e) => e.id),
    [1, 2, 3]
  )
  assert.deepEqual(film.moments, [
    p.moments[0],
    p.moments[1] + 2,
    p.moments[2] + 3,
  ])
  assert.equal(
    tradeCues(film, true).find((c) => c.kind === 'largest')?.at,
    film.moments[1]
  )
  for (const fps of [30, 60]) {
    const counts = events.map(() => 0)
    for (let frame = 0; frame < film.length * fps; frame++) {
      const at = frame / fps
      const { time, index } = chartFrame(film.chart, at)
      if (index >= 0) {
        counts[index]++
        assert.equal(time, events[index].cursor)
      } else assert.ok(Math.abs(filmTime(film, time) - at) < 1e-8)
    }
    assert.deepEqual(counts, [fps, fps, fps])
  }
  assert.equal(chartFrame(film.chart, film.length).time, p.length)
})
test('an answer event pins the exact linked quote in both the board and individual replay', () => {
  const bets = [
    ...records,
    bet(9, {
      answerId: 'x',
      isRedemption: true,
      shares: 0,
      amount: 0,
      createdTime: 2200,
      probAfter: 0.4487,
    }),
  ]
  const notes = [
    note(1, 2300, 'x'),
    note(2, 2300, 'y'),
    note(3, 2300, 'z'),
    note(4, 2300, 'unknown'),
    note(5, 2300),
  ]
  const board = makePlan(tape(multi, bets), 20)
  const [x, y, z, all] = chartEvents(board, notes)
  assert.equal(x.price, 0.4487)
  assert.equal(x.board?.rows.find((r) => r.answer.id === 'x')?.price, x.price)
  assert.equal(y.price, 0.2)
  assert.equal(z.price, undefined)
  assert.equal(all.id, 5)
  assert.equal(all.price, undefined)
  // Bound this synthetic market's clock so the quote at 3000 isn't
  // compressed into the same frame as the note at 2300.
  const single = makePlan(
    tape({ ...multi, resolutionTime: 6000 }, bets, answers[0]),
    20
  )
  const selected = chartEvents(single, notes)
  assert.deepEqual(
    selected.map((e) => e.id),
    [1, 5]
  )
  assert.equal(selected[0].price, x.price)
  const read = readableOdds(single, withChartEvents(single, selected).chart)
  assert.equal(read(selected[0].cursor + 0.01), x.price)
  assert.equal(read(single.end), 0.35)
})
test('concise event text drops long URLs and wraps only the public caption', () => {
  assert.equal(
    captionFor('  https://example.org/a-story   '),
    'example.org · a story'
  )
  assert.equal(
    captionFor(
      'The scientific paper was published today. https://example.org/extra'
    ),
    'The scientific paper was published today.'
  )
  assert.equal(
    captionFor(
      'Final vote counted. ' + 'A full explanation follows. '.repeat(4)
    ),
    'Final vote counted.'
  )
  assert.equal(
    captionFor(
      'https://example.org/a-story?token=123 ' + 'Long text '.repeat(30)
    ),
    'example.org · a story'
  )
  assert.ok(Array.from(captionFor('Long text '.repeat(30))).length <= 58)
})

test('None retains positions, prices and trade cues without loading unused avatars', () => {
  const data = tape(
    m,
    Array.from({ length: 950 }, (_, i) =>
      bet(i + 1, { outcome: i % 2 ? 'YES' : 'NO' })
    )
  )
  const p = makePlan(data, 20, false, { crowd: 'none', showFeed: false })
  const normal = makePlan(data, 20, false, {
    crowd: 'representative',
    showFeed: false,
  })
  assert.deepEqual(p.counts, normal.counts)
  assert.deepEqual(p.path, normal.path)
  assert.deepEqual(tradeCues(p, true), tradeCues(normal, true))
  assert.equal(p.holders, undefined)
  assert.equal(p.selected.length, 0)
  assert.deepEqual(portraitRoster(p, true, true).roster, [])
  const log = makePlan(data, 20, false, { crowd: 'none' })
  const expected = new Set(log.feed.map((i) => data.trades[i].uid))
  assert.deepEqual(portraitRoster(log, true, true).photos, expected)
  assert.ok(expected.size < data.count)
})
test('None leaves the leaderboard intact and graphs linked odds for both opponents', () => {
  const match = {
    ...multi,
    answers: answers.slice(0, 2),
    addAnswersMode: 'DISABLED',
  }
  const data = tape(match, [
    bet(1, { answerId: 'x', probBefore: 0.3, probAfter: 0.6 }),
    bet(2, { answerId: 'y', probBefore: 0.4, probAfter: 0.75 }),
  ])
  const p = makePlan(data, 20, false, { crowd: 'none', showFeed: false })
  const compare = makePlan(data, 20)
  const order = (plan: typeof p) =>
    plan.board?.map((f) => f.rows.map((r) => [r.answer.id, r.price]))
  assert.deepEqual(order(p), order(compare))
  assert.ok(p.board?.every((f) => f.rows.every((r) => !r.people.length)))
  assert.deepEqual(portraitRoster(p, true, true).roster, [])
  const lines = answerTrails(data.book!, data.trades, p.moments, p.start, p.end)
  assert.deepEqual(lines.get('x'), [
    [p.start, 0.3],
    [p.moments[0], 0.6],
    [p.moments[1], 0.25],
  ])
  assert.deepEqual(lines.get('y'), [
    [p.start, 0.7],
    [p.moments[0], 0.4],
    [p.moments[1], 0.75],
  ])
})
test('price histories do not mirror unrelated answers and include price-only redemptions', () => {
  const data = tape(multi, records)
  const p = makePlan(data, 20, false, { crowd: 'none' })
  const lines = answerTrails(data.book!, data.trades, p.moments, p.start, p.end)
  assert.ok(lines.get('x')?.some((v) => v[1] === 0.25))
  assert.ok(lines.get('y')?.some((v) => v[1] === 0.2))
  assert.equal(lines.has('z'), false)
})
test('sports flag codes cover full and abbreviated teams and never double up the letters', () => {
  assert.equal(flagKey(['🇦🇷ARG vs 🇪🇬EGY', '🇦🇷 Argentina', '🇪🇬 Egypt']), 'ar,eg')
  assert.equal(plainLabel('🇦🇷ARG vs 🇪🇬EGY'), 'ARG vs EGY')
  assert.equal(plainLabel('🇪🇬 Egypt'), 'Egypt')
  assert.equal(plainLabel('🇯🇵'), 'JP')
  assert.equal(
    flagKey([
      '🇬🇧ENG vs 🇬🇧SCO',
      '🇬🇧 Scotland',
      '🇬🇧 England',
      '🇬🇧 Great Britain',
    ]),
    'gb,gb-eng,gb-sct'
  )
  assert.equal(flagKey(['🇬🇧WAL vs 🇬🇧NIR']), 'gb-nir,gb-wls')
  assert.equal(flagKey(['Manchester City vs Liverpool', '⚽ Goal!']), '')
  assert.equal(plainLabel('⚽ Egypt 0–2'), '⚽ Egypt 0–2')
})

function profitAtTrades(market: Market, bets: Bet[], uid = 'u1') {
  const plan = makePlan(tape(market, bets), 37, false, {
    trader: uid,
    crowd: 'none',
  })
  const track = spotlightProfit(plan, uid)
  const read = (at: number) => {
    const v = track.at(at)?.profit
    return v == null ? undefined : Number(v.toFixed(4))
  }
  return { plan, track, read, marks: plan.moments.map(read) }
}
test('spotlight reprices on other traders’ fills, locks in sale proceeds and seeks without lookahead', () => {
  const { marks, read, plan, track } = profitAtTrades(
    { ...m, resolution: 'YES' },
    [
      bet(1, { probAfter: 0.5 }),
      bet(2, { probAfter: 0.8 }),
      bet(3, { userId: 'u1', shares: -10, amount: -7, probAfter: 0.6 }),
      bet(4, { probAfter: 0.4 }),
      bet(5, { userId: 'u1', shares: -10, amount: -4, probAfter: 0.39 }),
      bet(6, { probAfter: 0.87 }),
    ]
  )
  assert.deepEqual(marks, [0, 6, 3, 1, 1, 1])
  assert.equal(read(plan.moments[0] - 0.01), undefined)
  assert.equal(read(plan.moments[1] - 0.001), 0)
  assert.equal(track.at(plan.moments[0])?.peak, 1)
  assert.equal(read(plan.moments[1]), 6)
})
test('the main P&L chart keeps break-even and both running extremes on its axis', () => {
  for (const [low, high] of [
    [0, 0],
    [-0.065, 0.002],
    [0, 100],
    [-4720, 1],
    [-905, 4169],
    [-1.3e6, 9.5e5],
  ]) {
    const axis = profitAxis({ high, low })
    assert.ok(axis.top > 0 && axis.bottom < 0)
    assert.ok(axis.top >= high && axis.bottom <= low)
    assert.equal(axis.top - axis.bottom, 4 * axis.step)
    assert.equal(axis.top % axis.step, 0)
  }
})
test('swapping spotlight charts preserves the current value, with highs and lows only up to the playhead', () => {
  const { plan, track } = profitAtTrades(m, [
    bet(1, { probAfter: 0.5 }),
    bet(2, { probAfter: 0.7 }),
    bet(3, { probAfter: 0.2 }),
    bet(4, { probAfter: 0.95 }),
  ])
  const big = spotlightProfit(plan, 'u1', undefined, true)
  for (const i of [3, 0, 2, 1]) {
    const at = plan.moments[i]
    const mark = big.at(at)!
    assert.deepEqual(mark, track.at(at))
    assert.equal(mark.high, [0, 4, 4, 9][i])
    assert.equal(mark.low, [0, 0, -6, -6][i])
  }
})
test('the main P&L chart keeps a spike and a reversal inside one pixel in chronological order', () => {
  const { plan } = profitAtTrades(
    m,
    [0.5, 0.6, 0.1, 0.95, 0.35, 0.5].map((probAfter, i) =>
      bet(i + 1, { probAfter })
    )
  )
  const moments = plan.moments.map((_, i) => plan.start + 0.0001 * i)
  const big = spotlightProfit({ ...plan, moments }, 'u1', undefined, true)
  assert.deepEqual(
    big.points.map((e) => e.profit),
    [0, -8, 9, 0]
  )
  assert.equal(big.at(moments[1])?.profit, 2)
  assert.equal(big.at(moments[1])?.low, 0)
})
test('spotlight values NO at the complement and a hedged position at its guaranteed payout', () => {
  const { marks } = profitAtTrades(m, [
    bet(1, { outcome: 'NO', probAfter: 0.5 }),
    bet(2, { probAfter: 0.8 }),
    bet(3, { probAfter: 0.25 }),
    bet(4, { userId: 'u1', amount: 6, probAfter: 0.36 }),
    bet(5, { probAfter: 0.95 }),
  ])
  assert.deepEqual(marks, [0, -6, 5, 4, 4])
})
test('spotlight uses a single price for a one-answer replay and limits drawing work on long histories', () => {
  const rows = Array.from({ length: 1600 }, (_, i) =>
    bet(i + 1, { answerId: 'x', probAfter: ((i % 99) + 1) / 100 })
  )
  const plan = makePlan(tape(multi, rows, answers[0]), 20, false, {
    trader: 'u1',
    crowd: 'none',
  })
  const track = spotlightProfit(plan, 'u1')
  assert.ok(track.points.length <= 241)
  for (const i of [1599, 265, 1, 799, 19]) {
    assert.equal(track.at(plan.moments[i])?.profit, 20 * rows[i].probAfter - 10)
  }
})
test('spotlight enters a resting order only as each partial fill executes', () => {
  const { marks } = profitAtTrades(m, [
    bet(1, {
      probAfter: 0.5,
      fills: [
        { timestamp: 1000, amount: 4, shares: 8 },
        { timestamp: 3000, amount: 6, shares: 12 },
      ],
    }),
    bet(2, { probAfter: 0.75 }),
    bet(4, { probAfter: 0.3 }),
  ])
  assert.deepEqual(marks, [0, 2, 5, -4])
})
test('spotlight includes all held answers and linked quote changes in its market P&L', () => {
  assert.deepEqual(profitAtTrades(multi, records).marks, [2, 3.15, 0])
})
test('spotlight applies early independent settlements on their effective date only', () => {
  for (const [resolution, expected] of [
    ['YES', 10],
    ['NO', -10],
    ['CANCEL', 0],
    ['MKT', -4],
  ] as const) {
    const { marks, read, plan } = profitAtTrades(
      {
        ...multi,
        shouldAnswersSumToOne: false,
        answers: [
          {
            ...answers[0],
            resolution,
            resolutionTime: 2000,
            resolutionProbability: 0.3,
          },
          answers[1],
          answers[2],
        ],
      },
      [
        bet(1, { answerId: 'x', probAfter: 0.55 }),
        bet(3, { answerId: 'y', probAfter: 0.8 }),
      ]
    )
    assert.deepEqual(marks, [1, expected])
    const middle = (plan.moments[0] + plan.moments[1]) / 2
    assert.equal(read(middle - 0.001), 1)
    assert.equal(read(middle + 0.001), expected)
  }
})
test('spotlight includes share conversions in P&L without adding synthetic trades to the log', () => {
  const { plan, marks } = profitAtTrades(multi, [
    bet(1, { answerId: 'x', probAfter: 0.5 }),
    bet(2, {
      userId: 'u1',
      answerId: 'x',
      amount: -6,
      shares: -10,
      probBefore: 0.5,
      probAfter: 0.5,
      isAutoRedemption: true,
    }),
    bet(3, {
      userId: 'u1',
      answerId: 'y',
      amount: 2,
      shares: 10,
      probBefore: 0.2,
      probAfter: 0.2,
      isRebalance: true,
    }),
    bet(4, { answerId: 'y', probBefore: 0.2, probAfter: 0.3 }),
    bet(5, { answerId: 'x', probAfter: 0.25 }),
  ])
  assert.equal(plan.tape.trades.length, 3)
  assert.deepEqual(marks, [0, 2, -0.5])
})
test('a YES-only Other split reprices both halves at creation without an Other redemption row', () => {
  // Three 500/500 pools at 1/3. M100 into Other, then add an answer for M25.
  const before = 0.4159930569619212,
    after = before / 2,
    shares = 267.2436434361483
  const market = {
    ...multi,
    createdTime: 1000,
    mechanism: 'cpmm-multi-2',
    answers: ['x', 'y', 'other', 'new'].map((id) => ({
      id,
      text: id,
      isOther: id === 'other',
      createdTime: id === 'new' ? 3000 : 1000,
    })),
  }
  const rows = [
    bet(1, {
      createdTime: 2000,
      answerId: 'other',
      amount: 100,
      shares,
      probBefore: 1 / 3,
      probAfter: before,
    }),
    ...['x', 'y'].map((answerId, i) =>
      bet(i + 2, {
        answerId,
        createdTime: 2000,
        isRedemption: true,
        amount: 0,
        shares: 0,
        probBefore: 1 / 3,
        probAfter: (1 - before) / 2,
      })
    ),
    bet(4, {
      userId: 'u1',
      answerId: 'new',
      createdTime: 3010,
      isRedemption: true,
      amount: 0,
      shares,
      probBefore: after,
      probAfter: after,
    }),
  ]
  const lateNo = bet(5, {
    answerId: 'other',
    createdTime: 3013,
    isRedemption: true,
    outcome: 'NO',
    amount: 0,
    shares: -2,
    probBefore: after,
    probAfter: after,
  })
  for (const history of [rows, [...rows, lateNo]]) {
    const p = makePlan(tape(market, history), 20)
    const result = spotlightProfit(p, 'u1').at(p.end)!
    assert.equal(result.profit?.toFixed(2), '11.17')
    assert.equal(result.high.toFixed(2), '11.17')
    assert.equal(p.tape.trades.length, 1)
    const last = p.board!.at(-1)!
    assert.ok(
      Math.abs(last.rows.reduce((sum, r) => sum + r.price!, 0) - 1) < 1e-8
    )
    assert.deepEqual(
      chartEvents(p, [
        note(1, 2999, 'other'),
        note(2, 3000, 'other'),
        note(3, 3011, 'other'),
      ]).map((e) => e.price),
      [before, after, after]
    )
  }
  const single = makePlan(tape(market, rows, market.answers[2]), 20)
  assert.equal(frameSnapshot(single, single.end).quote?.price, after)
  assert.equal(
    spotlightProfit(single, 'u1').at(single.end)?.profit,
    shares * after - 100
  )
})
test('a recorded Other NO conversion updates the individual quote until a later execution', () => {
  const before = 0.29180734327740193,
    after = before / 2
  const shares = 145.4116762603052
  const market = {
    ...multi,
    mechanism: 'cpmm-multi-2',
    answers: [
      answers[0],
      answers[1],
      { id: 'o', text: 'Other', isOther: true },
      { id: 'z', text: 'New', createdTime: 3000, probability: after },
    ],
  }
  const rows = [
    bet(1, {
      userId: 'u',
      answerId: 'o',
      createdTime: 2000,
      amount: 100,
      outcome: 'NO',
      shares,
      probBefore: 1 / 3,
      probAfter: before,
    }),
    ...['o', 'x', 'y'].map((answerId, i) => {
      const price = i === 0 ? after : (1 - before) / 2
      return bet(i + 2, {
        userId: 'u',
        answerId,
        createdTime: 3010,
        amount: 0,
        shares: i === 0 ? -shares : shares,
        isRedemption: true,
        outcome: i === 0 ? 'NO' : 'YES',
        probBefore: price,
        probAfter: price,
      })
    }),
  ]
  const next = bet(5, {
    answerId: 'o',
    createdTime: 6000,
    probBefore: after,
    probAfter: 0.18,
  })
  for (const history of [rows, [...rows, next]]) {
    const p = makePlan(tape(market, history, market.answers[2]), 20, false, {
      crowd: 'none',
    })
    const split = p.positionMoments[1]
    assert.equal(frameSnapshot(p, p.moments[0]).quote, undefined)
    assert.equal(frameSnapshot(p, split).quote?.price, after)
    assert.equal(frameSnapshot(p, split).now, 3000)
    assert.equal(
      frameSnapshot(p, p.end).quote?.price,
      history === rows ? after : undefined
    )
    assert.equal(chartEvents(p, [note(1, 3000, 'o')])[0].price, after)
    assert.ok(p.path.some(([, price]) => price === after))
  }
})
test('a split funded partly by listed answers uses the new listed quotes', () => {
  const market = {
    ...multi,
    mechanism: 'cpmm-multi-2',
    answers: [
      { id: 'x', text: 'A', probability: 0.97 },
      { id: 'o', text: 'Other', isOther: true, probability: 0.01 },
      { id: 'z', text: 'New', createdTime: 2000, probability: 0.02 },
    ],
  }
  const rows = [
    bet(1, { answerId: 'o', probBefore: 0.01, probAfter: 0.025 }),
    bet(2, {
      answerId: 'x',
      probBefore: 0.99,
      probAfter: 0.975,
      createdTime: 1000,
      isRedemption: true,
      shares: 0,
      amount: 0,
    }),
    bet(3, {
      answerId: 'z',
      userId: 'u1',
      createdTime: 2003,
      isRedemption: true,
      amount: 0,
      probBefore: 0.02,
      probAfter: 0.02,
    }),
  ]
  const p = makePlan(tape(market, rows), 20)
  assert.deepEqual(
    p.board!.at(-1)!.rows.map((r) => r.price),
    [0.97, 0.02, 0.01]
  )
  assert.deepEqual(
    chartEvents(p, [note(1, 1999, 'x'), note(2, 2000, 'x')]).map(
      (e) => e.price
    ),
    [0.975, 0.97]
  )
})
test('splitting Other grants YES shares before a sale, without a synthetic trade or phantom NO holder', () => {
  const market = {
    ...multi,
    answers: [answers[0], answers[1], { ...answers[2], createdTime: 2000 }],
  }
  const split = {
    userId: 'u1',
    isRedemption: true,
    amount: 0,
    createdTime: 2000,
  }
  const rows = [
    bet(1, { answerId: 'y', probBefore: 0.45, probAfter: 0.55 }),
    bet(2, {
      ...split,
      answerId: 'y',
      shares: 0,
      probBefore: 0.55,
      probAfter: 0.35,
    }),
    bet(3, { ...split, answerId: 'z', probBefore: 0.2, probAfter: 0.2 }),
    bet(4, {
      answerId: 'z',
      userId: 'u1',
      amount: -3.9,
      shares: -20,
      probBefore: 0.2,
      probAfter: 0.19,
    }),
    bet(5, {
      ...split,
      createdTime: 4000,
      answerId: 'y',
      shares: 0,
      probBefore: 0.35,
      probAfter: 0.36,
    }),
  ]
  const t = tape(market, rows)
  const p = makePlan(t, 20, false, { trader: 'u1', crowd: 'all' })
  assert.equal(t.trades.length, 2)
  assert.deepEqual(p.feed, [0, 1])
  assert.equal(t.positions.length, 3)
  assert.equal(traderSteps(t.trades, 'u1', t.book).at(-1)?.shares, 0)
  assert.equal(holdersAt(p.holders!, 'z/NO', p.positionMoments.length - 1), 0)
  const track = spotlightProfit(p, 'u1')
  assert.ok(Math.abs(track.at(p.positionMoments[1])!.profit! - 1) < 1e-8)
  assert.ok(Math.abs(track.at(p.end)!.profit! - 1.1) < 1e-8)
  const single = tape(market, rows, market.answers[2])
  const s = makePlan(single, 20, false, { trader: 'u1', crowd: 'all' })
  assert.equal(single.trades.length, 1)
  assert.deepEqual(s.counts, [
    { yes: 1, no: 0 },
    { yes: 0, no: 0 },
  ])
  assert.equal(traderHistory(single.positions, 'u1').steps[0].shares, 0)
  assert.equal(spotlightProfit(s, 'u1').at(s.positionMoments[0])?.profit, 4)
  assert.equal(spotlightProfit(s, 'u1').at(s.end)?.profit, 3.9)
})
test('Other NO converts into YES on existing alternatives, including between fills and after the last trade', () => {
  const split = {
    userId: 'u1',
    isRedemption: true,
    amount: 0,
    createdTime: 2000,
  }
  const rows = [
    bet(1, { answerId: 'y', outcome: 'NO', probBefore: 0.55, probAfter: 0.5 }),
    bet(2, {
      ...split,
      answerId: 'y',
      outcome: 'NO',
      shares: -20,
      probBefore: 0.3,
      probAfter: 0.3,
    }),
    bet(3, { ...split, answerId: 'x', probBefore: 0.5, probAfter: 0.5 }),
    bet(4, {
      answerId: 'x',
      userId: 'u1',
      amount: -9,
      shares: -20,
      probBefore: 0.5,
      probAfter: 0.4,
    }),
  ]
  const t = tape(multi, rows)
  const p = makePlan(t, 20)
  assert.deepEqual(
    traderSteps(t.trades, 'u1', t.book).map((s) => s.shares),
    [-20, 0]
  )
  assert.equal(spotlightProfit(p, 'u1').at(p.end)?.profit, -1)
  assert.deepEqual(
    chartEvents(p, [
      note(1, 1999, 'x'),
      note(2, 2000, 'x'),
      note(3, 4000, 'x'),
    ]).map((e) => e.board!.rows.find((r) => r.answer.id === 'x')!.count),
    [0, 1, 0]
  )
  const single = makePlan(tape(multi, rows, answers[1]), 20)
  assert.deepEqual(single.counts, [
    { yes: 0, no: 1 },
    { yes: 0, no: 0 },
  ])
  assert.equal(single.tape.trades.length, 1)
})
test('a simultaneous M100 multi-buy is valued atomically from its first frame in either P&L chart', () => {
  // Two equal legs from the linked three-pool solver, each initially at 1/3.
  const rows = ['x', 'y'].map((answerId, i) =>
    bet(i + 1, {
      answerId,
      userId: 'u1',
      createdTime: 1000,
      amount: 50,
      shares: 137.0313997348885,
      probBefore: 1 / 3,
      probAfter: 0.3936593289252881,
    })
  )
  const p = makePlan(tape(multi, rows), 20, false, { trader: 'u1' })
  assert.ok(p.moments[1] - p.moments[0] > 10)
  for (const large of [true, false]) {
    const track = spotlightProfit(p, 'u1', undefined, large)
    for (const at of [p.moments[0], p.moments[0] + 5, p.end]) {
      assert.equal(track.at(at)?.profit?.toFixed(2), '7.89')
      assert.equal(track.at(at)?.low, 0)
    }
  }
})
test('spotlight never backfills an unpriced position from the final answer probability', () => {
  const { marks } = profitAtTrades(multi, [
    bet(1, { answerId: 'z', probBefore: NaN, probAfter: NaN }),
    bet(2, { answerId: 'x', probAfter: 0.4 }),
    bet(3, { answerId: 'z', probBefore: NaN, probAfter: 0.6 }),
  ])
  assert.deepEqual(marks, [undefined, undefined, 2])
})
test('spotlight starts on your trades, remembers a valid override and ignores nonparticipants', () => {
  const counts = traderCounts(
    tape(m, [
      bet(1),
      bet(2),
      bet(3, { userId: 'u2' }),
      bet(4, { visibility: 'unlisted' }),
    ]).trades
  )
  assert.equal(chooseTrader(counts, 'u1'), 'u1')
  assert.equal(chooseTrader(counts, 'u1', 'u2'), 'u2')
  assert.equal(chooseTrader(counts, 'u1', 'u4'), 'u1')
  assert.equal(chooseTrader(counts, 'u4'), 'u2')
  assert.equal(chooseTrader(counts), 'u2')
  assert.equal(chooseTrader(new Map()), undefined)
})
test('spotlight tracks signed shares and only loads the chosen profile, even without a feed', () => {
  const t = tape(m, [
    bet(1),
    bet(2, { amount: 7000 }),
    bet(3, { userId: 'u1', amount: -4, shares: -8 }),
    bet(4, { userId: 'u1', outcome: 'NO', shares: 32 }),
    bet(5, { userId: 'u1', outcome: 'NO', shares: -20, amount: -8 }),
  ])
  assert.deepEqual(
    traderSteps(t.trades, 'u1').map((e) => e.shares),
    [20, 12, -20, 0]
  )
  const p = makePlan(t, 20, false, {
    crowd: 'none',
    showFeed: false,
    trader: 'u1',
  })
  assert.deepEqual(p.feed, [0, 2, 3, 4])
  assert.ok([...p.stars].every((i) => p.feed.includes(i)))
  assert.deepEqual(portraitRoster(p, false, true).roster, ['u1'])
  assert.equal(p.moments.length, t.trades.length)
  assert.ok(
    p.moments.every((at, i) => at > (p.moments[i - 1] ?? p.start) && at < p.end)
  )
})
test('multi-answer trades use separate exposures and only the official summary profit', () => {
  const steps = traderSteps(tape(multi, records).trades, 'u1')
  assert.equal(steps[0].shares, 20)
  assert.equal(steps[1].shares, 33)
  const summary = {
    contractId: 'a',
    userId: 'u1',
    answerId: null,
    profit: -15.9,
  }
  const other = [
    { ...summary, userId: 'u2', profit: 55 },
    { ...summary, answerId: 'x', profit: 100 },
    { ...summary, contractId: 'b', profit: 7 },
  ]
  assert.equal(marketProfit([...other, summary], 'a', 'u1'), -15.9)
  assert.equal(marketProfit(other, 'a', 'u1'), undefined)
  assert.equal(
    marketProfit([{ ...summary, profit: NaN }], 'a', 'u1'),
    undefined
  )
  assert.equal(marketProfit([{ ...summary, profit: 0 }], 'a', 'u1'), 0)
})
test('conviction counts accounts once regardless of stake, ignores flat positions and keeps empty history undefined', () => {
  const data = tape(m, [
    bet(1, { shares: 2000 }),
    bet(2, { userId: 'u1' }),
    bet(3, { outcome: 'NO' }),
    bet(4, { userId: 'u3', shares: -20, amount: -12, outcome: 'NO' }),
  ])
  assert.deepEqual(makePlan(data, 20).counts.map(shareYes), [1, 1, 0.5, 1])
  assert.equal(shareYes({ yes: 0, no: 0 }), undefined)
})
test('turns are distinct, chronological, limited to 48 hours, and keep full trade order at both speeds', () => {
  const data = tape(
    m,
    [0.09, 0.91, 0.7, 0.1, 0.33, 0.85, 0.39, 0.11].map((q, i) =>
      bet(i + 1, {
        probAfter: q,
        createdTime: 10 + Math.floor(i / 2) * 50 * 3600000 + i,
      })
    )
  )
  const turns = turningPoints(data.trades)
  assert.deepEqual(turns, [
    { from: 0, to: 1 },
    { from: 2, to: 3 },
    { from: 4, to: 5 },
  ])
  for (const all of [true, false]) {
    const p = makePlan(data, 20, all, { crowd: 'none', turns })
    assert.ok(
      p.moments.every((v, i) => v > (p.moments[i - 1] ?? p.start) && v < p.end)
    )
    assert.ok(
      p.moments.every(
        (v, i) => !all || i === 0 || v - p.moments[i - 1] >= 1 / 30
      )
    )
  }
  assert.deepEqual(turningPoints(tape(m, [bet(1), bet(2)]).trades), [])
})
test('match commentary requires a game with known kickoff and recognized score notes', () => {
  const game = {
    ...multi,
    sportsStartTimestamp: '2026-07-07T16:00:00Z',
    sportsEventId: 'fd-5',
  }
  const goalNote = { ...note(1, 2000, 'x'), text: "⚽ France 2–1 (67')" }
  assert.ok(hasMatch(game, [goalNote], 2100))
  assert.ok(!hasMatch(game, [goalNote], 1500))
  assert.ok(!hasMatch(game, [note(1, 2000, 'x')], 2100))
  assert.ok(
    !hasMatch({ ...game, sportsStartTimestamp: 'unknown' }, [goalNote], 2100)
  )
  assert.equal(goal(goalNote.text)?.minute, '67')
  assert.equal(goal('↩️ VAR: France goal disallowed → 1–1')?.score, '1–1')
  assert.equal(goal('↩️ VAR: France goal disallowed → 1–1')?.reversed, true)
  assert.equal(goal('The odds were 2-1'), undefined)
  assert.equal(elapsedClock(999, 1000), 'Pre-match')
  assert.equal(elapsedClock(1000 + 91 * 60000 + 23000, 1000), '+91:23')
})
test('label height scales within the chart, keeping clear of both edges', () => {
  assert.equal(labelY(350, 490, 22, 100), 350)
  assert.equal(labelY(350, 490, 22, 0), 456)
  assert.equal(labelY(350, 490, 22, 50), 403)
  assert.equal(labelY(50, 75, 22, 10), 50)
  assert.equal(labelY(0, 300, 22, 111), 0)
  assert.equal(labelY(0, 300, 22, -5), 266)
})
test('long notes get automatic tags and nearby labels stay inside the plot', () => {
  assert.equal(compactNote("⚽ France 2–1 (67')"), '⚽ 2–1')
  assert.equal(
    compactNote('↩️ VAR: Argentina goal disallowed → 0–1'),
    'VAR 0–1'
  )
  assert.equal(compactNote('Kickoff'), 'Kickoff')
  assert.equal(
    compactNote('Long explanation of why the pricing suddenly changed'),
    'Long explanation…'
  )
  assert.equal(compactNote('Clay Riemann response'), 'Clay Riemann…')
  const tags = [68, 561, 630, 715, 844, 871, 874, 1000].map((px) => ({
    px,
    w: 106,
  }))
  const xs = labelPositions(tags, 68, 1001)
  assert.ok(xs[0] >= 68 && xs.at(-1)! + 106 <= 1001)
  assert.ok(xs.slice(1).every((x, i) => x - xs[i] >= 116))
  assert.equal(compactNote('https://test.org'), '')
})
test('a numeric spotlight spans traders across buckets even when history follows just one', () => {
  const market = { ...multi, outcomeType: 'NUMBER' }
  const bets = [...records, bet(7, { answerId: 'z' })]
  const all = tape(market, bets)
  assert.equal(all.book?.answers.length, 3)
  assert.equal(chooseTrader(traderCounts(all.trades), 'u7'), 'u7')
  assert.equal(
    tape(market, bets, answers[0]).trades.some((t) => t.uid === 'u7'),
    false
  )
})
test('resolved cards default to the outcome, and opt in to a separately dated trade', () => {
  for (const resolution of ['YES', 'NO']) {
    const data = tape(
      { ...m, resolution, isResolved: true, resolutionTime: 86400000 },
      [bet(1, { probAfter: 0.97 })]
    )
    assert.deepEqual(closingFacts(data), {
      outcome: resolution,
      resolvedAt: 86400000,
      lastTrade: undefined,
    })
    assert.deepEqual(closingFacts(data, true)?.lastTrade, {
      price: '97%',
      time: 1000,
    })
  }
  assert.equal(
    closingFacts(tape({ ...m, closeTime: 1001 }, [bet(1)]), true),
    undefined
  )
  assert.equal(
    closingFacts(tape({ ...m, resolution: 'CANCEL' }, [bet(1)]))?.outcome,
    'Canceled'
  )
  assert.equal(
    closingFacts(
      tape({ ...m, resolution: 'MKT', resolutionProbability: 0.65 }, [bet(1)])
    )?.outcome,
    '65%'
  )
  const board = tape({ ...multi, resolution: 'y' }, records)
  assert.equal(closingFacts(board, true)?.lastTrade, undefined)
  const answer = tape({ ...multi, resolution: 'y' }, records, answers[0])
  assert.equal(closingFacts(answer)?.outcome, 'NO')
})
test('representative spotlight reserves a place and counts everyone in the strip', () => {
  const bets = Array.from({ length: 300 }, (_, i) =>
    bet(i + 1, { amount: 300 + i })
  )
  bets.push(
    bet(301, { userId: 'focus', shares: 2, amount: 0.5 }),
    bet(302, { userId: 'focus', outcome: 'NO', shares: 5 }),
    bet(303, { userId: 'focus', shares: 9 })
  )
  const data = tape(m, bets)
  for (const crowd of ['representative', 'all'] as const) {
    const p = makePlan(data, 37, false, { story: true, trader: 'focus', crowd })
    const h = p.holders!
    const who = h.people.filter((a) => a.id === 'focus')
    assert.equal(who.length, 1)
    assert.equal(h.people.length, crowd === 'all' ? 301 : 72)
    assert.ok(p.selected.includes('focus'))
    assert.equal(holdersAt(h, 'YES', -1), 0)
    assert.equal(holdersAt(h, 'YES', 300), 301)
    assert.equal(holdersAt(h, 'NO', 301), 1)
    assert.equal(holdersAt(h, 'YES', 301), 300)
    assert.equal(holdersAt(h, 'NO', 302), 0)
    const moves = who[0].moves.filter((v) => v.crossing)
    assert.equal(moves.length, 2)
    assert.deepEqual(
      moves.map((v) => v.to?.lane),
      ['NO', 'YES']
    )
    for (const move of moves) {
      assert.ok(move.duration >= 0.5)
      assert.equal(currentMove(who[0], move.at + move.duration * 0.5), move)
    }
    assert.ok(p.moments.at(-1)! < p.end)
  }
  assert.equal(
    makePlan(data, 37, false, { story: true, trader: 'focus', crowd: 'none' })
      .holders,
    undefined
  )
})
test('story bubbles use separate YES and NO positions on each independent answer', () => {
  const t = tape({ ...multi, shouldAnswersSumToOne: false }, [
    bet(1, { answerId: 'x' }),
    bet(2, { userId: 'u1', answerId: 'y', outcome: 'NO' }),
    bet(3, { userId: 'u1', answerId: 'x', outcome: 'NO', shares: 55 }),
  ])
  const p = makePlan(t, 20, false, { story: true, crowd: 'all', trader: 'u1' })
  const h = p.holders!
  assert.equal(holdersAt(h, 'x/YES', 1), 1)
  assert.equal(holdersAt(h, 'y/NO', 1), 1)
  assert.equal(holdersAt(h, 'x/NO', 2), 1)
  assert.equal(holdersAt(h, 'y/NO', 2), 1)
  assert.equal(h.switches, 1)
})
test('a match tracks complementary teams without counting a hedge twice', () => {
  const t = tape(
    { ...multi, addAnswersMode: 'DISABLED', answers: answers.slice(0, 2) },
    records
  )
  const p = makePlan(t, 20, false, {
    story: true,
    matchStart: 1200,
    crowd: 'representative',
  })
  const h = p.holders!
  assert.equal(holdersAt(h, 'x', 0), 1)
  assert.equal(holdersAt(h, 'x', 1), 0)
  assert.equal(holdersAt(h, 'y', 1), 1)
  assert.equal(holdersAt(h, 'x', 2), 1)
  assert.equal(holdersAt(h, 'y', 2), 0)
  assert.equal(h.switches, 2)
})
test('single-answer stories fall back to a traded answer after loading', () => {
  assert.deepEqual(replayView([answers[0]], true, 'z', undefined, true), {
    answer: answers[0],
    unavailable: true,
  })
  assert.equal(replayView(answers, true, '', undefined, true).answer?.id, 'x')
})

test('spotlight nets opposite positions only for fixed two-way outcomes', () => {
  const teams = {
    ...multi,
    answers: answers.slice(0, 2),
    addAnswersMode: 'DISABLED',
  }
  const paired = tape(teams, records)
  const independent = tape({ ...teams, shouldAnswersSumToOne: false }, records)
  assert.deepEqual(
    traderSteps(paired.trades, 'u1', paired.book).map((s) => s.shares),
    [20, 13, -20]
  )
  assert.deepEqual(
    traderSteps(independent.trades, 'u1', independent.book).map(
      (s) => s.shares
    ),
    [20, 33, 0]
  )
})

test('VAR marks only the last recorded goal on that team at the correction time', () => {
  const e = (id: number, answerId: string, caption: string) => ({
    id,
    cursor: id + 5,
    time: id * 1000,
    answerId,
    caption,
  })
  const reversed = goalReversals([
    e(1, 'x', '⚽ France 1–0'),
    e(2, 'x', '⚽ France 2–0'),
    e(3, 'y', '⚽ Brazil 2–1'),
    e(4, 'x', '↩️ VAR: France goal disallowed → 1–1'),
    e(5, 'x', '⚽ France 2–1'),
  ])
  assert.deepEqual([...reversed], [[2, 9]])
})
test('match scoreboards keep quotes within the same chart pixel in timestamp order', () => {
  const s = tape(multi, records)
  const precise = answerTrails(
    s.book!,
    s.trades,
    [1, 1.001, 1.002],
    0,
    20,
    true
  )
  assert.deepEqual(precise.get('y'), [
    [0, 0.5],
    [1, 0.2],
    [1.001, 0.55],
    [1.002, 0.45],
  ])
})
test('linked team charts show opposing goals at the selected team’s own odds', () => {
  const match = {
    ...multi,
    answers: answers.slice(0, 2),
    addAnswersMode: 'DISABLED',
  }
  const t = tape(
    match,
    [
      bet(1, { answerId: 'x', probAfter: 0.23 }),
      bet(2, { answerId: 'y', probAfter: 0.8 }),
    ],
    answers[0]
  )
  const marks = chartEvents(makePlan(t, 20), [
    note(1, 2000, 'y'),
    note(2, 2000, 'unknown'),
  ])
  assert.equal(marks.length, 1)
  assert.ok(Math.abs(marks[0].price! - 0.2) < 1e-6)
})

test('an indirect price change after the last fill advances the individual chart without changing positions', () => {
  for (const mechanism of ['cpmm-multi-1', 'cpmm-multi-2']) {
    const market = { ...multi, mechanism, resolutionTime: 6000 }
    const p = makePlan(tape(market, records, answers[0]), 20)
    assert.equal(p.feed.length, 1)
    assert.equal(p.tape.positions.length, 1)
    assert.equal(p.tape.last, 0.35)
    assert.equal(p.path.at(-1)?.[1], 0.35)
    const read = readableOdds(p)
    for (const [time, price] of [
      [3000, 0.25],
      [5000, 0.35],
    ]) {
      const frame = p.quoteFrames!.find((q) => q.time === time)!
      assert.equal(frameSnapshot(p, frame.at).now, time)
      assert.equal(frameSnapshot(p, frame.at).quote?.price, price)
      assert.equal(read(frame.at), price)
      assert.equal(chartEvents(p, [note(time, time, 'x')])[0].price, price)
    }
    assert.equal(frameSnapshot(p, p.moments[0]).quote, undefined)
    assert.equal(
      closingFacts({ ...p.tape, status: 'Resolved' }, true)?.lastTrade?.price,
      '60%'
    )
  }
})

const linkedAddition = {
  ...multi,
  mechanism: 'cpmm-multi-2',
  resolutionTime: 5000,
  answers: ['x', 'y', 'o', 'z'].map((id) => ({
    id,
    text: id,
    isOther: id === 'o',
    createdTime: id === 'z' ? 3000 : 1,
  })),
}
const repricing = (
  id: number,
  answerId: string,
  createdTime: number,
  probBefore: number,
  probAfter: number
) =>
  bet(id, {
    answerId,
    createdTime,
    probBefore,
    probAfter,
    amount: 0,
    shares: 0,
    outcome: 'NO',
    userId: 'maker',
    isRedemption: true,
  })
test('a v2 addition with no Other holders opens both halves at creation', () => {
  const before = [
    bet(1, { answerId: 'x', probBefore: 0.4, probAfter: 0.5 }),
    repricing(2, 'y', 1000, 0.25, 0.2),
    repricing(3, 'o', 1000, 0.35, 0.3),
  ]
  const after = [
    bet(4, { answerId: 'y', probBefore: 0.2, probAfter: 0.3 }),
    repricing(5, 'x', 4000, 0.5, 0.44),
    repricing(6, 'o', 4000, 0.15, 0.13),
    repricing(7, 'z', 4000, 0.15, 0.13),
  ]
  for (const later of [[], after]) {
    const market = {
      ...linkedAddition,
      answers: linkedAddition.answers.map((a, i) => ({
        ...a,
        p: 0.5,
        pool: { YES: 100 - [50, 20, 15, 15][i], NO: [50, 20, 15, 15][i] },
      })),
    }
    const p = makePlan(tape(market, [...later, ...before]), 20)
    const [old, now] = chartEvents(p, [note(1, 2999, 'o'), note(2, 3100, 'o')])
    assert.equal(old.price, 0.3)
    assert.equal(now.price, 0.15)
    assert.equal(now.board!.rows.find((r) => r.answer.id === 'z')?.price, 0.15)
    assert.equal(
      now.board!.rows.reduce((s, r) => s + r.price!, 0),
      1
    )
    assert.equal(p.board!.find((b) => b.time === 3000)?.rows.length, 4)
    assert.equal(p.tape.positions.length, later.length ? 2 : 1)
    assert.equal(
      p.board!.at(-1)!.rows.find((r) => r.answer.id === 'o')?.price,
      later.length ? 0.13 : 0.15
    )
  }
})

test('a v1 split applies the delayed repricing, grants and valuation in one frame', () => {
  const market = { ...linkedAddition, mechanism: 'cpmm-multi-1' }
  const b = [
    bet(1, {
      answerId: 'o',
      probBefore: 0.2,
      probAfter: 0.3,
      shares: 100,
      amount: 20,
    }),
    ...['x', 'y', 'o', 'z'].map((id, i) =>
      repricing(
        i + 2,
        id,
        3010,
        [0.4, 0.3, 0.3, 0.2][i],
        [0.36, 0.26, 0.25, 0.13][i]
      )
    ),
    bet(6, {
      answerId: 'z',
      createdTime: 3020,
      userId: 'u1',
      isRedemption: true,
      shares: 100,
      amount: 0,
      probBefore: 0.13,
      probAfter: 0.13,
    }),
    bet(7, {
      answerId: 'x',
      createdTime: 4000,
      probBefore: 0.36,
      probAfter: 0.39,
    }),
    repricing(8, 'o', 4000, 0.25, 0.23),
    repricing(9, 'z', 4000, 0.13, 0.12),
  ]
  for (const grants of [true, false]) {
    const rows = b.filter((r) => grants || r.id !== 'b6').reverse()
    const p = makePlan(tape(market, rows), 20, false, { trader: 'u1' })
    const frame = p.board!.find((b) => b.time === 3000)!
    assert.deepEqual(
      frame.rows.map((r) => r.price),
      [0.36, 0.26, 0.25, 0.13]
    )
    assert.deepEqual(
      chartEvents(p, [
        note(1, 2999, 'o'),
        note(2, 3000, 'o'),
        note(3, 4000, 'o'),
      ]).map((e) => e.price),
      [0.3, 0.25, 0.23]
    )
    if (grants) assert.equal(spotlightProfit(p, 'u1').at(p.end)?.high, 18)
  }
})

test('an independent cancellation after the last execution retires its price and refunds its P&L', () => {
  const market = {
    ...multi,
    shouldAnswersSumToOne: false,
    isResolved: true,
    resolutionTime: 6000,
    answers: [
      { ...answers[0], resolution: 'CANCEL', resolutionTime: 3000 },
      { ...answers[1], resolution: 'YES', resolutionTime: 6000 },
    ],
  }
  const p = makePlan(
    tape(market, [bet(1, { answerId: 'x', probAfter: 0.6 })]),
    20,
    false,
    { trader: 'u1' }
  )
  const [before, after] = chartEvents(p, [
    note(1, 2000, 'x'),
    note(2, 4000, 'x'),
  ])
  const profit = spotlightProfit(p, 'u1')
  assert.equal(before.price, 0.6)
  assert.equal(profit.at(before.cursor)?.profit, 2)
  assert.equal(after.price, undefined)
  assert.equal(profit.at(after.cursor)?.profit, 0)
  assert.equal(profit.at(p.end)?.profit, 0)
})

test('spotlight converts only displayed stock shares and labels both sides', () => {
  const stock = { ...m, outcomeType: 'STONK' }
  assert.equal(positionLabel(stock, 183.333), '0.04 LONG shares')
  assert.equal(positionLabel(stock, -183.333), '0.04 SHORT shares')
  assert.equal(positionLabel(stock, 91.666), '0.02 LONG shares')
  assert.equal(positionLabel(m, -183.333), '183 NO shares')
})

test('a late grant does not compress actual trades when a holder has switched', () => {
  const rows = [
    bet(1, { userId: 'a', answerId: 'x', shares: 20 }),
    bet(2, { userId: 'a', answerId: 'o', shares: 60 }),
    bet(3, {
      userId: 'a',
      answerId: 'z',
      shares: 60,
      amount: 0,
      isRedemption: true,
      probBefore: 0.2,
      probAfter: 0.2,
    }),
  ]
  const t = tape({ ...linkedAddition, resolutionTime: 3100 }, rows)
  for (const linger of [true, false]) {
    const a = makePlan(t, 20, false, { crowd: 'all', linger })
    const b = makePlan(t, 20, false, { crowd: 'none', linger })
    assert.ok(a.holders!.switches)
    assert.deepEqual(a.moments, b.moments)
    assert.ok(a.positionMoments.at(-1)! > a.moments.at(-1)!)
  }
})

test('two v2 listings without transfers preserve the first split before and after the next listing', () => {
  const initial = Object.fromEntries(
    ['x', 'y', 'o'].map((id, i) => [
      id,
      { pool: { YES: 500, NO: 500 }, p: [0.5, 0.2, 0.3][i] },
    ])
  )
  const first = addAnswerToCpmmMulti2Pools(initial, 'o', 'z', 25).pools!
  const last = addAnswerToCpmmMulti2Pools(first, 'o', 'w', 25).pools!
  const market = {
    ...linkedAddition,
    answers: [
      ...linkedAddition.answers,
      { id: 'w', text: 'w', isOther: false, createdTime: 4000 },
    ].map((a) => ({ ...a, ...last[a.id] })),
  }
  const p = makePlan(
    tape(market, [
      bet(1, { answerId: 'x', probBefore: 0.4, probAfter: 0.5 }),
      repricing(2, 'y', 1000, 0.25, 0.2),
      repricing(3, 'o', 1000, 0.35, 0.3),
    ]),
    20
  )
  for (const [time, expected] of [
    [3000, 0.15],
    [4000, 0.075],
  ]) {
    const [marker] = chartEvents(p, [note(1, time, 'o')])
    for (const board of [
      marker.board!,
      p.board!.find((b) => b.time === time)!,
    ]) {
      assert.ok(
        Math.abs(board.rows.reduce((sum, r) => sum + r.price!, 0) - 1) < 1e-9
      )
      assert.ok(
        Math.abs(board.rows.find((r) => r.answer.id === 'z')!.price! - 0.15) <
          1e-9
      )
      assert.ok(
        Math.abs(
          board.rows.find((r) => r.answer.id === 'o')!.price! - expected
        ) < 1e-9
      )
    }
  }
})

test('a v1 listing before the first fill is absent at open and starts at its tradable price', () => {
  const market = { ...linkedAddition, mechanism: 'cpmm-multi-1' }
  const initial = 0.1222282543
  const rows = [
    ...['x', 'y', 'o', 'z'].map((id, i) =>
      repricing(
        i + 1,
        id,
        3010,
        i === 3 ? 1 / 6 : 1 / 3,
        i === 3 ? initial : (1 - initial) / 3
      )
    ),
    bet(5, {
      createdTime: 4000,
      answerId: 'z',
      probBefore: initial,
      probAfter: 0.2,
    }),
  ]
  const p = makePlan(tape(market, rows), 20)
  assert.equal(p.board![0].time, 1)
  assert.deepEqual(
    p.board![0].rows.map((r) => r.price),
    [1 / 3, 1 / 3, 1 / 3]
  )
  const listing = p.board!.find((b) => b.time === 3000)!
  assert.equal(listing.rows.find((r) => r.answer.id === 'z')?.price, initial)
  const trails = answerTrails(
    p.tape.book!,
    p.tape.trades,
    p.moments,
    p.start,
    p.marketEnd!,
    true
  )
  assert.deepEqual(trails.get('z')![0], [listing.at, initial])
  const single = makePlan(tape(market, rows, market.answers[3]), 20)
  assert.equal(single.tape.open, initial)
  assert.deepEqual(
    single.path.filter(([x]) => x === 0),
    [[0, initial]]
  )
})

test('the closing board hold does not delay cancellation or marker times', () => {
  const market = {
    ...multi,
    shouldAnswersSumToOne: false,
    isResolved: true,
    resolutionTime: 6000,
    answers: [
      { ...answers[0], resolution: 'CANCEL', resolutionTime: 6000 },
      { ...answers[1], resolution: 'YES', resolutionTime: 5500 },
    ],
  }
  const p = makePlan(
    tape(market, [bet(1, { answerId: 'x', probBefore: 0.4, probAfter: 0.6 })]),
    20,
    false,
    { trader: 'u1' }
  )
  const canceled = p.board!.find((b) => b.time === 6000)!
  assert.ok(p.end > p.marketEnd!)
  assert.equal(chartEvents(p, [note(1, 6000, 'x')])[0].cursor, canceled.at)
  const profit = spotlightProfit(p, 'u1')
  assert.equal(profit.at(canceled.at - 0.01)?.profit, 2)
  assert.equal(profit.at(canceled.at)?.profit, 0)
})

test('the marker at a late grant follows the same clock as the crowd and board', () => {
  const market = {
    ...linkedAddition,
    resolutionTime: 6000,
    answers: linkedAddition.answers.map((a) =>
      a.id === 'z' ? { ...a, createdTime: 5000 } : a
    ),
  }
  const p = makePlan(
    tape(market, [
      ...['x', 'o', 'x', 'o'].map((answerId, i) =>
        bet(i + 1, {
          answerId,
          createdTime: 1000 + i * 10,
          userId: 'a',
          shares: i === 0 ? 20 : 40,
        })
      ),
      bet(5, {
        answerId: 'z',
        createdTime: 5010,
        userId: 'a',
        amount: 0,
        shares: 40,
        isRedemption: true,
        probBefore: 0.2,
        probAfter: 0.2,
      }),
    ]),
    20,
    false,
    { crowd: 'all' }
  )
  const [before, at] = chartEvents(p, [note(1, 4999, 'o'), note(2, 5000, 'z')])
  assert.ok(before.cursor < p.positionMoments.at(-1)!)
  assert.equal(at.cursor, p.positionMoments.at(-1))
  assert.equal(at.cursor, p.board!.find((b) => b.time === 5000)!.at)
})

test('before the first paid fill, v2 additions split the original Other price only at listing', () => {
  for (const twice of [false, true]) {
    const market = {
      ...linkedAddition,
      resolutionTime: 6000,
      answers: twice
        ? [
            ...linkedAddition.answers,
            { id: 'w', text: 'w', isOther: false, createdTime: 4000 },
          ]
        : linkedAddition.answers,
    }
    const rows = [
      bet(1, {
        createdTime: 5000,
        answerId: 'x',
        probBefore: 0.5,
        probAfter: 0.56,
      }),
      repricing(2, 'y', 5000, 0.2, 0.18),
      repricing(3, 'o', 5000, twice ? 0.075 : 0.15, twice ? 0.065 : 0.13),
      repricing(4, 'z', 5000, 0.15, 0.13),
      ...(twice ? [repricing(5, 'w', 5000, 0.075, 0.065)] : []),
    ]
    const delayed = {
      ...market,
      answers: market.answers.map((a) =>
        a.createdTime === 1 ? { ...a, createdTime: 100 } : a
      ),
    }
    assert.equal(tape(delayed, rows).book!.opening.get('o'), 0.3)
    const p = makePlan(tape(market, rows), 20)
    const [before, at, last] = chartEvents(p, [
      note(1, 2999, 'o'),
      note(2, 3000, 'o'),
      note(3, 4000, 'o'),
    ])
    assert.equal(before.price, 0.3)
    assert.equal(at.price, 0.15)
    assert.equal(last.price, twice ? 0.075 : 0.15)
    for (const board of [p.board![0], before.board!, at.board!, last.board!]) {
      assert.ok(
        Math.abs(board.rows.reduce((sum, r) => sum + r.price!, 0) - 1) < 1e-8
      )
    }
    const single = tape(
      market,
      rows.map((b) =>
        b.answerId === 'o'
          ? { ...b, amount: 10, shares: 20, isRedemption: false }
          : b
      ),
      market.answers[2]
    )
    assert.equal(single.open, 0.3)
  }
})

test('dense repeat crossings keep the final transfer and its holder animation on the marker clock', () => {
  const market = {
    ...linkedAddition,
    resolutionTime: 6000,
    answers: linkedAddition.answers.map((a) =>
      a.id === 'z' ? { ...a, createdTime: 5800 } : a
    ),
  }
  const rows = [
    ...Array.from({ length: 150 }, (_, i) =>
      bet(i + 1, {
        answerId: i % 2 ? 'o' : 'x',
        createdTime: 1000 + 10 * i,
        userId: 'a',
        shares: i ? 40 : 20,
      })
    ),
    bet(151, {
      answerId: 'z',
      createdTime: 5810,
      userId: 'a',
      amount: 0,
      shares: 3100,
      isRedemption: true,
      probBefore: 0.2,
      probAfter: 0.2,
    }),
  ]
  const p = makePlan(tape(market, rows), 20, false, { crowd: 'all' })
  const [before, at] = chartEvents(p, [note(1, 5799, 'o'), note(2, 5800, 'z')])
  assert.ok(before.cursor < p.positionMoments.at(-1)!)
  assert.equal(at.cursor, p.positionMoments.at(-1))
  assert.equal(at.cursor, p.board!.find((b) => b.time === 5800)!.at)
  assert.equal(p.holders!.people[0].moves.at(-1)?.at, at.cursor)
})

test('crowd titles and Spotlight share the same market-specific side labels', () => {
  for (const [outcomeType, positive, negative] of [
    ['STONK', 'LONG', 'SHORT'],
    ['PSEUDO_NUMERIC', 'HIGHER', 'LOWER'],
    ['BINARY', 'YES', 'NO'],
    ['MULTIPLE_CHOICE', 'YES', 'NO'],
  ] as const) {
    const market = { ...m, outcomeType }
    assert.equal(sideLabel(market, true), positive)
    assert.equal(sideLabel(market, false), negative)
    assert.ok(positionLabel(market, 183).includes(' ' + positive + ' '))
    assert.ok(positionLabel(market, -183).includes(' ' + negative + ' '))
  }
})
