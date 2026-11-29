import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { Answer } from 'common/answer'
import { addCpmmLiquidity } from 'common/calculate-cpmm'
import { CPMMContract, CPMMMultiContract } from 'common/contract'
import { DRIZZLE_PRICE_WINDOW_MS } from 'common/liquidity-drizzle'
import {
  DrizzlePriceCheck,
  DrizzlePriceSnapshot,
  getAnswerDrizzleWaitReason,
  getDrizzleLossWaitReason,
  getDrizzlePriceSnapshot,
  getDrizzleWaitReason,
} from 'shared/drizzle-price-snapshot'
import { SupabaseDirectClient } from 'shared/supabase/init'

jest.setTimeout(60_000)

// The columns the price check reads.
const SCHEMA = `
create table contracts (id text primary key, data jsonb not null, mechanism text);
create table answers (
  id text primary key, contract_id text, pool_yes numeric, pool_no numeric,
  p numeric default 0.5 not null, resolution text,
  created_time timestamptz default now()
);
create table contract_bets (
  bet_id text primary key, contract_id text not null, answer_id text,
  created_time timestamptz not null, prob_before numeric, prob_after numeric,
  is_redemption boolean
);
`

const pgp = pgPromise()
let db: PGlite

// pg-promise formats the values as in production; PGlite runs the result.
const pg = {
  oneOrNone: async (sql: string, params: unknown) =>
    (await db.query(pgp.as.format(sql, params))).rows[0] ?? null,
} as unknown as SupabaseDirectClient

const SECOND = 1000
const MINUTE = 60 * SECOND
const WINDOW_SECONDS = DRIZZLE_PRICE_WINDOW_MS / 1000

let nextId = 0
const insertBet = (
  contractId: string,
  answerId: string | null,
  msAgo: number,
  probBefore: number | null,
  probAfter: number | null,
  opts: { isRedemption?: boolean; betId?: string } = {}
) =>
  db.query(
    pgp.as.format(
      `insert into contract_bets
        (bet_id, contract_id, answer_id, created_time, prob_before, prob_after,
         is_redemption)
      values ($1, $2, $3, now() - $4 * interval '1 millisecond', $5, $6, $7)`,
      [
        opts.betId ?? `bet-${++nextId}`,
        contractId,
        answerId,
        msAgo,
        probBefore,
        probAfter,
        opts.isRedemption ?? false,
      ]
    )
  )

// A pool of even weight priced at `prob`.
const poolAt = (prob: number) => ({
  pool: { YES: 1000 * (1 - prob), NO: 1000 * prob },
  p: 0.5,
})

// A binary market whose pool sits at `prob`.
const insertBinary = (id: string, prob: number) =>
  db.query(
    pgp.as.format(
      `insert into contracts (id, data, mechanism) values ($1, $2, 'cpmm-1')`,
      [id, { id, mechanism: 'cpmm-1', ...poolAt(prob) }]
    )
  )

const insertMulti = async (
  id: string,
  sumsToOne: boolean,
  answers: {
    id: string
    prob: number
    msAgo?: number
    resolution?: string
  }[],
  mechanism = 'cpmm-multi-2'
) => {
  await db.query(
    pgp.as.format(
      `insert into contracts (id, data, mechanism) values ($1, $2, $3)`,
      [
        id,
        { id, mechanism, shouldAnswersSumToOne: sumsToOne, answers: [] },
        mechanism,
      ]
    )
  )
  // One statement, so answers of the same age share a creation time, as the
  // answers a market opens with do (createAnswers stamps them together).
  const rows = answers.map((a) =>
    pgp.as.format(
      `($1, $2, $3, $4, 0.5, $5, now() - $6 * interval '1 millisecond')`,
      [
        a.id,
        id,
        1000 * (1 - a.prob),
        1000 * a.prob,
        a.resolution ?? null,
        a.msAgo ?? 2 * 24 * 60 * MINUTE,
      ]
    )
  )
  await db.query(
    `insert into answers
      (id, contract_id, pool_yes, pool_no, p, resolution, created_time)
    values ${rows.join(', ')}`
  )
}

const snapshotOf = async (id: string) => {
  const snapshot = await getDrizzlePriceSnapshot(pg, id)
  if (!snapshot) throw new Error('no snapshot')
  return snapshot
}

// Why 10 of liquidity would wait to go into a pool priced at `prob`, on
// the check a market's snapshot gave it.
const waitsAt = (check: DrizzlePriceCheck | undefined, prob: number) => {
  const before = poolAt(prob)
  const { newPool, newP } = addCpmmLiquidity(before.pool, before.p, 10)
  const after = { pool: { YES: newPool.YES, NO: newPool.NO }, p: newP }
  return getDrizzleLossWaitReason(
    { market: check, answers: {}, answerAddedInWindow: false },
    [{ before, after }],
    10
  )
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(SCHEMA)
})
afterAll(async () => {
  await db.close()
})

describe('the price check the drizzle reads', () => {
  it('is undefined for a market that is not there', async () => {
    expect(await getDrizzlePriceSnapshot(pg, 'nope')).toBeUndefined()
  })

  it('checks a quiet binary market against its own price', async () => {
    await insertBinary('quiet', 0.37)
    // A move before the window doesn't count.
    await insertBet('quiet', null, 20 * MINUTE, 0.9, 0.37)
    const { market, answers, answerAddedInWindow } = await snapshotOf('quiet')
    expect(market?.probNow).toBeCloseTo(0.37, 12)
    expect(market?.timeWeightedProb).toBeCloseTo(0.37, 12)
    expect(market?.unbroken).toBe(true)
    expect(market?.referenceProbs).toEqual([market?.probNow])
    expect(waitsAt(market, 0.37)).toBeUndefined()
    expect(answers).toEqual({})
    expect(answerAddedInWindow).toBe(false)
  })

  it('weights each price in the window by how long it stood', async () => {
    // 50% until 10 minutes ago, 55% until 4 minutes ago, 60% since. The
    // window opened at the price before its first move.
    await insertBinary('moved', 0.6)
    await insertBet('moved', null, 10 * MINUTE, 0.5, 0.55)
    await insertBet('moved', null, 4 * MINUTE, 0.55, 0.6)
    const { market } = await snapshotOf('moved')
    const expected = (0.5 * 300 + 0.55 * 360 + 0.6 * 240) / WINDOW_SECONDS
    expect(market?.probNow).toBeCloseTo(0.6, 12)
    expect(market?.timeWeightedProb).toBeCloseTo(expected, 3)
    expect(market?.unbroken).toBe(true)
    expect(market?.referenceProbs).toEqual([market?.timeWeightedProb])
    // 60% against an average of 54.7% is 0.22 apart in log-odds: not yet.
    expect(waitsAt(market, 0.6)).toMatch(/have not settled/)

    // The same two moves, each three minutes earlier.
    await insertBinary('moved-earlier', 0.6)
    await insertBet('moved-earlier', null, 13 * MINUTE, 0.5, 0.55)
    await insertBet('moved-earlier', null, 7 * MINUTE, 0.55, 0.6)
    const earlier = (await snapshotOf('moved-earlier')).market
    expect(earlier?.timeWeightedProb).toBeCloseTo(
      (0.5 * 120 + 0.55 * 360 + 0.6 * 420) / WINDOW_SECONDS,
      3
    )
    expect(waitsAt(earlier, 0.6)).toBeUndefined()
  })

  it('makes a price that has just moved far wait, until it has held', async () => {
    await insertBinary('jumped', 0.9)
    await insertBet('jumped', null, 1 * MINUTE, 0.5, 0.9)
    const fresh = (await snapshotOf('jumped')).market
    expect(fresh?.timeWeightedProb).toBeCloseTo((0.5 * 840 + 0.9 * 60) / 900, 2)
    expect(waitsAt(fresh, 0.9)).toMatch(/have not settled/)

    // The same move, 14 minutes and 50 seconds old.
    await insertBinary('held', 0.9)
    await insertBet('held', null, 14 * MINUTE + 50 * SECOND, 0.5, 0.9)
    expect(waitsAt((await snapshotOf('held')).market, 0.9)).toBeUndefined()
  })

  it('leaves out rows that moved no price, whatever price they carry', async () => {
    // A redemption pair and a resting order, stamped with old prices.
    await insertBinary('stale', 0.4)
    await insertBet('stale', null, 30 * SECOND, 0.95, 0.95, {
      isRedemption: true,
    })
    await insertBet('stale', null, 20 * SECOND, 0.05, 0.05)
    await insertBet('stale', null, 10 * SECOND, null, null)
    const { market } = await snapshotOf('stale')
    expect(market?.timeWeightedProb).toBeCloseTo(0.4, 12)
    expect(market?.referenceProbs).toEqual([market?.probNow])
  })

  it("reads a linked market's other answers from the trade's redemption legs", async () => {
    // A buy of `a` two minutes ago: its own row, and a leg on each other
    // answer, recorded as a redemption with the real move.
    await insertMulti('linked', true, [
      { id: 'la', prob: 0.7 },
      { id: 'lb', prob: 0.18 },
      { id: 'lc', prob: 0.12 },
    ])
    // The legs of one trade carry one time.
    await db.query(
      `insert into contract_bets
        (bet_id, contract_id, answer_id, created_time, prob_before, prob_after,
         is_redemption)
      select id, 'linked', answer, now() - interval '2 minutes', before, after,
        redemption
      from (values
        ('leg-a', 'la', 0.5, 0.7, false),
        ('leg-b', 'lb', 0.3, 0.18, true),
        ('leg-c', 'lc', 0.2, 0.12, true)
      ) as v(id, answer, before, after, redemption)`
    )
    const { market, answers } = await snapshotOf('linked')
    expect(market).toBeUndefined()
    const expected = (before: number, now: number) =>
      (before * 780 + now * 120) / WINDOW_SECONDS
    expect(answers.la.timeWeightedProb).toBeCloseTo(expected(0.5, 0.7), 2)
    expect(answers.lb.timeWeightedProb).toBeCloseTo(expected(0.3, 0.18), 2)
    expect(answers.lc.timeWeightedProb).toBeCloseTo(expected(0.2, 0.12), 2)
    for (const check of Object.values(answers)) {
      expect(check.unbroken).toBe(true)
      expect(check.referenceProbs).toEqual([check.timeWeightedProb])
    }
    // The averages of prices that sum to one sum to one.
    expect(
      answers.la.timeWeightedProb +
        answers.lb.timeWeightedProb +
        answers.lc.timeWeightedProb
    ).toBeCloseTo(1, 9)
  })

  it('checks each answer on its own moves, and leaves resolved answers out', async () => {
    await insertMulti('independent', false, [
      { id: 'ia', prob: 0.5 },
      { id: 'ib', prob: 0.8 },
      { id: 'ic', prob: 0.3, resolution: 'NO' },
    ])
    await insertBet('independent', 'ib', 30 * SECOND, 0.4, 0.8)
    const { answers } = await snapshotOf('independent')
    expect(Object.keys(answers).sort()).toEqual(['ia', 'ib'])
    expect(answers.ia.referenceProbs).toEqual([answers.ia.probNow])
    expect(answers.ib.referenceProbs[0]).toBeCloseTo(
      (0.4 * 870 + 0.8 * 30) / WINDOW_SECONDS,
      2
    )
  })

  it('orders moves made at the same instant by their ids, and stays finite', async () => {
    await insertBinary('ties', 0.7)
    await db.query(
      `insert into contract_bets
        (bet_id, contract_id, answer_id, created_time, prob_before, prob_after)
      select id, 'ties', null, t, before, after from (values
        ('tie-1', now() - interval '5 minutes', 0.5, 0.6),
        ('tie-2', now() - interval '5 minutes', 0.6, 0.7)
      ) as v(id, t, before, after)`
    )
    const { market } = await snapshotOf('ties')
    // 50% for 10 minutes; the second move's price stood for no time.
    expect(market?.timeWeightedProb).toBeCloseTo(
      (0.5 * 600 + 0.7 * 300) / WINDOW_SECONDS,
      3
    )
    expect(market?.unbroken).toBe(true)
  })

  it('goes by every price in the window when the moves do not join up', async () => {
    // The price stood at 50%. Two seconds ago, at one instant, a bet took it
    // to 99% and another brought it back; a second ago a third took it to
    // 99% again. The ids put the bet that brought it back first, so the
    // long stretch before them reads as 99%.
    await insertBinary('crossed', 0.99)
    await db.query(
      `insert into contract_bets
        (bet_id, contract_id, answer_id, created_time, prob_before, prob_after)
      select id, 'crossed', null, t, before, after from (values
        ('cross-1', now() - interval '2 seconds', 0.99, 0.5),
        ('cross-2', now() - interval '2 seconds', 0.5, 0.99)
      ) as v(id, t, before, after)`
    )
    await insertBet('crossed', null, SECOND, 0.5, 0.99)
    const crossed = (await snapshotOf('crossed')).market
    expect(crossed?.timeWeightedProb).toBeGreaterThan(0.98)
    expect(crossed?.unbroken).toBe(false)
    expect(crossed?.referenceProbs).toEqual([0.5, 0.99])
    expect(waitsAt(crossed, 0.99)).toMatch(/have not settled/)
    // The average alone would have let it in.
    expect(
      waitsAt(
        crossed && { ...crossed, referenceProbs: [crossed.timeWeightedProb] },
        0.99
      )
    ).toBeUndefined()

    // A price the last bet did not leave: something else changed it.
    await insertBinary('shifted', 0.5)
    await insertBet('shifted', null, 5 * MINUTE, 0.4, 0.45)
    const shifted = (await snapshotOf('shifted')).market
    expect(shifted?.unbroken).toBe(false)
    expect(shifted?.referenceProbs).toEqual([0.4, 0.45])
    expect(waitsAt(shifted, 0.5)).toMatch(/have not settled/)

    // Moves that do not join up, among prices that are all close.
    await insertBinary('calm', 0.53)
    await insertBet('calm', null, 10 * MINUTE, 0.5, 0.52)
    await insertBet('calm', null, 5 * MINUTE, 0.51, 0.53)
    const calm = (await snapshotOf('calm')).market
    expect(calm?.unbroken).toBe(false)
    expect(calm?.referenceProbs).toEqual([0.5, 0.53])
    expect(waitsAt(calm, 0.53)).toBeUndefined()
  })

  it('counts a move stamped ahead of the database clock as only just made', async () => {
    await insertBinary('ahead', 0.52)
    await insertBet('ahead', null, -5 * SECOND, 0.5, 0.52)
    const { market } = await snapshotOf('ahead')
    expect(market?.timeWeightedProb).toBeCloseTo(0.5, 6)
    expect(market?.unbroken).toBe(true)
  })

  it('says when an answer was added to a linked market inside the window', async () => {
    // Opened two days ago; `nd` added five minutes ago.
    await insertMulti('grew', true, [
      { id: 'na', prob: 0.5 },
      { id: 'nb', prob: 0.3 },
      { id: 'nd', prob: 0.2, msAgo: 5 * MINUTE },
    ])
    expect((await snapshotOf('grew')).answerAddedInWindow).toBe(true)

    // Added before the window: its move is history.
    await insertMulti('grew-earlier', true, [
      { id: 'ea', prob: 0.5 },
      { id: 'eb', prob: 0.3 },
      { id: 'ed', prob: 0.2, msAgo: 20 * MINUTE },
    ])
    expect((await snapshotOf('grew-earlier')).answerAddedInWindow).toBe(false)

    // A market that opened a minute ago: its answers came with it.
    await insertMulti('new', true, [
      { id: 'xa', prob: 0.6, msAgo: MINUTE },
      { id: 'xb', prob: 0.4, msAgo: MINUTE },
    ])
    expect((await snapshotOf('new')).answerAddedInWindow).toBe(false)

    // Independent answers don't re-price each other.
    await insertMulti('grew-independent', false, [
      { id: 'ga', prob: 0.5 },
      { id: 'gd', prob: 0.2, msAgo: 5 * MINUTE },
    ])
    expect((await snapshotOf('grew-independent')).answerAddedInWindow).toBe(
      false
    )
  })
})

describe('whether the drizzle waits', () => {
  // A check that found the price at `prob` all through the window.
  const at = (prob: number): DrizzlePriceCheck => ({
    probNow: prob,
    timeWeightedProb: prob,
    unbroken: true,
    referenceProbs: [prob],
  })
  const binary = (prob: number) =>
    ({ mechanism: 'cpmm-1', ...poolAt(prob) } as unknown as CPMMContract)
  const answer = (id: string, resolution?: string) =>
    ({ id, resolution } as unknown as Answer)
  const multi = (sumsToOne: boolean, answers: Answer[]) =>
    ({
      mechanism: 'cpmm-multi-2',
      shouldAnswersSumToOne: sumsToOne,
      answers,
    } as unknown as CPMMMultiContract)
  const snapshot = (
    over: Partial<DrizzlePriceSnapshot>
  ): DrizzlePriceSnapshot => ({
    answers: {},
    answerAddedInWindow: false,
    ...over,
  })
  // A pool priced at `prob` and the pool with `amount` added.
  const deepened = (prob: number, amount: number) => {
    const before = poolAt(prob)
    const { newPool, newP } = addCpmmLiquidity(before.pool, before.p, amount)
    return {
      before,
      after: { pool: { YES: newPool.YES, NO: newPool.NO }, p: newP },
    }
  }

  it('needs a check of every pool the liquidity would go into', () => {
    expect(
      getDrizzleWaitReason(snapshot({ market: at(0.4) }), binary(0.4))
    ).toBeUndefined()
    expect(getDrizzleWaitReason(undefined, binary(0.4))).toBe('no price check')
    expect(getDrizzleWaitReason(snapshot({}), binary(0.4))).toMatch(
      /has not seen/
    )

    const answers = [answer('a'), answer('b'), answer('c', 'NO')]
    const checks = { a: at(0.5), b: at(0.3) }
    expect(
      getDrizzleWaitReason(snapshot({ answers: checks }), multi(true, answers))
    ).toBeUndefined()
    // An answer the check never saw: listed since.
    expect(
      getDrizzleWaitReason(
        snapshot({ answers: checks }),
        multi(true, [...answers, answer('d')])
      )
    ).toMatch(/has not seen/)
    expect(
      getDrizzleWaitReason(
        snapshot({ answers: checks, answerAddedInWindow: true }),
        multi(true, answers)
      )
    ).toMatch(/answer added/)
    expect(getDrizzleWaitReason(undefined, multi(true, answers))).toBe(
      'no price check'
    )
  })

  it("needs the same for one answer's own liquidity", () => {
    const s = snapshot({ answers: { a: at(0.5) } })
    expect(getAnswerDrizzleWaitReason(s, answer('a'))).toBeUndefined()
    expect(getAnswerDrizzleWaitReason(s, answer('b'))).toMatch(/has not seen/)
    expect(getAnswerDrizzleWaitReason(undefined, answer('a'))).toBe(
      'no price check'
    )
    expect(
      getAnswerDrizzleWaitReason(
        snapshot({ answers: { a: at(0.5) }, answerAddedInWindow: true }),
        answer('a')
      )
    ).toMatch(/answer added/)
  })

  it('lets liquidity in where prices are where they have been', () => {
    expect(
      getDrizzleLossWaitReason(
        snapshot({ market: at(0.4) }),
        [deepened(0.4, 50)],
        50
      )
    ).toBeUndefined()
    // A bet since the check moved the pool a little: still close.
    expect(
      getDrizzleLossWaitReason(
        snapshot({ market: at(0.4) }),
        [deepened(0.41, 50)],
        50
      )
    ).toBeUndefined()
  })

  it('waits where a price is far from where it has been, and says how far', () => {
    // The check found 40% all through; the pool is read at 60%.
    const reason = getDrizzleLossWaitReason(
      snapshot({ market: at(0.4) }),
      [deepened(0.6, 50)],
      50
    )
    expect(reason).toMatch(/have not settled/)
    expect(reason).toMatch(/down \d+\.\d\d%/)
    // Or the pool is where the check found it, far from its average.
    expect(
      getDrizzleLossWaitReason(
        snapshot({ market: { ...at(0.6), referenceProbs: [0.4] } }),
        [deepened(0.6, 50)],
        50
      )
    ).toMatch(/have not settled/)
  })

  it('adds up the pools of a multiple choice market', () => {
    const pools = [
      { answerId: 'a', ...deepened(0.6, 30) },
      { answerId: 'b', ...deepened(0.4, 30) },
    ]
    expect(
      getDrizzleLossWaitReason(
        snapshot({ answers: { a: at(0.6), b: at(0.4) } }),
        pools,
        60
      )
    ).toBeUndefined()
    expect(
      getDrizzleLossWaitReason(
        snapshot({ answers: { a: at(0.6), b: at(0.1) } }),
        pools,
        60
      )
    ).toMatch(/have not settled/)
    // A pool that takes none of the liquidity doesn't count, wherever its
    // price has been.
    const untouched = { answerId: 'b', before: poolAt(0.4), after: poolAt(0.4) }
    expect(
      getDrizzleLossWaitReason(
        snapshot({ answers: { a: at(0.6), b: at(0.1) } }),
        [pools[0], untouched],
        30
      )
    ).toBeUndefined()
  })

  it('waits when it cannot tell', () => {
    const pools = [deepened(0.4, 50)]
    expect(getDrizzleLossWaitReason(undefined, pools, 50)).toBe(
      'no price check'
    )
    expect(getDrizzleLossWaitReason(snapshot({}), pools, 50)).toMatch(
      /has not seen/
    )
    expect(
      getDrizzleLossWaitReason(
        snapshot({ answers: { a: at(0.4) } }),
        [{ answerId: 'b', ...pools[0] }],
        50
      )
    ).toMatch(/has not seen/)
    const s = snapshot({ market: at(0.4) })
    expect(getDrizzleLossWaitReason(s, pools, 0)).toBe('nothing to add')
    expect(getDrizzleLossWaitReason(s, pools, NaN)).toBe('nothing to add')
    expect(
      getDrizzleLossWaitReason(
        s,
        [{ ...pools[0], after: { ...pools[0].after, p: NaN } }],
        50
      )
    ).toMatch(/cannot work with/)
    expect(
      getDrizzleLossWaitReason(
        snapshot({ market: { ...at(0.4), referenceProbs: [] } }),
        pools,
        50
      )
    ).toMatch(/cannot work with/)
  })
})
