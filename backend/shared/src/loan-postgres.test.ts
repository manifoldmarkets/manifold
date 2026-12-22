jest.mock('shared/websockets/helpers')
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual<typeof import('shared/supabase/init')>(
    'shared/supabase/init'
  )
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})

import { PGlite } from '@electric-sql/pglite'
import { claimFreeLoan } from 'api/claim-free-loan'
import { getNextLoanAmount } from 'api/get-next-loan-amount'
import { requestLoan } from 'api/request-loan'
import { getDefaultMetric } from 'common/calculate-metrics'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'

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
const LOAN_WRITES = /update users as u/
let interruption: { at: RegExp; steps: (() => Promise<unknown>)[] } | undefined

const exec = async (sql: string, values?: unknown) => {
  if (interruption?.at.test(sql)) await interruption.steps.shift()?.()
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
  multi: async (sql: string, values?: unknown) =>
    (await exec(sql, values)).map((result) => result.rows),
  tx: async (...args: unknown[]) => {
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
      loan numeric not null default 0, margin_loan numeric not null default 0
    );
    create unique index on user_contract_metrics
      (user_id, contract_id, coalesce(answer_id, ''));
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

// A position worth `value` at the market's 50%, bought for as much.
const seedPosition = async (
  contractId: string,
  value: number,
  options: { answerId?: string; loan?: number } = {}
) => {
  const { answerId = null, loan = 0 } = options
  await rows(
    `insert into user_contract_metrics (user_id, contract_id, answer_id, data, loan)
     values ($1, $2, $3, $4, $5)`,
    [
      USER,
      contractId,
      answerId,
      {
        ...getDefaultMetric(USER, contractId, answerId),
        totalShares: { YES: value * 2 },
        payout: value,
        invested: value,
        loan,
      },
      loan,
    ]
  )
}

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

  it('refuses an amount too small to split', async () => {
    await seedMarket('m')
    await seedPosition('m', 1000)

    await expect(borrow(1e-7)).rejects.toMatchObject({
      code: 400,
      message: 'Loan amount is too small',
    })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })

  it('stops when loans are switched off while it waits its turn', async () => {
    await seedMarket('m')
    await seedPosition('m', 1000)
    interruption = {
      at: USER_LOCK,
      steps: [
        () =>
          commitElsewhere(
            `update system_trading_status set status = false where token = 'LOAN'`
          ),
      ],
    }

    await expect(borrow(100)).rejects.toMatchObject({ code: 503 })
    expect(await getBooks()).toEqual(NOTHING_PAID)
  })

  it('does not lend against a negative loan', async () => {
    await seedMarket('good')
    await seedMarket('bad')
    await seedPosition('good', 1000)
    await seedPosition('bad', 100, { loan: -50 })

    // A tenth of the 1100 the positions are worth. Netted in, the negative
    // loan made that 115 and showed the user 50 in credit.
    const limits = await getNextLoanAmount({ userId: USER }, undefined, req)
    expect(limits).toMatchObject({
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
