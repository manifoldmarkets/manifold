// "Market participants" in the Friday portfolio email: how many traders the
// recipient's markets had in the past week, counted per market. It was the number stored on the
// user, which is no longer updated once their last market has been closed for
// a week, so the email kept repeating the last one.
//
// The job's own SQL runs here on an in-memory PostgreSQL.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  createSupabaseClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  isProd: () => true,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('shared/supabase/contracts', () => ({
  getContractsDirect: async () => [],
}))
jest.mock('common/supabase/contract-metrics', () => ({
  getUsersContractMetricsOrderedByProfit: async (userIds: string[]) =>
    Object.fromEntries(userIds.map((id) => [id, []])),
}))
jest.mock('shared/emails', () => ({
  ...jest.requireActual('shared/emails'),
  sendBulkEmails: jest.fn(),
}))

import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { DAY_MS } from 'common/util/time'
import { sendBulkEmails } from 'shared/emails'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { sendPortfolioUpdateEmailsToAllUsers } from './weekly-portfolio-emails'

const pgp = pgPromise()
let db: PGlite

const rows = async (sql: string, params?: unknown) =>
  (await db.query<any>(pgp.as.format(sql, params))).rows

const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS)

// Someone with a market, and with a trade of their own this week: without one
// there is no email.
const addCreator = async (id: string, storedTraders: number) => {
  await rows(`insert into private_users (id, data) values ($1, $2)`, [
    id,
    {
      id,
      email: id,
      notificationPreferences: getDefaultNotificationPreferences(),
    },
  ])
  await rows(`insert into users values ($1, $1, $2, $3)`, [
    id,
    { creatorTraders: { weekly: storedTraders } },
    daysAgo(300),
  ])
  await rows(`insert into contracts values ($1, $2, 'BINARY')`, [
    `${id}-market`,
    id,
  ])
  await rows(`insert into user_contract_metrics values ($1, null, $2)`, [
    id,
    { lastBetTime: Date.now() - DAY_MS },
  ])
}

const trade = (creator: string, trader: string, days: number) =>
  rows(`insert into contract_bets values ($1, $2, $3)`, [
    `${creator}-market`,
    trader,
    daysAgo(days),
  ])

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table private_users (id text, data jsonb,
      weekly_portfolio_email_sent boolean default false);
    create table users (id text, name text, data jsonb, created_time timestamptz);
    create table contracts (id text, creator_id text, outcome_type text);
    create table contract_bets (contract_id text, user_id text,
      created_time timestamptz);
    create table contract_perp_events (contract_id text, user_id text,
      ts timestamptz, event_type text, data jsonb);
    create table user_contract_metrics (user_id text, answer_id text, data jsonb);
    create function ts_to_millis(ts timestamptz) returns bigint language sql
      as 'select (extract(epoch from ts) * 1000)::bigint';
  `)
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    none: rows,
    // Who gets the email, and their traders. The email's other numbers are
    // left empty.
    map: async (sql: string, params: unknown, fn: (row: any) => unknown) =>
      /private_users|user_contract_metrics|contract_bets/.test(sql)
        ? (await rows(sql, params)).map(fn)
        : [],
  } as any)
}, 30_000)

afterAll(() => db.close())

const sentTraders = () => {
  const [, , emails] = jest.mocked(sendBulkEmails).mock.lastCall!
  return Object.fromEntries(
    emails.map(([to, data]) => [to, data.unique_bettors])
  )
}

it('counts the traders of the past week, not the last number stored', async () => {
  // The market was busy when the number was stored, months ago.
  await addCreator('stopped', 12)
  await trade('stopped', 'ann', 90)
  await trade('stopped', 'bob', 90)
  // Three people this week, one of them twice.
  await addCreator('active', 3)
  await trade('active', 'ann', 1)
  await trade('active', 'ann', 2)
  await trade('active', 'bob', 3)
  await trade('active', 'eve', 6)
  await trade('active', 'old', 8)
  await addCreator('no-traders', 0)

  await sendPortfolioUpdateEmailsToAllUsers()

  expect(sentTraders()).toEqual({
    stopped: '0',
    active: '3',
    'no-traders': '0',
  })
})

it('sends the stored number when the count fails', async () => {
  await addCreator('uncounted', 5)
  await db.exec(`alter table contract_perp_events rename to unavailable`)

  await sendPortfolioUpdateEmailsToAllUsers()

  expect(sentTraders()).toEqual({ uncounted: '5' })
})
