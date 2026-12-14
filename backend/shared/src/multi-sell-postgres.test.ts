jest.mock('shared/websockets/helpers')
jest.mock('api/on-create-bet', () => ({ onCreateBets: jest.fn() }))
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual('shared/supabase/init')
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})

import { PGlite } from '@electric-sql/pglite'
import { multiSell } from 'api/multi-sell'
import { Bet } from 'common/bet'
import { poolsAfterResults } from 'common/calculate-cpmm-arbitrage'
import { getDefaultMetric } from 'common/calculate-metrics'
import { MultiContract } from 'common/contract'
import { noFees } from 'common/fees'
import { getCpmmMultiSellSharesInfo } from 'common/sell-bet'
import { convertBet } from 'common/supabase/bets'
import { convertAnswer } from 'common/supabase/contracts'
import { groupBy, sum, sumBy } from 'lodash'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'

// Multi-sell end to end against Postgres (PGlite): the real handler in its
// queue, the real checks, the real write (executeNewBetResult), redemption,
// balances and contract metrics. Only the websocket and what runs after the
// response are stand-ins.
//
// Multi-sell added up a seller's shares in an answer whatever their outcome
// and sold the total as YES, so NO shares were sold as YES shares the seller
// didn't have. It now refuses a seller who holds NO shares anywhere in the
// market, and for everyone else sells exactly what it sold before.

const SELLER = 'seller'
const OTHER = 'other'
const MARKET = 'market'

type Row = Record<string, unknown>
type Mapper<T> = (row: Row) => T

// Rows as the API's database client returns them (shared/supabase/init).
const parsers = {
  20: (value: string) => parseInt(value, 10),
  1700: parseFloat,
  1114: (value: string) => value,
  1184: (value: string) => value,
}
let db: PGlite

const exec = async (sql: string, values?: unknown) =>
  db.exec(values === undefined ? sql : pgp.as.format(sql, values))
const rows = async <T = Row>(sql: string, values?: unknown) => {
  const results = await exec(sql, values)
  return (results[results.length - 1]?.rows ?? []) as T[]
}
// The parts of pg-promise the trade path uses. pg-promise formats the
// placeholders as it does in production; PGlite executes the result.
const client = {
  any: rows,
  many: rows,
  manyOrNone: rows,
  none: async (sql: string, values?: unknown) => {
    await rows(sql, values)
  },
  one: async <T>(sql: string, values?: unknown, map?: Mapper<T>) => {
    const result = await rows(sql, values)
    if (result.length !== 1) throw new Error(`expected 1 row: ${sql}`)
    return map ? map(result[0]) : result[0]
  },
  oneOrNone: async <T>(sql: string, values?: unknown, map?: Mapper<T>) => {
    const row = (await rows(sql, values))[0] ?? null
    return map && row ? map(row) : row
  },
  map: async <T>(sql: string, values: unknown, map: Mapper<T>) =>
    (await rows(sql, values)).map(map),
  multi: async (sql: string, values?: unknown) =>
    (await exec(sql, values)).map((result) => result.rows),
  // One transaction: what it wrote is undone if it fails.
  tx: async (...args: unknown[]) => {
    await db.exec('begin')
    try {
      const work = args[args.length - 1] as (tx: unknown) => Promise<unknown>
      const result = await work(client)
      await db.exec('commit')
      return result
    } catch (error) {
      await db.exec('rollback')
      throw error
    }
  },
}

beforeAll(async () => {
  db = new PGlite({ parsers })
  // The columns the trade path reads and writes. Production fills the bet
  // columns from `data` with a trigger; here they are generated from it.
  await db.exec(`
    create table users (
      id text primary key, username text, name text,
      balance numeric not null default 0,
      cash_balance numeric not null default 0,
      spice_balance numeric not null default 0,
      total_deposits numeric not null default 0,
      total_cash_deposits numeric not null default 0,
      created_time timestamptz not null default now(),
      data jsonb not null default '{}'
    );
    create table contracts (
      id text primary key, data jsonb not null,
      creator_id text generated always as (data->>'creatorId') stored,
      importance_score numeric default 0,
      home_page_score_adjustment numeric,
      home_page_score_adjustment_expires_at timestamptz,
      freshness_score numeric default 0, conversion_score numeric default 0,
      view_count bigint default 0, token text not null default 'MANA',
      boosted boolean default false, daily_score numeric default 0
    );
    create table answers (
      id text primary key, contract_id text, index integer, text text,
      user_id text, created_time timestamptz default now(), color text,
      is_other boolean default false not null,
      pool_yes numeric, pool_no numeric, p numeric default 0.5 not null,
      prob numeric, total_liquidity numeric default 0,
      subsidy_pool numeric default 0,
      resolution text, resolution_time timestamptz,
      resolution_probability numeric, resolver_id text,
      prob_change_day numeric default 0, prob_change_week numeric default 0,
      prob_change_month numeric default 0,
      image_url text, short_text text, midpoint numeric,
      volume numeric default 0
    );
    create table contract_bets (
      bet_id text primary key, contract_id text not null,
      user_id text not null, data jsonb not null,
      created_time timestamptz not null default now(),
      updated_time timestamptz not null default now(),
      expires_at timestamptz,
      answer_id text generated always as (data->>'answerId') stored,
      outcome text generated always as (data->>'outcome') stored,
      shares numeric generated always as ((data->>'shares')::numeric) stored,
      amount numeric generated always as ((data->>'amount')::numeric) stored,
      is_filled boolean generated always as ((data->>'isFilled')::boolean) stored,
      is_cancelled boolean generated always as ((data->>'isCancelled')::boolean) stored,
      is_redemption boolean generated always as ((data->>'isRedemption')::boolean) stored
    );
    create table user_contract_metrics (
      id bigserial primary key, user_id text not null,
      contract_id text not null, answer_id text, data jsonb not null,
      has_shares boolean, has_yes_shares boolean, has_no_shares boolean,
      total_shares_yes numeric, total_shares_no numeric, profit numeric,
      loan numeric default 0, margin_loan numeric default 0
    );
    create unique index on user_contract_metrics
      (user_id, contract_id, coalesce(answer_id, ''));
    create table user_bans (
      user_id text, ban_type text, reason text,
      ended_at timestamptz, end_time timestamptz
    );
    create table system_trading_status (token text primary key, status boolean);
    create table user_entitlements (
      user_id text, entitlement_id text, granted_time timestamptz,
      expires_time timestamptz, enabled boolean, auto_renew boolean,
      metadata jsonb
    );
    insert into system_trading_status values ('MANA', true), ('CASH', true);
  `)
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})

afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  await db.exec(`
    truncate users; truncate contracts; truncate answers; truncate user_bans;
    truncate contract_bets; truncate user_contract_metrics;
  `)
  for (const id of [SELLER, OTHER, 'creator'])
    await rows(
      `insert into users (id, username, name, balance) values ($1, $1, $1, 1000)`,
      [id]
    )
})

// The two multiple choice mechanisms, by the p an answer at `prob` has:
// cpmm-multi-1 pins it at 0.5, cpmm-multi-2 opens each answer balanced.
const MECHANISMS = [
  { mechanism: 'cpmm-multi-1', pOf: (_prob: number) => 0.5 },
  { mechanism: 'cpmm-multi-2', pOf: (prob: number) => prob },
]
const [PINNED] = MECHANISMS

type Market = (typeof MECHANISMS)[number] & {
  outcomeType?: string
  probs: number[]
  // Fields of the market's data, over an open sum-to-one market.
  data?: Row
}

const seedMarket = async (market: Market) => {
  const { mechanism, pOf, outcomeType = 'MULTIPLE_CHOICE', probs } = market
  await rows(`insert into contracts (id, data) values ($1, $2)`, [
    MARKET,
    {
      id: MARKET,
      slug: MARKET,
      creatorId: 'creator',
      mechanism,
      outcomeType,
      shouldAnswersSumToOne: true,
      visibility: 'public',
      collectedFees: noFees,
      volume: 0,
      totalLiquidity: 1000,
      uniqueBettorCount: 0,
      isResolved: false,
      closeTime: Date.now() + 60 * 60 * 1000,
      answers: [],
      ...market.data,
    },
  ])
  for (const [index, prob] of probs.entries()) {
    const p = pOf(prob)
    const r = ((1 - p) * prob) / (p * (1 - prob))
    const poolYes = 1000 / r ** (1 - p)
    await rows(
      `insert into answers (id, contract_id, index, text, user_id, pool_yes, pool_no, p, prob)
       values ($1, $2, $3, $1, 'creator', $4, $5, $6, $7)`,
      ['a' + index, MARKET, index, poolYes, poolYes * r, p, prob]
    )
  }
  return probs.map((_, index) => 'a' + index)
}

// Shares bought in an answer, as one bet or several.
type Position = { YES?: number[]; NO?: number[]; loan?: number }

// A trader's position, as bets and as the contract metrics kept from them.
let betId = 0
const seedPosition = async (userId: string, positions: Position[]) => {
  for (const [index, position] of positions.entries()) {
    const answerId = 'a' + index
    const { YES = [], NO = [], loan = 0 } = position
    for (const [outcome, buys] of [
      ['YES', YES],
      ['NO', NO],
    ] as const)
      for (const shares of buys)
        await rows(
          `insert into contract_bets (bet_id, contract_id, user_id, data)
           values ($1, $2, $3, $4)`,
          [
            `seed-${betId++}`,
            MARKET,
            userId,
            {
              userId,
              contractId: MARKET,
              answerId,
              outcome,
              shares,
              amount: shares / 2,
              isFilled: true,
              isCancelled: false,
              isRedemption: false,
            },
          ]
        )
    await rows(
      `insert into user_contract_metrics
        (user_id, contract_id, answer_id, data, total_shares_yes, total_shares_no, loan)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        userId,
        MARKET,
        answerId,
        {
          ...getDefaultMetric(userId, MARKET, answerId),
          totalShares: { YES: sum(YES), NO: sum(NO) },
          loan,
        },
        sum(YES),
        sum(NO),
        loan,
      ]
    )
  }
  await rows(
    `insert into user_contract_metrics (user_id, contract_id, answer_id, data)
     values ($1, $2, null, $3)`,
    [userId, MARKET, getDefaultMetric(userId, MARKET, null)]
  )
}

type Held = {
  user_id: string
  answer_id: string
  outcome: string
  shares: number
}
type Metric = {
  user_id: string
  answer_id: string
  shares: { YES: number; NO: number }
  loan: number
}

// What the database holds: balances, pools, and every trader's shares in each
// answer, from their bets and from their contract metrics.
const snapshot = async () => {
  const users = await rows<{ id: string; balance: number }>(
    `select id, balance from users order by id`
  )
  const answers = await rows<{ id: string; pool_yes: number; pool_no: number }>(
    `select id, pool_yes, pool_no from answers order by index`
  )
  const fromBets = await rows<Held>(
    `select user_id, answer_id, outcome, sum(shares) as shares
     from contract_bets group by 1, 2, 3 order by 1, 2, 3`
  )
  const fromMetrics = await rows<Metric>(
    `select user_id, answer_id, data->'totalShares' as shares,
       coalesce(loan, 0) + coalesce(margin_loan, 0) as loan
     from user_contract_metrics where answer_id is not null order by 1, 2`
  )
  const [{ bets }] = await rows<{ bets: number }>(
    `select count(*)::int as bets from contract_bets`
  )
  // The mana behind every share outstanding, plus the traders' balances, less
  // what they owe on loans against their positions. A sum-to-one market's
  // mana changes only by b paid into an answer (b YES and b NO shares more),
  // a set of one YES share in every answer leaving for 1, or a set of one NO
  // share in every answer leaving for n - 1; each moves
  // (YES shares + (n - 1) * NO shares) / n by exactly the mana it moves.
  const n = answers.length
  const yes =
    sumBy(answers, 'pool_yes') +
    sum(fromBets.filter((b) => b.outcome === 'YES').map((b) => b.shares))
  const no =
    sumBy(answers, 'pool_no') +
    sum(fromBets.filter((b) => b.outcome === 'NO').map((b) => b.shares))
  return {
    users,
    answers,
    fromBets,
    fromMetrics,
    bets,
    mana:
      sumBy(users, 'balance') -
      sumBy(fromMetrics, 'loan') +
      (yes + (n - 1) * no) / n,
    balance: (userId: string) =>
      users.find((u) => u.id === userId)?.balance ?? NaN,
    shares: (userId: string, answerId: string, outcome: 'YES' | 'NO') =>
      fromBets.find(
        (b) =>
          b.user_id === userId &&
          b.answer_id === answerId &&
          b.outcome === outcome
      )?.shares ?? 0,
  }
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>

const sell = async (
  answerIds: string[],
  uid = SELLER,
  kind: 'jwt' | 'key' = 'jwt'
) => {
  const response = await multiSell(
    { contractId: MARKET, answerIds },
    { uid, creds: { kind, data: {} } } as unknown as Parameters<
      typeof multiSell
    >[1],
    {} as Parameters<typeof multiSell>[2]
  )
  return 'result' in response ? response.result : response
}

// The bets a sale stored, which are every bet that was not seeded.
const storedSales = async () =>
  (
    await rows<Parameters<typeof convertBet>[0]>(
      `select * from contract_bets where bet_id not like 'seed-%'`
    )
  ).map(convertBet)

// What must hold after any multi-sell, whatever it sold.
const expectSound = (before: Snapshot, after: Snapshot) => {
  // No position below zero, in the bets or in the metrics.
  for (const b of after.fromBets) expect(b.shares).toBeGreaterThanOrEqual(-1e-9)
  for (const m of after.fromMetrics) {
    expect(m.shares.YES).toBeGreaterThanOrEqual(0)
    expect(m.shares.NO).toBeGreaterThanOrEqual(0)
    // The metrics are what the bets add up to.
    expect(m.shares.YES).toBeCloseTo(
      after.shares(m.user_id, m.answer_id, 'YES'),
      6
    )
    expect(m.shares.NO).toBeCloseTo(
      after.shares(m.user_id, m.answer_id, 'NO'),
      6
    )
  }
  for (const a of after.answers) {
    expect(a.pool_yes).toBeGreaterThan(0)
    expect(a.pool_no).toBeGreaterThan(0)
  }
  // Mana is neither made nor lost: what the seller was paid left the market.
  expect(Math.abs(after.mana - before.mana)).toBeLessThan(1e-6)
  expect(after.balance(OTHER)).toBe(before.balance(OTHER))
}

// Refused, and nothing written.
const expectRefused = async (
  answerIds: string[],
  status: number,
  message: RegExp
) => {
  const before = await snapshot()
  await expect(sell(answerIds)).rejects.toMatchObject({
    code: status,
    message: expect.stringMatching(message),
  })
  const after = await snapshot()
  expect(after.users).toEqual(before.users)
  expect(after.answers).toEqual(before.answers)
  expect(after.fromBets).toEqual(before.fromBets)
  expect(after.fromMetrics).toEqual(before.fromMetrics)
  expect(after.bets).toBe(before.bets)
}

const YES_ONLY = /nothing but YES shares/

// What multi-sell worked out for a seller before it told YES from NO: every
// bet of theirs with shares in a chosen answer, added up whatever its outcome
// and sold as YES, against the market and loans as the database has them.
const saleAsBefore = async (answerIds: string[]) => {
  const [market] = await rows<{ data: MultiContract }>(
    `select data from contracts where id = $1`,
    [MARKET]
  )
  const answers = (
    await rows<Parameters<typeof convertAnswer>[0]>(
      `select * from answers where contract_id = $1 order by index`,
      [MARKET]
    )
  ).map(convertAnswer)
  const bets = (
    await rows<Parameters<typeof convertBet>[0]>(
      `select * from contract_bets
       where user_id = $1 and contract_id = $2 and answer_id in ($3:list)`,
      [SELLER, MARKET, answerIds]
    )
  ).map(convertBet)
  const loans = Object.fromEntries(
    (await snapshot()).fromMetrics
      .filter((m) => m.user_id === SELLER)
      .map((m) => [m.answer_id, m.loan])
  )
  return getCpmmMultiSellSharesInfo(
    { ...market.data, answers },
    groupBy(
      bets.filter((bet) => bet.shares !== 0),
      (bet) => bet.answerId
    ),
    [],
    {},
    loans
  )
}

// The parts of a bet that the sale decides (not its id or its time).
const decided = (
  bet: Pick<Bet, 'answerId' | 'outcome' | 'amount' | 'shares'> & {
    probBefore: number
    probAfter: number
    loanAmount?: number
    fills?: { amount: number; shares: number }[]
  }
) => ({
  answerId: bet.answerId,
  outcome: bet.outcome,
  amount: bet.amount,
  shares: bet.shares,
  probBefore: bet.probBefore,
  probAfter: bet.probAfter,
  // -0 once stored and read back is 0.
  loanAmount: (bet.loanAmount ?? 0) + 0,
  fills: (bet.fills ?? []).map((fill) => [fill.amount, fill.shares]),
})

// YES shares bought in 1,000 bets of 1000.1 and then sold: the sale sold what
// those bets come to added up one by one in floating point, 1000099.9999999839.
// Added up the same way with the sale, the bets come to nothing. As Postgres
// adds them up, in exact decimals, 0.0000000161 is left, which is past the
// allowance for dust.
const boughtAndSoldLeavingDustInPostgres = () => {
  const buys: number[] = Array(1000).fill(1000.1)
  const sold = buys.reduce((total, shares) => total + shares)
  return [...buys, -sold]
}
const expectDustInPostgresAlone = async (answerId: string) => {
  const bets = (
    await rows<Parameters<typeof convertBet>[0]>(
      `select * from contract_bets where user_id = $1 and contract_id = $2`,
      [SELLER, MARKET]
    )
  ).map(convertBet)
  expect(
    sumBy(
      bets.filter((bet) => bet.answerId === answerId),
      (bet) => bet.shares
    )
  ).toBe(0)
  expect((await snapshot()).shares(SELLER, answerId, 'YES')).toBe(1.61e-8)
}

describe.each(MECHANISMS)(
  'multi-sell written to Postgres, $mechanism',
  (kind) => {
    const market = { ...kind, probs: [0.5, 0.3, 0.2] }

    it('sells a YES-only position exactly as it did before', async () => {
      const [a0, a1, a2] = await seedMarket(market)
      await seedPosition(SELLER, [
        { YES: [20, 30], loan: 4 },
        { YES: [20] },
        {},
      ])
      await seedPosition(OTHER, [{ YES: [5] }, {}, { NO: [7] }])
      const before = await snapshot()
      const expected = await saleAsBefore([a0, a1, a2])
      expect(expected.map((r) => r.newBet.answerId).sort()).toEqual([a0, a1])

      const result = await sell([a0, a1, a2])

      // The same bets: amounts, shares, prices, loan repaid and fills.
      expect(result.map((bet) => bet.answerId).sort()).toEqual([a0, a1])
      const sales = (await storedSales()).filter((bet) => bet.shares !== 0)
      expect(sortByAnswer(sales.map(decided))).toEqual(
        sortByAnswer(expected.map((r) => decided(r.newBet)))
      )
      // The same payout, and the same pools.
      const after = await snapshot()
      expect(after.balance(SELLER) - before.balance(SELLER)).toBeCloseTo(
        sumBy(expected, (r) => -r.newBet.amount + (r.newBet.loanAmount ?? 0)),
        9
      )
      const pools = poolsAfterResults(expected)
      for (const a of after.answers) {
        expect(a.pool_yes).toBeCloseTo(pools[a.id].YES, 9)
        expect(a.pool_no).toBeCloseTo(pools[a.id].NO, 9)
      }
      expectSound(before, after)
      expect(after.shares(SELLER, a0, 'YES')).toBeCloseTo(0, 9)
      expect(after.shares(SELLER, a1, 'YES')).toBeCloseTo(0, 9)
      expect(after.shares(OTHER, a0, 'YES')).toBe(5)
      expect(after.shares(OTHER, a2, 'NO')).toBe(7)
    })

    it('skips a chosen answer in which the seller holds nothing', async () => {
      const [a0, a1, a2] = await seedMarket(market)
      await seedPosition(SELLER, [{}, { YES: [25] }, {}])
      const before = await snapshot()

      const result = await sell([a0, a1, a2])

      expect(result.map((bet) => bet.answerId)).toEqual([a1])
      const after = await snapshot()
      expectSound(before, after)
      expect(after.shares(SELLER, a1, 'YES')).toBeCloseTo(0, 9)
    })

    // 100 NO shares in an answer were sold as 100 YES shares.
    it('refuses a seller who holds only NO shares', async () => {
      const [a0, a1] = await seedMarket(market)
      await seedPosition(SELLER, [{ NO: [100] }, { NO: [30] }, {}])
      await expectRefused([a0, a1], 403, YES_ONLY)
    })

    it('refuses a seller with NO shares in a chosen answer', async () => {
      const [a0, a1] = await seedMarket(market)
      await seedPosition(SELLER, [{ YES: [10], NO: [40] }, { YES: [25] }, {}])
      await expectRefused([a0, a1], 403, YES_ONLY)
    })

    it('refuses a seller with NO shares in an answer they did not choose', async () => {
      const [a0, a1] = await seedMarket(market)
      await seedPosition(SELLER, [{ YES: [10] }, { YES: [25] }, { NO: [30] }])
      await expectRefused([a0, a1], 403, YES_ONLY)
    })

    it('counts NO shares bought and sold back as none', async () => {
      const [a0] = await seedMarket(market)
      await seedPosition(SELLER, [{ YES: [10], NO: [40, -40] }, {}, {}])
      const before = await snapshot()
      await sell([a0])
      const after = await snapshot()
      expectSound(before, after)
      expect(after.shares(SELLER, a0, 'YES')).toBeCloseTo(0, 9)
    })

    // 200000000 + 0.2 - 200000000 - 0.2 is -1.2e-8 in floating point, past the
    // allowance for dust, and exactly nothing as Postgres adds it up.
    it('counts a large NO holding sold back in full as none', async () => {
      const [a0] = await seedMarket(market)
      const no = [200000000, 0.2, -200000000, -0.2]
      expect(
        Math.abs(no.reduce((total, shares) => total + shares))
      ).toBeGreaterThan(1e-8)
      await seedPosition(SELLER, [{ YES: [10], NO: no }, {}, {}])
      // The contract metric, as the trades that made the position left it.
      await rows(
        `update user_contract_metrics
         set data = jsonb_set(data, '{totalShares,NO}', '0'), total_shares_no = 0
         where user_id = $1 and answer_id = $2`,
        [SELLER, a0]
      )
      const before = await snapshot()

      await expect(sell([a0])).resolves.toHaveLength(1)

      const after = await snapshot()
      expectSound(before, after)
      expect(after.shares(SELLER, a0, 'YES')).toBeCloseTo(0, 9)
      expect(after.shares(SELLER, a0, 'NO')).toBe(0)
      expect(after.balance(SELLER)).toBeGreaterThan(before.balance(SELLER))
    })

    // The allowance: a NO total, as Postgres adds it up, closer to nothing
    // than 1e-8 is no holding. At 1e-8 or past it, the seller holds NO.
    it('counts a NO total under 1e-8 as none, and refuses one over it', async () => {
      const [a0, a1] = await seedMarket(market)
      await seedPosition(SELLER, [{ YES: [25] }, { NO: [0.0000000101] }, {}])
      expect((await snapshot()).shares(SELLER, a1, 'NO')).toBe(1.01e-8)
      await expectRefused([a0], 403, YES_ONLY)

      // 0.0000000002 less of it, and the total is under the allowance.
      await rows(
        `insert into contract_bets (bet_id, contract_id, user_id, data)
         values ($1, $2, $3, $4)`,
        [
          `seed-${betId++}`,
          MARKET,
          SELLER,
          {
            userId: SELLER,
            contractId: MARKET,
            answerId: a1,
            outcome: 'NO',
            shares: -0.0000000002,
            amount: 0,
            isFilled: true,
            isCancelled: false,
            isRedemption: false,
          },
        ]
      )
      const before = await snapshot()
      expect(before.shares(SELLER, a1, 'NO')).toBe(9.9e-9)

      const result = await sell([a0])

      expect(result.map((bet) => bet.answerId)).toEqual([a0])
      const after = await snapshot()
      expectSound(before, after)
      expect(after.shares(SELLER, a0, 'YES')).toBeCloseTo(0, 9)
    })

    // What chooses an answer to sell is what the sale then sells of it: the
    // seller's YES bets there, added up one by one. Chosen by Postgres's
    // total instead, a0 here was sold for no shares, and with it a1.
    it('sells the rest of a basket when one answer holds only dust in Postgres', async () => {
      const [a0, a1] = await seedMarket(market)
      await seedPosition(SELLER, [
        { YES: boughtAndSoldLeavingDustInPostgres() },
        { YES: [25] },
        {},
      ])
      await expectDustInPostgresAlone(a0)
      const before = await snapshot()
      const expected = await saleAsBefore([a1])

      const result = await sell([a0, a1])

      // One sale, of the 25 in a1, as a1 sells on its own.
      expect(result.map((bet) => bet.answerId)).toEqual([a1])
      for (const bet of result) expect(bet.shares).toBeLessThan(0)
      const sales = (await storedSales()).filter((bet) => bet.shares !== 0)
      expect(sales.map(decided)).toEqual(expected.map((r) => decided(r.newBet)))
      expect(sales[0].shares).toBeCloseTo(-25, 9)
      const after = await snapshot()
      expectSound(before, after)
      expect(after.shares(SELLER, a1, 'YES')).toBeCloseTo(0, 9)
      expect(after.shares(SELLER, a0, 'YES')).toBe(1.61e-8)
    })

    it('writes nothing when asked, twice, to sell only that answer', async () => {
      const [a0] = await seedMarket(market)
      await seedPosition(SELLER, [
        { YES: boughtAndSoldLeavingDustInPostgres() },
        { YES: [25] },
        {},
      ])
      await expectDustInPostgresAlone(a0)
      await expectRefused([a0], 403, /don't have any YES shares/)
      await expectRefused([a0], 403, /don't have any YES shares/)
    })

    it('refuses when the seller has no YES shares in any chosen answer', async () => {
      const [a0, , a2] = await seedMarket(market)
      await seedPosition(SELLER, [{}, { YES: [25] }, {}])
      await expectRefused([a0, a2], 403, /don't have any YES shares/)
    })

    // What this shows is how one API process handles a repeat: the second
    // request waits in that process's queue and then finds nothing to sell.
    // It runs on one connection, so it says nothing about the row lock, which
    // is what orders sales made from two processes.
    it('sells once when one process is sent the same request twice', async () => {
      const [a0, a1] = await seedMarket(market)
      await seedPosition(SELLER, [{ YES: [50] }, { YES: [20] }, {}])
      const before = await snapshot()
      const expected = await saleAsBefore([a0, a1])

      const outcomes = await Promise.allSettled([
        sell([a0, a1]),
        sell([a0, a1]),
      ])

      expect(outcomes.map((o) => o.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ])
      const [refused] = outcomes.filter((o) => o.status === 'rejected')
      expect(refused).toMatchObject({
        reason: { code: 403, message: expect.stringMatching(/any YES shares/) },
      })
      const after = await snapshot()
      expectSound(before, after)
      // Paid once, for one sale's bets.
      expect(after.balance(SELLER) - before.balance(SELLER)).toBeCloseTo(
        sumBy(expected, (r) => -r.newBet.amount),
        9
      )
      expect(
        (await storedSales()).filter((bet) => bet.shares !== 0)
      ).toHaveLength(2)
    })
  }
)

const sortByAnswer = <T extends { answerId?: string }>(bets: T[]) =>
  [...bets].sort((a, b) => (a.answerId ?? '').localeCompare(b.answerId ?? ''))

describe('multi-sell makes the checks a single sale makes', () => {
  const market = { ...PINNED, probs: [0.5, 0.3, 0.2] }
  const holding: Position[] = [{ YES: [50] }, {}, {}]

  it('refuses a seller banned from trading', async () => {
    const [a0] = await seedMarket(market)
    await seedPosition(SELLER, holding)
    await rows(
      `insert into user_bans (user_id, ban_type, reason) values ($1, 'trading', 'wash trading')`,
      [SELLER]
    )
    await expectRefused([a0], 403, /banned from trading. Reason: wash trading/)
  })

  it('lets a seller trade whose only ban is on posting', async () => {
    const [a0] = await seedMarket(market)
    await seedPosition(SELLER, holding)
    await rows(
      `insert into user_bans (user_id, ban_type) values ($1, 'posting')`,
      [SELLER]
    )
    await expect(sell([a0])).resolves.toHaveLength(1)
  })

  it('refuses a deleted account', async () => {
    const [a0] = await seedMarket(market)
    await seedPosition(SELLER, holding)
    await rows(
      `update users set data = '{"userDeleted": true}' where id = $1`,
      [SELLER]
    )
    await expectRefused([a0], 403, /banned or deleted/)
  })

  it('refuses a closed market', async () => {
    const [a0] = await seedMarket({
      ...market,
      data: { closeTime: Date.now() - 1000 },
    })
    await seedPosition(SELLER, holding)
    await expectRefused([a0], 403, /Trading is closed/)
  })

  it('refuses an API key on a prize cash market, and takes a signed-in session', async () => {
    const [a0] = await seedMarket({ ...market, data: { token: 'CASH' } })
    await rows(`update contracts set token = 'CASH' where id = $1`, [MARKET])
    await seedPosition(SELLER, holding)
    const before = await snapshot()
    await expect(sell([a0], SELLER, 'key')).rejects.toMatchObject({
      code: 403,
      message: expect.stringMatching(/Sign in on the website to trade/),
    })
    const after = await snapshot()
    expect(after.fromBets).toEqual(before.fromBets)
    expect(after.bets).toBe(before.bets)
    await expect(sell([a0])).resolves.toHaveLength(1)
  })

  it('takes an API key on a mana market', async () => {
    const [a0] = await seedMarket(market)
    await seedPosition(SELLER, holding)
    await expect(sell([a0], SELLER, 'key')).resolves.toHaveLength(1)
  })

  it('refuses a resolved market', async () => {
    const [a0] = await seedMarket({ ...market, data: { isResolved: true } })
    await seedPosition(SELLER, holding)
    await expectRefused([a0], 403, /Market is resolved/)
  })

  it('refuses a resolved answer', async () => {
    const [a0] = await seedMarket(market)
    await seedPosition(SELLER, holding)
    await rows(`update answers set resolution = 'YES' where id = $1`, [a0])
    await expectRefused([a0], 403, /Answer is resolved/)
  })

  it('refuses an answer that is not in the market, by the answers table', async () => {
    const [a0] = await seedMarket({
      ...market,
      // The market row's own copy of its answers has one the table has not.
      data: { answers: [{ id: 'stale', index: 9 }] },
    })
    await seedPosition(SELLER, holding)
    await expectRefused([a0, 'elsewhere'], 404, /Answer not found/)
    await expectRefused([a0, 'stale'], 404, /Answer not found/)
  })

  it('refuses an id Postgres cannot hold, before asking it', async () => {
    const [a0] = await seedMarket(market)
    await seedPosition(SELLER, holding)
    await expectRefused([a0, 'a\u00001'], 400, /Invalid id/)
  })

  it('refuses a market that does not exist', async () => {
    await expect(sell(['a0'])).rejects.toMatchObject({ code: 404 })
  })
})

// The site's only caller: a numeric market, where the bet panel buys YES in
// a range of buckets and the sell panel sells a range.
describe('multi-sell written to Postgres, numeric market', () => {
  const market = {
    ...PINNED,
    outcomeType: 'NUMBER',
    probs: [0.4, 0.3, 0.2, 0.1],
  }

  it('sells part of a range of YES shares as it did before', async () => {
    const [a0, a1, a2] = await seedMarket(market)
    await seedPosition(SELLER, [
      { YES: [10] },
      { YES: [10, 5] },
      { YES: [10] },
      {},
    ])
    const before = await snapshot()
    const expected = await saleAsBefore([a0, a1])

    await sell([a0, a1])

    const sales = (await storedSales()).filter((bet) => bet.shares !== 0)
    expect(sortByAnswer(sales.map(decided))).toEqual(
      sortByAnswer(expected.map((r) => decided(r.newBet)))
    )
    const after = await snapshot()
    expectSound(before, after)
    expect(after.shares(SELLER, a0, 'YES')).toBeCloseTo(0, 9)
    expect(after.shares(SELLER, a1, 'YES')).toBeCloseTo(0, 9)
    expect(after.shares(SELLER, a2, 'YES')).toBe(10)
  })

  it('refuses a seller with NO shares in any bucket', async () => {
    const [a0] = await seedMarket(market)
    await seedPosition(SELLER, [{ YES: [30] }, { NO: [10] }, { NO: [10] }, {}])
    await expectRefused([a0], 403, YES_ONLY)
  })
})
