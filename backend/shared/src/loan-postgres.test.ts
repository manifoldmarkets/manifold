jest.mock('shared/websockets/helpers')
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual<typeof import('shared/supabase/init')>(
    'shared/supabase/init'
  )
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})

import { PGlite } from '@electric-sql/pglite'
import { sortBy, sumBy } from 'lodash'
import { claimFreeLoan } from 'api/claim-free-loan'
import { getFreeLoanAvailable } from 'api/get-free-loan-available'
import { getMarketLoanMax } from 'api/get-market-loan-max'
import { getNextLoanAmount } from 'api/get-next-loan-amount'
import { getTotalLoanAmount } from 'api/get-total-loan-amount'
import { repayLoan } from 'api/repay-loan'
import { requestLoan } from 'api/request-loan'
import { getDefaultMetric } from 'common/calculate-metrics'
import { MarketContract } from 'common/contract'
import {
  createSupabaseDirectClient,
  pgp,
  SupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { bulkUpdateContractMetricsQuery } from 'shared/helpers/user-contract-metrics'
import { getUnresolvedContractMetricsContractsAnswers } from 'shared/update-user-portfolio-histories-core'
import { getContractAndMetricsAndLiquidities } from 'shared/utils'

// The loan endpoints against Postgres (PGlite): the real handlers, limits and
// writes. What a loan pays out has to be owed, on markets that are still open
// to collect it from.

const USER = 'borrower'
const HOUR_MS = 60 * 60 * 1000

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

// Something else happens just before a loan's statement: the nth one that
// matches waits for the nth step.
const USER_LOCK = /for update/
const ANSWERS_READ = /distinct on \(a\.id\)/
const LOAN_WRITES = /update users as u/
let interruption: { at: RegExp; steps: (() => Promise<unknown>)[] } | undefined
let lastStatement = ''

const exec = async (sql: string, values?: unknown) => {
  if (interruption?.at.test(sql)) await interruption.steps.shift()?.()
  lastStatement = sql
  return db.exec(values === undefined ? sql : pgp.as.format(sql, values))
}
const rows = async <T = Row>(sql: string, values?: unknown) => {
  const results = await exec(sql, values)
  return (results[results.length - 1]?.rows ?? []) as T[]
}

// What another session commits while a loan is being made. PGlite has only one
// connection, so this runs inside the loan's transaction, and again if that
// rolls back: the other session's commit would have stayed.
let committedElsewhere: string[] = []
const commitElsewhere = async (sql: string) => {
  committedElsewhere.push(sql)
  await db.exec(sql)
}

// The parts of pg-promise the loan endpoints use. pg-promise formats the
// placeholders as it does in production; PGlite executes the result.
const client = {
  none: rows,
  manyOrNone: rows,
  one: async (sql: string, values?: unknown) => {
    const result = await rows(sql, values)
    if (result.length !== 1) throw new Error(`expected 1 row: ${sql}`)
    return result[0]
  },
  oneOrNone: async <T>(sql: string, values?: unknown, map?: Mapper<T>) => {
    const row = (await rows(sql, values))[0] ?? null
    return map && row ? map(row) : row
  },
  // One statement after the other: another session can commit in between.
  multi: async (sql: string, values?: unknown) => {
    const all = values === undefined ? sql : pgp.as.format(sql, values)
    const results: Row[][] = []
    for (const statement of all.split(/;\s*\n/))
      if (statement.trim()) results.push(await rows(statement))
    return results
  },
  tx: async (...args: unknown[]) => {
    // A loan's statements see what was committed before each of them, as these
    // tests have it, at the default isolation level only.
    expect(args[0]).not.toHaveProperty('mode')
    await db.exec('begin')
    try {
      const work = args[args.length - 1] as (tx: unknown) => Promise<unknown>
      const result = await work(client)
      await db.exec('commit')
      return result
    } catch (error) {
      await db.exec('rollback')
      for (const sql of committedElsewhere) await db.exec(sql)
      throw error
    }
  },
}

beforeAll(async () => {
  db = new PGlite({ parsers })
  // The columns the loan endpoints read and write. Production fills a
  // contract's columns from its data with a trigger; here they are set.
  await db.exec(`
    create table users (
      id text primary key, username text, name text,
      balance numeric not null default 0,
      cash_balance numeric not null default 0,
      spice_balance numeric not null default 0,
      total_deposits numeric not null default 0,
      total_cash_deposits numeric not null default 0,
      created_time timestamptz not null default now(),
      last_free_loan_claim timestamptz,
      data jsonb not null default '{}'
    );
    create table user_portfolio_history_latest (
      user_id text primary key, ts timestamp not null default now(),
      investment_value numeric not null default 0,
      balance numeric not null default 0
    );
    create table contracts (
      id text primary key, data jsonb not null,
      mechanism text generated always as (data->>'mechanism') stored,
      resolution_time timestamptz,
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
    create table user_contract_metrics (
      id bigserial primary key, user_id text not null,
      contract_id text not null, answer_id text, data jsonb not null,
      loan numeric not null default 0, margin_loan numeric not null default 0,
      has_shares boolean, has_yes_shares boolean, has_no_shares boolean,
      total_shares_yes numeric, total_shares_no numeric, profit numeric
    );
    create unique index on user_contract_metrics
      (user_id, contract_id, coalesce(answer_id, ''));
    create table contract_liquidity (contract_id text, data jsonb);
    create table user_contract_loans (
      id bigserial primary key, user_id text not null,
      contract_id text not null, answer_id text,
      loan_day_integral numeric not null default 0,
      last_loan_update_time bigint not null
    );
    create unique index on user_contract_loans
      (user_id, contract_id, coalesce(answer_id, ''));
    create table txns (
      id bigserial primary key, created_time timestamptz not null default now(),
      data jsonb, amount numeric not null, category text not null,
      from_id text not null, from_type text not null,
      to_id text not null, to_type text not null, token text not null
    );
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
  interruption = undefined
  committedElsewhere = []
  // A member of the lowest tier with margin loans: they can owe as much as
  // their equity, a tenth of it a day, and half of each position's value.
  await db.exec(`
    truncate users; truncate user_portfolio_history_latest;
    truncate contracts; truncate answers; truncate user_contract_metrics;
    truncate user_contract_loans; truncate txns; truncate user_entitlements;
    truncate system_trading_status;
    insert into users (id, username, name) values ('${USER}', '${USER}', '${USER}');
    insert into user_portfolio_history_latest (user_id) values ('${USER}');
    insert into system_trading_status values ('LOAN', true);
    insert into user_entitlements values
      ('${USER}', 'supporter-basic', now(), now() + interval '30 days', true, false, null);
  `)
})

const seedMarket = async (id: string, answerIds?: string[]) => {
  await rows(`insert into contracts (id, data) values ($1, $2)`, [
    id,
    {
      id,
      token: 'MANA',
      visibility: 'public',
      uniqueBettorCount: 50,
      createdTime: Date.now() - 48 * HOUR_MS,
      isResolved: false,
      ...(answerIds
        ? {
            mechanism: 'cpmm-multi-1',
            outcomeType: 'MULTIPLE_CHOICE',
            shouldAnswersSumToOne: false,
            answers: [],
          }
        : { mechanism: 'cpmm-1', outcomeType: 'BINARY', prob: 0.5 }),
    },
  ])
  for (const answerId of answerIds ?? [])
    await rows(
      `insert into answers (id, contract_id, prob) values ($1, $2, 0.5)`,
      [answerId, id]
    )
}

// A position worth `value` at the market's 50%, bought for as much, unless
// other shares are given.
const seedPosition = async (
  contractId: string,
  value: number,
  options: {
    answerId?: string
    loan?: number
    marginLoan?: number
    totalShares?: Record<string, number>
  } = {}
) => {
  const {
    answerId = null,
    loan = 0,
    marginLoan = 0,
    totalShares = { YES: value * 2 },
  } = options
  await rows(
    `insert into user_contract_metrics
       (user_id, contract_id, answer_id, data, loan, margin_loan)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      USER,
      contractId,
      answerId,
      {
        ...getDefaultMetric(USER, contractId, answerId),
        totalShares,
        payout: value,
        invested: value,
        loan,
        marginLoan,
      },
      loan,
      marginLoan,
    ]
  )
}

const setProb = (contractId: string, prob: number) =>
  commitElsewhere(
    `update contracts set data = data || '{"prob": ${prob}}'
     where id = '${contractId}'`
  )
const setAnswerProb = (id: string, prob: number) =>
  commitElsewhere(`update answers set prob = ${prob} where id = '${id}'`)
const switchLoansOff = () =>
  commitElsewhere(
    `update system_trading_status set status = false where token = 'LOAN'`
  )
const resolveMarket = (id: string) =>
  commitElsewhere(
    `update contracts set resolution_time = now(),
       data = data || '{"isResolved": true, "resolution": "NO"}'
     where id = '${id}'`
  )
const resolveAnswer = (id: string) =>
  commitElsewhere(
    `update answers set resolution_time = now(), resolution = 'NO'
     where id = '${id}'`
  )

const auth = { uid: USER } as Parameters<typeof requestLoan>[1]
const req = {} as Parameters<typeof requestLoan>[2]
const borrow = (amount: number) =>
  requestLoan({ amount }, auth, req) as Promise<{
    amount: number
    distributed: { contractId: string; loanAmount: number }[]
  }>
const claim = () => claimFreeLoan({}, auth, req)
const getLimits = () => getNextLoanAmount({ userId: USER }, undefined, req)

// A position that takes no loan itself (its market is unlisted) but raises the
// total and daily limits, so that the others' room is the tightest limit.
const seedEquity = async (value: number) => {
  await seedMarket('unlisted')
  await rows(
    `update contracts set data = data || '{"visibility": "unlisted"}'
     where id = 'unlisted'`
  )
  await seedPosition('unlisted', value)
}

// What was paid, and what is owed for it by position (contract or answer).
const getBooks = async () => {
  const [user] = await rows<{ balance: number; claimed: boolean }>(
    `select balance, last_free_loan_claim is not null as claimed from users`
  )
  const txns = await rows<{ category: string; amount: number }>(
    `select category, amount from txns`
  )
  const owed = await rows<{ key: string; free: number; margin: number }>(
    `select coalesce(answer_id, contract_id) as key,
       loan as free, margin_loan as margin
     from user_contract_metrics
     where loan <> 0 or margin_loan <> 0
     order by key`
  )
  return { ...user, txns, owed }
}
const NOTHING_PAID = { balance: 0, claimed: false, txns: [], owed: [] }

const loans: [string, () => Promise<unknown>][] = [
  ['a margin loan', () => borrow(100)],
  ['a daily free loan', claim],
]

describe('a market that resolves while a loan is being made', () => {
  it('gets none of a margin loan', async () => {
    await seedMarket('stays')
    await seedMarket('resolves')
    await seedPosition('stays', 1000)
    await seedPosition('resolves', 1000)
    interruption = { at: LOAN_WRITES, steps: [() => resolveMarket('resolves')] }

    const loan = await borrow(100)

    expect(loan.amount).toBe(100)
    expect(loan.distributed.map((d) => d.contractId)).toEqual(['stays'])
    // Paid and recorded once, though it took two attempts.
    expect(await getBooks()).toEqual({
      balance: 100,
      claimed: false,
      txns: [{ category: 'MARGIN_LOAN', amount: 100 }],
      owed: [{ key: 'stays', free: 0, margin: 100 }],
    })
    // Interest starts on that position alone.
    expect(await rows(`select contract_id from user_contract_loans`)).toEqual([
      { contract_id: 'stays' },
    ])
  })

  it('gets none of a margin loan when only its answer resolves', async () => {
    await seedMarket('set', ['open', 'resolves'])
    await seedPosition('set', 1000, { answerId: 'open' })
    await seedPosition('set', 1000, { answerId: 'resolves' })
    interruption = { at: LOAN_WRITES, steps: [() => resolveAnswer('resolves')] }

    await borrow(100)

    const { balance, owed } = await getBooks()
    expect(balance).toBe(100)
    expect(owed).toEqual([{ key: 'open', free: 0, margin: 100 }])
  })

  it('gets none of a daily free loan', async () => {
    await seedMarket('stays')
    await seedMarket('resolves')
    await seedPosition('stays', 1000)
    await seedPosition('resolves', 1000)
    interruption = { at: LOAN_WRITES, steps: [() => resolveMarket('resolves')] }

    await claim()

    // 1% of the position that is left.
    expect(await getBooks()).toEqual({
      balance: 10,
      claimed: true,
      txns: [{ category: 'LOAN', amount: 10 }],
      owed: [{ key: 'stays', free: 10, margin: 0 }],
    })
  })

  it('refuses the loan when no other position is left', async () => {
    await seedMarket('resolves')
    await seedPosition('resolves', 1000)
    interruption = { at: LOAN_WRITES, steps: [() => resolveMarket('resolves')] }

    await expect(borrow(100)).rejects.toMatchObject({
      code: 400,
      message: expect.stringContaining('No eligible markets'),
    })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })

  it('pays nothing when markets keep resolving on every attempt', async () => {
    const ids = ['a', 'b', 'c', 'd']
    for (const id of ids) {
      await seedMarket(id)
      await seedPosition(id, 1000)
    }
    interruption = {
      at: LOAN_WRITES,
      steps: ['a', 'b', 'c'].map((id) => () => resolveMarket(id)),
    }

    await expect(borrow(100)).rejects.toMatchObject({
      code: 409,
      message: expect.stringContaining('Please try again'),
    })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })
})

describe('recording a loan', () => {
  // Rows that a loan could be lost on, taken from someone else, or collected
  // from twice. It goes on the others.
  const setData = (key: string, data: string) =>
    `update user_contract_metrics set data = ${data}
     where coalesce(answer_id, contract_id) = '${key}'`
  describe.each([
    [
      "copy of its answer's id is missing",
      setData('a2', `data - 'answerId'`),
      ['a1', 'x', 'y'],
    ],
    // Nor does the other position: this row could be written over it.
    [
      "copy of its answer's id is another position's",
      setData('a2', `data || '{"answerId": "a1"}'`),
      ['x', 'y'],
    ],
    [
      "copy of its answer's id is wrong",
      setData('a2', `data || '{"answerId": "none"}'`),
      ['a1', 'x', 'y'],
    ],
    // A trade wouldn't find it, and would start the position over.
    [
      "copy doesn't say it has no answer, on a binary market",
      setData('y', `data - 'answerId'`),
      ['a1', 'a2', 'x'],
    ],
    [
      'copy has an answer, on a binary market',
      setData('y', `data || '{"answerId": "none"}'`),
      ['a1', 'a2', 'x'],
    ],
    [
      "copy of its market's id is another position's",
      setData('y', `data || '{"contractId": "x"}'`),
      ['a1', 'a2'],
    ],
    [
      "copy of its market's id is wrong",
      setData('y', `data || '{"contractId": "none"}'`),
      ['a1', 'a2', 'x'],
    ],
    [
      "copy of its owner's id is someone else's",
      setData('y', `data || '{"userId": "someone else"}'`),
      ['a1', 'a2', 'x'],
    ],
    ['data is empty', setData('y', `'{}'`), ['a1', 'a2', 'x']],
    [
      "copy of its answer's id is a number",
      `update answers set id = '2' where id = 'a2';
       update user_contract_metrics
       set answer_id = '2', data = data || '{"answerId": 2}'
       where answer_id = 'a2'`,
      ['a1', 'x', 'y'],
    ],
    // Production copies the second row's loans over the first's.
    [
      'market is binary, but that has a second row with an answer',
      `insert into user_contract_metrics (user_id, contract_id, answer_id, data)
       select user_id, contract_id, 'undefined', data || '{"answerId": "undefined"}'
       from user_contract_metrics where contract_id = 'y'`,
      ['a1', 'a2', 'x'],
    ],
    [
      'market has another as its id',
      `update contracts set data = data || '{"id": "x"}' where id = 'y'`,
      ['a1', 'a2', 'x'],
    ],
    [
      'market has the same wrong id as it does',
      `update contracts set data = data || '{"id": "old"}' where id = 'y';
       ${setData('y', `data || '{"contractId": "old"}'`)}`,
      ['a1', 'a2', 'x'],
    ],
    // Closing one collects no loans.
    [
      'market is a bounty',
      `update contracts
       set data = data - 'prob' || '{"mechanism": "none", "outcomeType": "BOUNTY"}'
       where id = 'y'`,
      ['a1', 'a2', 'x'],
    ],
    // These keep their market from resolving.
    [
      'shares are missing',
      setData('y', `data - 'totalShares'`),
      ['a1', 'a2', 'x'],
    ],
    [
      'shares are text',
      setData('y', `data || '{"totalShares": {"YES": "2000"}}'`),
      ['a1', 'a2', 'x'],
    ],
    [
      "neighbour's shares, on another answer, are missing",
      setData('a2', `data - 'totalShares'`),
      ['x', 'y'],
    ],
    [
      'market has no copy of its answers',
      `update contracts set data = data - 'answers' where id = 'set'`,
      ['x', 'y'],
    ],
    ['answer is gone', `delete from answers where id = 'a2'`, ['a1', 'x', 'y']],
    [
      "answer is another market's",
      `update answers set contract_id = 'x' where id = 'a2'`,
      ['a1', 'x', 'y'],
    ],
  ])('a position whose %s', (_, breakRow, takeLoans) => {
    beforeEach(async () => {
      await seedMarket('x')
      await seedMarket('y')
      await seedMarket('set', ['a1', 'a2'])
      await seedPosition('x', 1000)
      await seedPosition('y', 1000)
      await seedPosition('set', 1000, { answerId: 'a1' })
      await seedPosition('set', 1000, { answerId: 'a2' })
      await rows(breakRow)
    })

    it.each(loans)('takes none of %s', async (_, take) => {
      await take()

      const { balance, owed } = await getBooks()
      expect(balance).toBeGreaterThan(0)
      expect(owed.map((o) => o.key)).toEqual(takeLoans)
      expect(sumBy(owed, (o) => o.free + o.margin)).toBeCloseTo(balance, 9)
    })

    it('is not in the daily free loan on offer', async () => {
      const limits = await getLimits()
      const offer = await getFreeLoanAvailable({ userId: USER }, undefined, req)
      await claim()

      const { balance } = await getBooks()
      expect(limits).toMatchObject({ freeLoanAvailable: balance })
      expect(offer).toMatchObject({ available: balance })
    })
  })

  it("values no position by another market's price", async () => {
    await seedMarket('x')
    await seedMarket('y')
    await seedMarket('z')
    // 2,000 shares at 1%, on a market whose id another one at 90% has a copy of.
    await seedPosition('x', 20, { totalShares: { YES: 2000 } })
    await seedPosition('y', 1000)
    await seedPosition('z', 1000)
    await db.exec(`
      update contracts set data = data || '{"prob": 0.01}' where id = 'x';
      update contracts set data = data || '{"prob": 0.9, "id": "x"}' where id = 'y';
    `)

    // Half of x's 20 and of z's 1000.
    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 510 })
    await borrow(102)
    expect((await getBooks()).owed).toEqual([
      { key: 'x', free: 0, margin: 2 },
      { key: 'z', free: 0, margin: 100 },
    ])
  })

  // Going by the copies would leave the position out, and its debt with it.
  it.each([
    [
      "copy of its market's id is wrong",
      'data',
      `data || '{"contractId": "old"}'`,
    ],
    ["market has another's id", `data || '{"id": "x"}'`, 'data'],
    [
      'market has the same wrong id as it does',
      `data || '{"id": "old"}'`,
      `data || '{"contractId": "old"}'`,
    ],
    [
      'market has no id, and neither does it',
      `data - 'id'`,
      `data - 'contractId'`,
    ],
  ])(
    'counts what is owed on a position whose %s',
    async (_, market, position) => {
      for (const id of ['x', 'y']) await seedMarket(id)
      await seedPosition('x', 1000)
      await seedPosition('y', 100, { marginLoan: 500 })
      await rows(`
      update contracts set data = ${market} where id = 'y';
      update user_contract_metrics set data = ${position}
      where contract_id = 'y'`)

      expect(await getLimits()).toMatchObject({
        portfolioValue: 1100,
        equity: 600,
        currentLoan: 500,
        available: 100,
        availableToday: 60,
        marginLoanCapacity: 500,
      })
      expect(
        await getFreeLoanAvailable({ userId: USER }, undefined, req)
      ).toMatchObject({ totalLoan: 500, maxLoan: 600, dailyLimit: 60 })
      await expect(borrow(61)).rejects.toMatchObject({
        message: expect.stringContaining('Daily loan limit exceeded'),
      })
    }
  )

  it.each(loans)('does not pay %s it cannot record', async (_, take) => {
    for (const id of ['stays', 'goes']) {
      await seedMarket(id)
      await seedPosition(id, 1000)
    }
    interruption = {
      at: LOAN_WRITES,
      steps: [
        () =>
          commitElsewhere(
            `delete from user_contract_metrics where contract_id = 'goes'`
          ),
      ],
    }

    await expect(take()).rejects.toThrow('recorded on 1 of its 2 positions')
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })
})

describe('request-loan', () => {
  it('pays out exactly what the positions owe', async () => {
    for (const id of ['x', 'y', 'z']) {
      await seedMarket(id)
      await seedPosition(id, 1000)
    }

    const loan = await borrow(50)

    expect(loan.amount).toBe(50)
    // Compared in Postgres, as the decimals it keeps. Three doubles of 50 / 3
    // came to 49.999999999999992.
    const [exact] = await rows(`
      select sum(margin_loan) = 50 as owed,
        sum((data->>'marginLoan')::numeric) = 50 as owed_in_data,
        (select balance = 50 from users) as paid,
        (select amount = 50 from txns) as recorded
      from user_contract_metrics`)
    expect(exact).toEqual({
      owed: true,
      owed_in_data: true,
      paid: true,
      recorded: true,
    })
  })

  it('lends whole millionths, and says how much', async () => {
    await seedMarket('m')
    await seedPosition('m', 1000)

    const loan = await borrow(1.2345678)

    expect(loan.amount).toBe(1.234567)
    expect(await getBooks()).toEqual({
      balance: 1.234567,
      claimed: false,
      txns: [{ category: 'MARGIN_LOAN', amount: 1.234567 }],
      owed: [{ key: 'm', free: 0, margin: 1.234567 }],
    })
  })

  it('refuses an amount too small to split', async () => {
    await seedMarket('m')
    await seedPosition('m', 1000)

    await expect(borrow(1e-7)).rejects.toMatchObject({
      code: 400,
      message: 'Loan amount is too small',
    })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })

  it('values every position at the same moment', async () => {
    await seedEquity(10_000)
    await seedMarket('binary')
    await seedMarket('set', ['answer'])
    await seedPosition('binary', 500)
    await seedPosition('set', 500, { answerId: 'answer' })
    // 1000 shares of each, worth 1000 together both before and after these
    // trades. Reading one before and one after made them worth 1600.
    await setProb('binary', 0.8)
    await setAnswerProb('answer', 0.2)
    interruption = {
      at: ANSWERS_READ,
      steps: [
        async () => {
          await setProb('binary', 0.2)
          await setAnswerProb('answer', 0.8)
        },
      ],
    }

    await expect(borrow(800)).rejects.toMatchObject({
      code: 400,
      message: expect.stringContaining('50% of its current value'),
    })
    expect(await getBooks()).toEqual(NOTHING_PAID)
    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 500 })
  })

  it('lends all the room it shows, and none past it', async () => {
    await seedEquity(1000)
    await seedMarket('m')
    // Worth 4.02, so it can owe 2.01.
    await seedPosition('m', 4.02, { loan: 1.01 })
    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 1 })

    await expect(borrow(1.01)).rejects.toMatchObject({
      message: expect.stringContaining('Available: 1.00'),
    })
    await borrow(1)

    expect((await getBooks()).owed).toEqual([
      { key: 'm', free: 1.01, margin: 1 },
    ])
    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 0 })
  })

  // Worked out in doubles, both come to 0.9999999999999998: 1 - 0.8 is a bit
  // less than 0.2, and 1.4 × 0.75 a bit less than 1.05.
  it.each([
    ['10 NO shares at 80%', 'supporter-basic', 0.8, { NO: 10 }, 0],
    ['M$1.40 at 75%, M$0.05 owed', 'supporter-premium', 0.7, { YES: 2 }, 0.05],
  ])('lends the last M$1 on %s', async (_, tier, prob, totalShares, loan) => {
    await seedEquity(1000)
    await seedMarket('m')
    await setProb('m', prob)
    await seedPosition('m', 1, { totalShares, loan })
    await rows('update user_entitlements set entitlement_id = $1', [tier])

    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 1 })
    expect((await borrow(1)).amount).toBe(1)
    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 0 })
  })

  // In doubles 1 - 0.9955 is 5e-17 too low, and 1 - 0.9964 as much too high.
  // Times this many shares, the room was a millionth short and a millionth over.
  it.each([
    ['20 billion NO shares at 99.55%', 20_000_000_000, 0.9955],
    ['25 billion NO shares at 99.64%', 25_000_000_000, 0.9964],
  ])('lends exactly the room on %s', async (_, shares, prob) => {
    await seedEquity(1000)
    await seedMarket('m')
    await setProb('m', prob)
    await seedPosition('m', 90_000_000, {
      totalShares: { NO: shares },
      marginLoan: 44_999_999,
    })
    // From the shares, the probability and the debt that Postgres has.
    const getExactRoom = async () => {
      const [{ room }] = await rows<{ room: number }>(
        `select (m.data->'totalShares'->>'NO')::numeric
           * (1 - (c.data->>'prob')::numeric) * 0.5 - m.margin_loan as room
         from user_contract_metrics m join contracts c on c.id = m.contract_id
         where c.id = 'm'`
      )
      return room
    }

    expect(await getExactRoom()).toBe(1)
    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 1 })
    expect((await borrow(1)).amount).toBe(1)
    expect(await getExactRoom()).toBe(0)
  })

  // unresolve restores an answer's price from its pools in SQL, to twenty
  // digits. Taking what a double keeps of these from 1 left a millionth too
  // much room, and one too little.
  it.each([
    [4, 379, 9_192_000_000],
    [8, 727, 8_820_000_000],
  ])(
    'lends the room at a price of pools %d and %d',
    async (yes, no, shares) => {
      await seedEquity(1000)
      await rows(
        `update user_entitlements set entitlement_id = 'supporter-premium'`
      )
      await seedMarket('set', ['answer'])
      await rows(
        `update answers set pool_yes = $1, pool_no = $2,
         prob = (p * $2) / ((1 - p) * $1 + p * $2)`,
        [yes, no]
      )
      await seedPosition('set', 96_000_000, {
        answerId: 'answer',
        totalShares: { NO: shares },
        marginLoan: 71_999_999,
      })

      expect(await getLimits()).toMatchObject({ marginLoanCapacity: 1 })
      expect((await borrow(1)).amount).toBe(1)
      const [owed] = await rows(
        `select abs(margin_loan - $1 * (1 - prob) * 0.75) < 1e-9 as at_cap
       from user_contract_metrics m join answers a on a.id = m.answer_id`,
        [shares]
      )
      expect(owed).toEqual({ at_cap: true })
    }
  )

  it('lends the last M$1 that several positions share', async () => {
    await seedEquity(1000)
    await rows(`update user_entitlements set entitlement_id = 'supporter-plus'`)
    for (const id of ['x', 'y', 'z']) {
      await seedMarket(id)
      // It can owe two thirds of this, 33.333333 and a bit.
      await seedPosition(id, 50)
    }
    await borrow(99)

    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 1 })
    expect((await borrow(1)).amount).toBe(1)
    const { balance, owed } = await getBooks()
    expect(balance).toBe(100)
    expect(owed.map((o) => o.margin).sort()).toEqual([
      33.333333, 33.333333, 33.333334,
    ])
  })

  // Their fractions of a millionth come to almost six. Leaving out what might
  // be a rounding, of positions this big, made that five and hid the M$1.
  it('lends the last M$1 that six positions of M$100M share', async () => {
    await seedEquity(1000)
    for (const [i, room] of [0.16, 0.16, 0.16, 0.16, 0.18, 0.18].entries()) {
      await seedMarket(`m${i}`)
      await seedPosition(`m${i}`, 100_000_000, {
        marginLoan: 50_000_000 - room,
      })
    }

    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 1 })
    expect((await borrow(1)).amount).toBe(1)
    const { owed } = await getBooks()
    expect(owed.map((o) => o.margin)).toEqual(Array(6).fill(50_000_000))
    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 0 })
  })

  it('counts every digit the database has of a loan', async () => {
    await seedEquity(1000)
    await seedMarket('m')
    await seedPosition('m', 100_000_000)
    // As a number this reads back as 49999998.9999995, which leaves room for
    // another millionth.
    await rows(
      `update user_contract_metrics set margin_loan = 49999998.9999995000000001
       where contract_id = 'm'`
    )

    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 1 })
  })

  it('stays within a millionth of the cap, one loan after another', async () => {
    await seedEquity(1000)
    await seedMarket('m')
    // Worth 4.60, so it can owe 2.30. After the first loan Postgres has
    // 1.30000000000000004, which reads back as 1.3.
    await seedPosition('m', 4.6, { marginLoan: 0.30000000000000004 })

    await borrow(1)
    await borrow(1)

    expect(await getLimits()).toMatchObject({ marginLoanCapacity: 0 })
    await expect(borrow(0.000001)).rejects.toMatchObject({ code: 400 })
    const [owed] = await rows(
      `select margin_loan between 2.3 and 2.300001 as at_cap
       from user_contract_metrics where contract_id = 'm'`
    )
    expect(owed).toEqual({ at_cap: true })
  })

  it('rounds the amount it says is available down', async () => {
    await seedEquity(1000)
    await seedMarket('m')
    // It can owe 33.338.
    await seedPosition('m', 66.676)

    await expect(borrow(50)).rejects.toMatchObject({
      message: expect.stringContaining('Available: 33.33'),
    })
    expect((await borrow(33.33)).amount).toBe(33.33)
  })

  it('counts what is owed on a position it cannot value', async () => {
    await seedMarket('m')
    await seedMarket('set', ['answer'])
    await seedPosition('m', 1000)
    await seedPosition('set', 500, { answerId: 'missing', loan: 200 })

    expect(await getLimits()).toMatchObject({
      portfolioValue: 1000,
      currentLoan: 200,
      equity: 800,
      available: 600,
      availableToday: 80,
    })
    await expect(borrow(81)).rejects.toMatchObject({
      message: expect.stringContaining('Available today: 80.00'),
    })
    expect((await borrow(80)).amount).toBe(80)
  })

  it.each([
    'null',
    "'NaN'",
    "'Infinity'",
    '10',
    '-1',
    // As a number, this is 1.
    '1.000000000000000000001',
  ])(
    'lends on the other positions when an answer has %s for a price',
    async (prob) => {
      await seedMarket('m')
      await seedMarket('set', ['unpriced'])
      await seedPosition('m', 100)
      await seedPosition('set', 100, { answerId: 'unpriced', marginLoan: 2 })
      await rows(`update answers set prob = ${prob}`)

      expect(await getLimits()).toMatchObject({
        equity: 98,
        availableToday: 9.8,
        marginLoanCapacity: 50,
      })
      expect((await borrow(1)).amount).toBe(1)
      expect((await getBooks()).owed).toEqual([
        { key: 'm', free: 0, margin: 1 },
        { key: 'unpriced', free: 0, margin: 2 },
      ])
    }
  )

  // It takes a free loan if its market can still resolve.
  it.each([
    ['a price over 1', `data || '{"prob": 20}'`, 'data', 1],
    ['a price under 0', `data || '{"prob": -0.5}'`, 'data', 1],
    ['a price that is text', `data || '{"prob": "0.5"}'`, 'data', 1],
    // A bounty has none. In a sum it makes the whole portfolio's value NaN.
    ['no price', `data - 'prob'`, 'data', 1],
    ['no price or id', `data - 'prob' - 'id'`, 'data', 0],
    [
      'shares that are text',
      'data',
      `data || '{"totalShares": {"YES": 200, "NO": "-180"}}'`,
      0,
    ],
    ['no shares', 'data', `data - 'totalShares'`, 0],
    ['no shares, nor an id', `data - 'id'`, `data - 'totalShares'`, 0],
  ])(
    'counts what is owed on a position with %s, and lends on the others',
    async (_, market, position, free) => {
      await seedMarket('good')
      await seedMarket('bad')
      await seedPosition('good', 1000)
      await seedPosition('bad', 100, { marginLoan: 20 })
      await rows(`
        update contracts set data = ${market} where id = 'bad';
        update user_contract_metrics set data = ${position}
        where contract_id = 'bad'`)

      expect(await getLimits()).toMatchObject({
        portfolioValue: 1000,
        equity: 980,
        currentLoan: 20,
        available: 960,
        availableToday: 98,
        marginLoanCapacity: 500,
      })
      expect(
        await getFreeLoanAvailable({ userId: USER }, undefined, req)
      ).toMatchObject({ totalLoan: 20, maxLoan: 980, dailyLimit: 98 })
      await claim()
      await borrow(50)
      expect((await getBooks()).owed).toEqual([
        { key: 'bad', free, margin: 20 },
        { key: 'good', free: 10, margin: 50 },
      ])
    }
  )

  // Some rows have one by mistake.
  it('adds no equity for a negative loan on a position without a value', async () => {
    await seedMarket('good')
    await seedMarket('bad')
    await seedPosition('good', 1000)
    await seedPosition('bad', 100, { loan: -50 })
    await rows(`update contracts set data = data - 'prob' where id = 'bad'`)

    expect(await getLimits()).toMatchObject({ equity: 1000, currentLoan: 0 })
    expect(
      await getFreeLoanAvailable({ userId: USER }, undefined, req)
    ).toMatchObject({ maxLoan: 1000, dailyLimit: 100 })
  })

  // Margin loans go by the live answers. The free loan goes by their copy.
  it.each([
    [`data - 'id' - 'answers'`, 0],
    [`data || '{"answers": {}}'`, 0],
    [`data || '{"answers": [null]}'`, 0],
    [`data || '{"answers": [null, {"id": "answer", "prob": 0.1}]}'`, 180],
  ])(
    "does with whatever there is of a market's copies: %s",
    async (data, maxLoan) => {
      await seedMarket('set', ['answer'])
      await seedPosition('set', 1000, { answerId: 'answer', marginLoan: 20 })
      await rows(`update contracts set data = ${data}`)

      expect(await getLimits()).toMatchObject({ equity: 980, currentLoan: 20 })
      expect(
        await getFreeLoanAvailable({ userId: USER }, undefined, req)
      ).toMatchObject({ totalLoan: 20, maxLoan })
    }
  )

  it.each([
    [0, 0],
    [1, 200],
  ])('takes a price of %d as it is', async (prob, value) => {
    await seedMarket('m')
    await seedMarket('binary')
    await seedMarket('set', ['answer'])
    await seedPosition('m', 100)
    await seedPosition('binary', 100, { marginLoan: 2 })
    await seedPosition('set', 100, { answerId: 'answer', marginLoan: 2 })
    await setProb('binary', prob)
    await setAnswerProb('answer', prob)

    expect(await getLimits()).toMatchObject({
      portfolioValue: 100 + 2 * value,
      equity: 96 + 2 * value,
      marginLoanCapacity: 50 + 2 * Math.max(0, value / 2 - 2),
    })
  })

  it('does not lend against a negative loan', async () => {
    await seedMarket('good')
    await seedMarket('bad')
    await seedPosition('good', 1000)
    await seedPosition('bad', 100, { loan: -50 })

    // A tenth of the 1100 the positions are worth. Netted in, the negative
    // loan made that 115 and showed the user 50 in credit.
    expect(await getLimits()).toMatchObject({
      equity: 1100,
      portfolioValue: 1100,
      currentLoan: 0,
      available: 1100,
      availableToday: 110,
    })
    await expect(borrow(111)).rejects.toMatchObject({
      code: 400,
      message: expect.stringContaining('Daily loan limit exceeded'),
    })
    expect((await getBooks()).balance).toBe(0)

    await borrow(110)
    const { balance, owed } = await getBooks()
    expect(balance).toBe(110)
    // All of it on the good position; the bad row is left as it was.
    expect(owed).toEqual([
      { key: 'bad', free: -50, margin: 0 },
      { key: 'good', free: 0, margin: 110 },
    ])
  })
})

describe('the daily free loan on offer', () => {
  // The copy of an answer's probability on its market is a minute behind. The
  // claim goes by it, and the limits of a margin loan by the live one.
  it.each([
    [0.49, 0.5],
    [0.5, 0.49],
  ])('is what a claim pays with a copy at %d of %d', async (copy, live) => {
    await seedMarket('set', ['answer'])
    await seedPosition('set', 1000, { answerId: 'answer' })
    await rows(
      `update contracts set data = data || '{"answers": [{"id": "answer", "prob": ${copy}}]}'`
    )
    await setAnswerProb('answer', live)
    // Borrowed today and paid back: all but M$2 of a tenth of 1000.
    await rows(
      `insert into txns (amount, category, from_id, from_type, to_id, to_type, token)
       values (98, 'MARGIN_LOAN', 'BANK', 'BANK', '${USER}', 'USER', 'M$')`
    )

    const limits = await getLimits()
    const offer = await getFreeLoanAvailable({ userId: USER }, undefined, req)
    const claimed = copy === 0.5 ? 2 : 0

    expect(limits).toMatchObject({
      freeLoanAvailable: expect.closeTo(claimed, 9),
      canClaimFreeLoan: claimed > 0,
    })
    expect(offer).toMatchObject({ available: expect.closeTo(claimed, 9) })
    if (claimed)
      expect(await claim()).toMatchObject({
        amount: expect.closeTo(claimed, 9),
      })
    else await expect(claim()).rejects.toMatchObject({ code: 400 })
  })

  // Added up by position, what is owed here comes to 199.5, which leaves M$1
  // under the limit of 200.5. By kind of loan it's a rounding more.
  it('agrees with a claim, to the last digit', async () => {
    for (const id of ['x', 'y', 'z']) await seedMarket(id)
    await seedPosition('x', 150, { loan: 11.4, marginLoan: 101.9 })
    await seedPosition('y', 150, { loan: 5.5, marginLoan: 80.7 })
    await seedPosition('z', 100)

    const limits = await getLimits()
    const offer = await getFreeLoanAvailable({ userId: USER }, undefined, req)

    expect(offer).toMatchObject({ available: expect.closeTo(1, 9) })
    expect(limits).toMatchObject({
      freeLoanAvailable: (offer as { available: number }).available,
      canClaimFreeLoan: false,
    })
    expect(offer).toMatchObject({ canClaim: false })
    await expect(claim()).rejects.toMatchObject({ code: 400 })
  })
})

describe('repaying a loan', () => {
  // Valuing every position would throw at the one without shares.
  it.each([
    ['all loans', undefined],
    ["one market's loan", 'good'],
  ])(
    'shows and pays %s beside a position without shares',
    async (_, contractId) => {
      await seedMarket('good')
      await seedMarket('bad')
      await seedPosition('good', 1000)
      await seedPosition('bad', 100)
      await rows(
        `update user_contract_metrics set data = data - 'totalShares'
         where contract_id = 'bad'`
      )
      await borrow(50)

      expect(await getTotalLoanAmount({}, auth, req)).toEqual({
        totalOwed: expect.closeTo(50, 6),
      })
      expect(
        await getMarketLoanMax({ contractId: 'good' }, auth, req)
      ).toMatchObject({ currentLoan: 50, aggregateLimit: 950 })
      await repayLoan({ amount: 50, contractId }, auth, req)

      const { balance, owed } = await getBooks()
      expect(balance).toBe(0)
      expect(sumBy(owed, (o) => o.free + o.margin)).toBeCloseTo(0, 6)
    }
  )
})

describe('collecting a loan', () => {
  // As the resolver does: read the positions, and write them back.
  const readForResolving = async (contractId: string, answerId?: string) => {
    const [{ data }] = await rows<{ data: MarketContract }>(
      `select data from contracts where id = $1`,
      [contractId]
    )
    const { contractMetrics } = await getContractAndMetricsAndLiquidities(
      client as unknown as SupabaseTransaction,
      data,
      answerId
    )
    return contractMetrics
  }

  it('goes by the ids the loan was written by', async () => {
    await seedMarket('set', ['a1', 'a2'])
    await seedPosition('set', 1000, { answerId: 'a1', marginLoan: 50 })
    await seedPosition('set', 0, { answerId: 'a2', loan: 5 })
    await rows(
      `update user_contract_metrics set data = data ||
         '{"userId": "someone else", "contractId": "y", "answerId": "a1"}'
       where answer_id = 'a2'`
    )

    const metrics = await readForResolving('set', 'a2')
    expect(metrics).toMatchObject([
      { userId: USER, contractId: 'set', answerId: 'a2', loan: 5 },
    ])
    // With the other position's ids, this overwrote it, loan and all.
    await rows(bulkUpdateContractMetricsQuery(metrics))
    expect((await getBooks()).owed).toEqual([
      { key: 'a1', free: 0, margin: 50 },
      { key: 'a2', free: 5, margin: 0 },
    ])
  })

  // The resolver looks a binary position up without an answer, and fails to
  // settle a cash market when it finds none.
  it.each([
    ["the row's own", null, 'none'],
    ['the copy', 'undefined', null],
  ])(
    'reads a binary position without an answer if %s has none',
    async (_, own, copy) => {
      await seedMarket('y')
      await seedPosition('y', 1000, { loan: 5 })
      await rows(
        `update user_contract_metrics set answer_id = $1, data = data || $2`,
        [own, { answerId: copy }]
      )

      expect(await readForResolving('y')).toMatchObject([
        { contractId: 'y', answerId: null, loan: 5 },
      ])
    }
  )

  it("reads an answer's id as text", async () => {
    await seedMarket('set', ['1'])
    await seedPosition('set', 1000, { answerId: '1', loan: 5 })
    await rows(
      `update user_contract_metrics set data = data || '{"answerId": 1}'`
    )

    expect(await readForResolving('set', '1')).toMatchObject([
      { answerId: '1', loan: 5 },
    ])
  })

  // Half of all rows are a binary position without the key. Code such as
  // isSummary can tell that from null, so it isn't filled in.
  it.each(['data', `data - 'answerId'`])(
    'takes a position with the right ids as it is: %s',
    async (data) => {
      await seedMarket('y')
      await seedPosition('y', 1000, { loan: 1, marginLoan: 2 })
      const [stored] = await rows<{ data: unknown }>(
        `update user_contract_metrics set data = ${data} returning data`
      )

      expect(await readForResolving('y')).toStrictEqual([stored.data])
    }
  )
})

describe('switching loans off', () => {
  it.each(loans)('stops %s that is waiting its turn', async (_, take) => {
    await seedMarket('m')
    await seedPosition('m', 1000)
    interruption = { at: USER_LOCK, steps: [switchLoansOff] }

    await expect(take()).rejects.toMatchObject({ code: 503 })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })

  it.each(loans)('stops %s that is already being made', async (_, take) => {
    await seedMarket('m')
    await seedPosition('m', 1000)
    interruption = { at: LOAN_WRITES, steps: [switchLoansOff] }

    await expect(take()).rejects.toMatchObject({ code: 503 })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })

  it.each(loans)(
    'stops %s before looking at anything else',
    async (_, take) => {
      await switchLoansOff()
      // No position to lend on, which would be a 400.
      await expect(take()).rejects.toMatchObject({ code: 503 })
    }
  )

  // PGlite can't have another session wait for this one, so this checks that
  // the transaction that paid the loan locked the switch, as its last step and
  // with a lock that another loan can't share.
  it.each(loans)('has to wait for %s to commit', async (_, take) => {
    await seedMarket('m')
    await seedPosition('m', 1000)

    await take()

    expect(lastStatement).toMatch(/'LOAN'\s+for no key update$/)
    expect(
      await rows(
        'select s.xmax = t.xmin as held from system_trading_status s, txns t'
      )
    ).toEqual([{ held: true }])
  })

  it.each(loans)('allows %s when it was never done', async (_, take) => {
    await db.exec('truncate system_trading_status')
    await seedMarket('m')
    await seedPosition('m', 1000)

    await take()

    expect((await getBooks()).txns).toHaveLength(1)
    // There is a row now, which switching loans off has to wait for.
    expect(await rows('select * from system_trading_status')).toEqual([
      { token: 'LOAN', status: true },
    ])
  })

  it.each(loans)('stops %s that has to be planned again', async (_, take) => {
    await seedMarket('stays')
    await seedMarket('resolves')
    await seedPosition('stays', 1000)
    await seedPosition('resolves', 1000)
    interruption = {
      at: LOAN_WRITES,
      steps: [
        async () => {
          await resolveMarket('resolves')
          await switchLoansOff()
        },
      ],
    }

    await expect(take()).rejects.toMatchObject({ code: 503 })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })
})

describe('getUnresolvedContractMetricsContractsAnswers', () => {
  it('reads the same in one statement as in three', async () => {
    await seedMarket('binary')
    await seedMarket('set', ['a', 'b', 'resolved'])
    await seedMarket('gone')
    await seedPosition('binary', 1000 / 3, { loan: 0.1 })
    await seedPosition('set', 20, { answerId: 'a', loan: 1.01 })
    await seedPosition('set', 30, { answerId: 'b' })
    await seedPosition('set', 40, { answerId: 'resolved', loan: 5 })
    await seedPosition('gone', 50, { loan: 5 })
    await resolveMarket('gone')
    await resolveAnswer('resolved')
    // Everything a value could lose on its way through JSON.
    await db.exec(`
      update contracts set
        data = data || '{"question": "Will \\"it\\" — é 🎄\\n?", "prob": 0.12345678901234568}',
        importance_score = 0.1234567890123456789, view_count = 9007199254740991,
        home_page_score_adjustment = -1e-7, boosted = null,
        home_page_score_adjustment_expires_at = '2027-01-02 03:04:05.678901+10:30';
      update answers set
        text = 'Yes, "really" \\ 🎄', prob = 0.98765432109876543,
        pool_yes = 123456.789012345678, created_time = '2026-12-22 01:02:03.999999+00',
        midpoint = null;
      update user_contract_metrics set margin_loan = 0.30000000000000004;
    `)

    const pg = client as unknown as SupabaseDirectClient
    const byId = async (oneSnapshot: boolean) => {
      const loaded = await getUnresolvedContractMetricsContractsAnswers(
        pg,
        [USER],
        { oneSnapshot, exact: true }
      )
      return {
        ...loaded,
        metrics: sortBy(loaded.metrics, ['contractId', 'answerId']),
        contracts: sortBy(loaded.contracts, 'id'),
        answers: sortBy(loaded.answers, 'id'),
      }
    }
    const one = await byId(true)

    expect(one).toEqual(await byId(false))
    expect(one.contracts.map((c) => c.id)).toEqual(['binary', 'set'])
    expect(one.answers.map((a) => a.id)).toEqual(['a', 'b'])
    // Every digit, also of what a number can't keep.
    expect(one.answers[0].exactProb).toBe('0.98765432109876543')
    expect(one.metrics.map((m) => m.exactDebt)).toEqual([
      '0.40000000000000004',
      '1.31000000000000004',
      '0.30000000000000004',
    ])
    expect(one.metrics.map((m) => m.answerId)).toEqual([null, 'a', 'b'])
  })
})
