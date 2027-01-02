// The "Profit" in the Friday portfolio email, with the job's real SQL run
// against in-memory PostgreSQL.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  createSupabaseClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  isProd: () => true,
  log: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({
  getContractsDirect: async () => [],
}))
jest.mock('shared/emails', () => ({
  ...jest.requireActual('shared/emails'),
  sendBulkEmails: jest.fn(),
}))

import { getCutoff } from 'common/period'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { orderBy } from 'lodash'
import { sendBulkEmails } from 'shared/emails'
import {
  createSupabaseClient,
  createSupabaseDirectClient,
} from 'shared/supabase/init'
import { sendPortfolioUpdateEmailsToAllUsers } from './weekly-portfolio-emails'

const pgp = pgPromise()
const weekStart = getCutoff('weekly')
let db: PGlite
let metrics: { userId: string; contractId: string; from: any }[]

const rows = async (sql: string, params?: unknown) =>
  (await db.query<any>(pgp.as.format(sql, params))).rows

beforeAll(async () => {
  // Numbers come back as numbers, as they do from the real client.
  db = new PGlite({ parsers: { 1700: parseFloat } })
  await db.exec(`
    create table private_users (id text, data jsonb,
      weekly_portfolio_email_sent boolean default false);
    create table users (id text, name text, data jsonb, created_time timestamptz);
    create table contracts (creator_id text, created_time timestamptz);
    create table user_contract_metrics (user_id text, answer_id text, data jsonb);
    create table user_reactions (content_owner_id text, created_time timestamptz);
    create table user_league_info (user_id text, rank int, division int,
      created_time timestamptz);
    create table user_portfolio_history (user_id text, ts timestamp,
      balance numeric, spice_balance numeric default 0, investment_value numeric,
      total_deposits numeric);
    create table user_portfolio_history_latest (user_id text primary key,
      balance numeric, spice_balance numeric default 0, investment_value numeric,
      total_deposits numeric, last_calculated timestamptz);
    create function ts_to_millis(ts timestamptz) returns bigint language sql
      as 'select (extract(epoch from ts) * 1000)::bigint';
  `)

  const direct = {
    none: rows,
    map: async (sql: string, params: unknown, fn: (row: any) => unknown) =>
      (await rows(sql, params)).map(fn),
  }
  jest.mocked(createSupabaseDirectClient).mockReturnValue(direct as any)
  // The REST client, for the list of best and worst markets.
  const rest = {
    from: () => rest,
    select: () => rest,
    in: () => rest,
    is: () => rest,
    order: async (_column: string, { ascending }: { ascending: boolean }) => ({
      data: orderBy(
        metrics,
        (m) => m.from.week.profit,
        ascending ? 'asc' : 'desc'
      ).map((data) => ({ data })),
    }),
  }
  jest.mocked(createSupabaseClient).mockReturnValue(rest as any)
}, 30_000)

afterAll(() => db.close())

beforeEach(async () => {
  metrics = []
  jest.mocked(sendBulkEmails).mockClear()
  await db.exec(`truncate private_users, users, user_contract_metrics,
    user_portfolio_history, user_portfolio_history_latest`)
})

type Snapshot = { balance: number; invested: number; deposits: number }

const addUser = async (
  id: string,
  marketProfits: number[],
  opts: {
    createdTime?: number
    history?: (Snapshot & { ts: number })[]
    latest?: Snapshot & { calculated?: number }
  } = {}
) => {
  const { createdTime = 0, history = [], latest } = opts
  await rows(`insert into private_users (id, data) values ($1, $2)`, [
    id,
    {
      id,
      email: id,
      notificationPreferences: getDefaultNotificationPreferences(),
    },
  ])
  await rows(`insert into users values ($1, $1, '{}', $2)`, [
    id,
    new Date(createdTime),
  ])
  for (const [i, profit] of marketProfits.entries()) {
    const data = {
      userId: id,
      contractId: `${id}-${i}`,
      from: { week: { profit } },
      lastBetTime: Date.now() - DAY_MS,
    }
    metrics.push(data)
    await rows(`insert into user_contract_metrics values ($1, null, $2)`, [
      id,
      data,
    ])
  }
  for (const h of history) {
    await rows(
      `insert into user_portfolio_history
        (user_id, ts, balance, investment_value, total_deposits)
       values ($1, $2, $3, $4, $5)`,
      [id, new Date(h.ts).toISOString(), h.balance, h.invested, h.deposits]
    )
  }
  if (latest) {
    await rows(
      `insert into user_portfolio_history_latest
        (user_id, last_calculated, balance, investment_value, total_deposits)
       values ($1, $2, $3, $4, $5)`,
      [
        id,
        new Date(latest.calculated ?? Date.now()),
        latest.balance,
        latest.invested,
        latest.deposits,
      ]
    )
  }
}

const emailedProfits = async () => {
  await sendPortfolioUpdateEmailsToAllUsers()
  const [, , emails] = jest.mocked(sendBulkEmails).mock.calls[0]
  return Object.fromEntries(emails.map(([to, data]) => [to, data.profit]))
}

// Twelve markets, up M45 to M155: M1,200 in all. The five best and five worst
// make M1,000.
const TWELVE = Array.from({ length: 12 }, (_, i) => 45 + 10 * i)
const before = { balance: 5000, invested: 1000, deposits: 4000 }
const after = { balance: 5000, invested: 2200, deposits: 4000 }

it('counts every market of someone with more than ten', async () => {
  await addUser('busy', TWELVE, {
    history: [
      // Only the last one before the week counts.
      { ts: weekStart - DAY_MS, balance: 0, invested: 0, deposits: 4000 },
      { ts: weekStart - HOUR_MS, ...before },
      { ts: weekStart + HOUR_MS, balance: 1, invested: 1, deposits: 4000 },
    ],
    latest: after,
  })
  expect(await emailedProfits()).toEqual({ busy: 'M1,200' })
})

it('counts the first change of the week after a quiet day', async () => {
  await addUser('quiet', TWELVE, {
    history: [
      { ts: weekStart - 20 * HOUR_MS, ...before },
      { ts: weekStart + 5 * HOUR_MS, ...after },
    ],
    latest: after,
  })
  expect(await emailedProfits()).toEqual({ quiet: 'M1,200' })
})

it('leaves out mana that was given or bought, and shows a loss', async () => {
  await addUser(
    'gifted',
    TWELVE.map((p) => -p / 4),
    {
      history: [{ ts: weekStart - HOUR_MS, ...before }],
      latest: { balance: 5500, invested: 700, deposits: 4500 },
    }
  )
  expect(await emailedProfits()).toEqual({ gifted: 'M-300' })
})

it('counts all of a newer account', async () => {
  const createdTime = weekStart + 1.5 * DAY_MS
  await addUser('newer', TWELVE, {
    createdTime,
    history: [
      {
        ts: createdTime + HOUR_MS,
        balance: 900,
        invested: 200,
        deposits: 1000,
      },
    ],
    latest: { balance: 0, invested: 2200, deposits: 1000 },
  })
  expect(await emailedProfits()).toEqual({ newer: 'M1,200' })
})

it('sends what it sent before when the snapshots are too old to tell', async () => {
  await addUser('no-history', [100, -30])
  await addUser('starts-late', [100, -30], {
    history: [
      { ts: weekStart - 2 * DAY_MS, balance: 0, invested: 0, deposits: 4000 },
      { ts: weekStart + 2 * DAY_MS, ...before },
    ],
    latest: after,
  })
  await addUser('out-of-date', [100, -30], {
    history: [{ ts: weekStart - HOUR_MS, ...before }],
    latest: { ...after, calculated: Date.now() - 2 * DAY_MS },
  })
  expect(await emailedProfits()).toEqual({
    'no-history': 'M70',
    'starts-late': 'M70',
    'out-of-date': 'M70',
  })
})
