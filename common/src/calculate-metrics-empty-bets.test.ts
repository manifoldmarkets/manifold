import { groupBy, omit, omitBy, sortBy } from 'lodash'
import { Bet } from './bet'
import {
  calculateMetricsByContractAndAnswer,
  isEmptyMetric,
} from './calculate-metrics'
import { Contract } from './contract'
import { ContractMetric } from './contract-metric'
import { DAY_MS } from './util/time'

// update-user-metric-periods (the API's daily-profit numbers and the nightly
// period job) recomputes a user's metrics from their bets. Its query skips
// rows with zero amount and zero shares, i.e. limit orders that never filled,
// which are ~90% of a market-making bot's rows. These tests pin what makes
// that safe: such rows change no metric except lastBetTime, which that job
// does not write and the daily-profit view does not read.

const NOW = Date.parse('2026-11-30T02:00:00.000Z')
const USER = 'user'

// Deterministic so a failure reproduces.
const makeRng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296
  return seed / 4294967296
}

const probChanges = (day: number, week: number, month: number) => ({
  day,
  week,
  month,
})

const binary = (id: string) =>
  ({
    id,
    slug: id,
    token: 'MANA',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    pool: { YES: 300, NO: 200 },
    p: 0.5,
    prob: 0.4,
    probChanges: probChanges(0.05, -0.1, 0.2),
  } as unknown as Contract)

const multi = (id: string, mechanism: 'cpmm-multi-1' | 'cpmm-multi-2') =>
  ({
    id,
    slug: id,
    token: 'MANA',
    mechanism,
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    answers: [
      {
        id: `${id}-a1`,
        contractId: id,
        prob: 0.3,
        probChanges: probChanges(0.02, -0.05, 0.1),
      },
      {
        id: `${id}-a2`,
        contractId: id,
        prob: 0.35,
        probChanges: probChanges(-0.04, 0.08, -0.12),
      },
      {
        id: `${id}-a3`,
        contractId: id,
        prob: 0.15,
        probChanges: probChanges(0.03, -0.01, 0.05),
      },
      // The user only ever placed limit orders here that never filled.
      {
        id: `${id}-only-empty`,
        contractId: id,
        prob: 0.2,
        probChanges: probChanges(0.01, 0.03, -0.02),
      },
    ],
  } as unknown as Contract)

type Row = Pick<
  Bet,
  | 'id'
  | 'userId'
  | 'contractId'
  | 'answerId'
  | 'amount'
  | 'shares'
  | 'outcome'
  | 'createdTime'
  | 'isRedemption'
  | 'loanAmount'
>

const isEmptyRow = (b: Row) => b.amount === 0 && b.shares === 0

const makeRows = (
  seed: number,
  contract: Contract,
  count: number,
  emptyShare: number
): Row[] => {
  const rng = makeRng(seed)
  const isMulti = 'answers' in contract
  const fillableAnswerIds = isMulti
    ? contract.answers
        .map((a) => a.id)
        .filter((id) => !id.endsWith('-only-empty'))
    : [undefined]
  const rows: Row[] = []
  const push = (row: Omit<Row, 'id' | 'userId' | 'contractId'>) =>
    rows.push({
      id: `${contract.id}-${rows.length}`,
      userId: USER,
      contractId: contract.id,
      ...row,
    })

  for (let i = 0; i < count; i++) {
    // Spread over 40 days so every period has bets on both sides of its start.
    const createdTime = Math.floor(NOW - 1000 - rng() * 40 * DAY_MS)
    const answerId =
      fillableAnswerIds[Math.floor(rng() * fillableAnswerIds.length)]
    const outcome = rng() < 0.5 ? 'YES' : 'NO'
    const r = rng()
    if (r < emptyShare) {
      push({
        answerId,
        outcome,
        createdTime,
        amount: 0,
        shares: 0,
        isRedemption: rng() < 0.2,
        loanAmount: 0,
      })
    } else if (r < emptyShare + (1 - emptyShare) * 0.6) {
      const amount = 1 + rng() * 100
      push({
        answerId,
        outcome,
        createdTime,
        amount,
        shares: amount / (0.05 + rng() * 0.9),
        isRedemption: false,
        loanAmount: rng() < 0.1 ? amount * 0.05 : 0,
      })
    } else if (isMulti || r < emptyShare + (1 - emptyShare) * 0.9) {
      push({
        answerId,
        outcome,
        createdTime,
        amount: -rng() * 50,
        shares: -rng() * 60,
        isRedemption: false,
        loanAmount: 0,
      })
    } else {
      // The query excludes multiple choice redemptions, so only binary has them.
      const shares = -rng() * 20
      push({
        answerId,
        outcome,
        createdTime,
        amount: shares,
        shares,
        isRedemption: true,
        loanAmount: 0,
      })
    }
  }

  // Edge rows: an unfilled order is the latest row; one shares a timestamp
  // with a fill; and a multiple choice answer has only unfilled orders,
  // including the contract's earliest row (so it would be the first answer
  // group). An outcome held only as unfilled orders is the `young` case below.
  const latest = sortBy(rows, (b) => -b.createdTime)[0]
  const edge = (answerId: string | undefined, createdTime: number) =>
    push({
      answerId,
      outcome: 'NO',
      createdTime,
      amount: 0,
      shares: 0,
      isRedemption: false,
      loanAmount: 0,
    })
  edge(fillableAnswerIds[0], NOW - 10)
  edge(latest.answerId, latest.createdTime)
  if (isMulti) {
    const onlyEmpty = contract.answers.find((a) =>
      a.id.endsWith('-only-empty')
    )!.id
    edge(onlyEmpty, NOW - 45 * DAY_MS)
    edge(onlyEmpty, NOW - 2 * 60 * 60 * 1000)
  }

  // The query's caller sorts by createdTime before grouping; keep that.
  return sortBy(rows, (b) => b.createdTime)
}

const compute = (contracts: Contract[], rows: Row[]) =>
  calculateMetricsByContractAndAnswer(
    groupBy(rows as Bet[], (b) => b.contractId),
    Object.fromEntries(contracts.map((c) => [c.id, c])),
    USER,
    []
  )

// What an unfilled order can still move, none of which the job writes or the
// daily-profit view reads:
// - lastBetTime;
// - an outcome key holding 0 shares in totalShares (readers treat a missing
//   key as 0);
// - maxSharesOutcome unless one outcome alone holds the most positive shares:
//   the unfilled order's outcome, at 0 shares, could beat a negative holding
//   (seen on prod for multiple choice answers, whose redemptions this query
//   leaves out), and it can come first in an exact tie, which maxBy breaks by
//   key order.
const maxSharesLeader = (m: ContractMetric) => {
  const positive = Object.values(m.totalShares).filter((shares) => shares > 0)
  const top = Math.max(...positive)
  return positive.filter((shares) => shares === top).length === 1
    ? m.maxSharesOutcome
    : 'no single positive leader'
}
const comparable = (m: ContractMetric) => ({
  ...omit(m, 'lastBetTime'),
  totalShares: omitBy(m.totalShares, (shares) => shares === 0),
  maxSharesOutcome: maxSharesLeader(m),
})

const byKey = (metrics: ContractMetric[]) =>
  sortBy(metrics, (m) => `${m.contractId}:${m.answerId}`)

// Numbers must match to 1e-9 relative. Dropping rows can change which answer
// is seen first, and so the order the multiple choice totals are summed in,
// which moves the last bits of a float; nothing more.
const differences = (a: unknown, b: unknown, path = ''): string[] => {
  if (typeof a === 'number' && typeof b === 'number') {
    const scale = Math.max(1, Math.abs(a), Math.abs(b))
    return Math.abs(a - b) <= 1e-9 * scale ? [] : [`${path}: ${a} vs ${b}`]
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].flatMap((k) =>
      differences(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
        `${path}.${k}`
      )
    )
  }
  return Object.is(a, b) ? [] : [`${path}: ${String(a)} vs ${String(b)}`]
}

describe('update-user-metric-periods: skipping unfilled orders', () => {
  beforeAll(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW)
  })
  afterAll(() => {
    jest.restoreAllMocks()
  })

  const contracts = [
    binary('binary'),
    multi('multi-1', 'cpmm-multi-1'),
    multi('multi-2', 'cpmm-multi-2'),
  ]

  it.each([
    { seed: 1, emptyShare: 0.9 },
    { seed: 2, emptyShare: 0.5 },
    { seed: 3, emptyShare: 0.1 },
  ])(
    'gives the same metrics without them (seed $seed, $emptyShare unfilled)',
    ({ seed, emptyShare }) => {
      const rows = contracts.flatMap((c, i) =>
        makeRows(seed * 10 + i, c, 3000, emptyShare)
      )
      const filled = rows.filter((b) => !isEmptyRow(b))
      expect(rows.length - filled.length).toBeGreaterThan(0)

      const all = byKey(compute(contracts, rows))
      const skipped = byKey(compute(contracts, filled))

      // An answer the user never got a fill on yields an all-zero metric from
      // the full rows and none at all once they're skipped. Nothing else may
      // disappear.
      const skippedKeys = new Set(
        skipped.map((m) => `${m.contractId}:${m.answerId}`)
      )
      const dropped = all.filter(
        (m) => !skippedKeys.has(`${m.contractId}:${m.answerId}`)
      )
      expect(dropped.map((m) => m.answerId)).toEqual([
        'multi-1-only-empty',
        'multi-2-only-empty',
      ])
      expect(dropped.every(isEmptyMetric)).toBe(true)

      const kept = all.filter((m) =>
        skippedKeys.has(`${m.contractId}:${m.answerId}`)
      )
      expect(
        differences(kept.map(comparable), skipped.map(comparable))
      ).toEqual([])

      // Sanity: the fixtures produce real positions and period profits
      // (binary, plus 3 answers and a total for each multiple choice market).
      expect(skipped.length).toBe(1 + 2 * 4)
      expect(
        skipped.filter((m) => Math.abs(m.from?.day.profit ?? 0) > 0.01).length
      ).toBeGreaterThan(3)
    }
  )

  it('names the real outcome for a negative holding, not an unfilled one', () => {
    const contract = multi('short', 'cpmm-multi-2')
    const answerId = 'short-a1'
    const row = (
      id: string,
      outcome: 'YES' | 'NO',
      amount: number,
      shares: number,
      createdTime: number
    ): Row => ({
      id,
      userId: USER,
      contractId: contract.id,
      answerId,
      outcome,
      amount,
      shares,
      createdTime,
      isRedemption: false,
      loanAmount: 0,
    })
    // Sold more YES than this query sees bought (the buys came back through
    // redemptions it leaves out), then left a NO order that never filled.
    const filled = [
      row('buy', 'YES', 10, 20, NOW - 3 * DAY_MS),
      row('sell', 'YES', -30, -64.1, NOW - 2 * DAY_MS),
    ]
    const rows = [...filled, row('unfilled', 'NO', 0, 0, NOW - DAY_MS)]
    const [all] = compute([contract], rows)
    const [skipped] = compute([contract], filled)
    expect(all.maxSharesOutcome).toBe('NO')
    expect(skipped.maxSharesOutcome).toBe('YES')
    expect(skipped.totalShares.YES).toBeCloseTo(-44.1)
    expect(differences(comparable(all), comparable(skipped))).toEqual([])
  })

  it('gives the same metrics for young, one-sided, tied and resolved positions', () => {
    const HOUR = 60 * 60 * 1000
    const binaryWith = (id: string, extra: Record<string, unknown>) =>
      ({ ...binary(id), ...extra } as unknown as Contract)
    const row = (
      contractId: string,
      id: string,
      outcome: 'YES' | 'NO',
      amount: number,
      shares: number,
      createdTime: number
    ): Row => ({
      id: `${contractId}-${id}`,
      userId: USER,
      contractId,
      answerId: undefined,
      outcome,
      amount,
      shares,
      createdTime,
      isRedemption: false,
      loanAmount: 0,
    })

    // First fill inside the day: without the unfilled orders nothing comes
    // before any period start. YES fills only, so NO exists only as an
    // unfilled order.
    const young = binaryWith('young', {})
    const youngRows = [
      row('young', 'u1', 'NO', 0, 0, NOW - 40 * DAY_MS),
      row('young', 'u2', 'NO', 0, 0, NOW - 3 * DAY_MS),
      row('young', 'b1', 'YES', 20, 45, NOW - 6 * HOUR),
      row('young', 'b2', 'YES', 15, 30, NOW - 3 * HOUR),
      row('young', 'u3', 'NO', 0, 0, NOW - HOUR),
    ]
    // An exact YES/NO tie, with an unfilled NO order as the first row.
    const tie = binaryWith('tie', {})
    const tieRows = [
      row('tie', 'u1', 'NO', 0, 0, NOW - 5 * DAY_MS),
      row('tie', 'yes', 'YES', 10, 25, NOW - 4 * DAY_MS),
      row('tie', 'no', 'NO', 10, 25, NOW - 3 * DAY_MS),
    ]
    const resolvedAt = { resolutionTime: NOW - HOUR }
    const baseMulti = multi('resolved-multi', 'cpmm-multi-2') as unknown as {
      answers: Record<string, unknown>[]
    }
    const resolvedMulti = {
      ...baseMulti,
      answers: baseMulti.answers.map((a) =>
        String(a.id).endsWith('-a1')
          ? { ...a, ...resolvedAt, resolution: 'NO' }
          : String(a.id).endsWith('-a2')
          ? {
              ...a,
              ...resolvedAt,
              resolution: 'MKT',
              resolutionProbability: 0.3,
            }
          : a
      ),
    }
    const resolved = [
      binaryWith('resolved-yes', { ...resolvedAt, resolution: 'YES' }),
      binaryWith('resolved-mkt', {
        ...resolvedAt,
        resolution: 'MKT',
        resolutionProbability: 0.7,
      }),
      binaryWith('resolved-cancel', { ...resolvedAt, resolution: 'CANCEL' }),
      resolvedMulti as unknown as Contract,
    ]

    const contracts = [young, tie, ...resolved]
    const rows = sortBy(
      [
        ...youngRows,
        ...tieRows,
        ...resolved.flatMap((c, i) => makeRows(20 + i, c, 500, 0.9)),
      ],
      (b) => b.createdTime
    )
    const filled = rows.filter((b) => !isEmptyRow(b))
    const all = byKey(compute(contracts, rows))
    const skipped = byKey(compute(contracts, filled))

    const skippedKeys = new Set(
      skipped.map((m) => `${m.contractId}:${m.answerId}`)
    )
    const dropped = all.filter(
      (m) => !skippedKeys.has(`${m.contractId}:${m.answerId}`)
    )
    expect(dropped.map((m) => m.answerId)).toEqual([
      'resolved-multi-only-empty',
    ])
    expect(dropped.every(isEmptyMetric)).toBe(true)
    const kept = all.filter((m) =>
      skippedKeys.has(`${m.contractId}:${m.answerId}`)
    )
    expect(differences(kept.map(comparable), skipped.map(comparable))).toEqual(
      []
    )

    // The fixtures reach the cases they're for.
    const find = (metrics: ContractMetric[], contractId: string) =>
      metrics.find((m) => m.contractId === contractId)!
    expect(find(skipped, 'young').from?.day.profit).not.toBeCloseTo(0)
    expect(find(all, 'young').totalShares.NO).toBe(0)
    expect(find(skipped, 'young').totalShares.NO).toBeUndefined()
    expect(find(all, 'tie').maxSharesOutcome).toBe('NO')
    expect(find(skipped, 'tie').maxSharesOutcome).toBe('YES')
  })

  it('only differs in lastBetTime when the latest row is an unfilled order', () => {
    const rows = makeRows(7, binary('binary'), 200, 0.9)
    const filled = rows.filter((b) => !isEmptyRow(b))
    const [all] = compute([binary('binary')], rows)
    const [skipped] = compute([binary('binary')], filled)
    expect(all.lastBetTime).toBe(NOW - 10)
    expect(skipped.lastBetTime).toBeLessThan(NOW - 10)
  })
})
