import { PGlite } from '@electric-sql/pglite'
import { EmailTest } from 'common/email-tests'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  buildEmailReport,
  getEmailResults,
  getLastSendDay,
} from './email-report'
import { pgp, SupabaseDirectClient } from './supabase/init'

const db = new PGlite()
const query = async (sql: string, params?: unknown[]) =>
  (await db.query(params ? pgp.as.format(sql, params) : sql)).rows
const pg = {
  manyOrNone: query,
  oneOrNone: async (sql: string, params: unknown[]) =>
    (await query(sql, params))[0] ?? null,
} as unknown as SupabaseDirectClient
const migrate = async (name: string) =>
  await db.exec(
    readFileSync(
      join(__dirname, '../../supabase/migrations', `${name}.sql`),
      'utf8'
    ).replace('index concurrently', 'index') // PGlite can't build one that way
  )

const test: EmailTest = {
  name: 'example',
  email: 'trending_markets',
  versions: ['current', 'new'],
  firstDay: '2027-01-04',
  weeks: 2,
}

beforeAll(async () => {
  await db.exec(`set timezone = 'UTC';
    create role anon; create role authenticated;
    create table user_events (user_id text, name text, data jsonb, ts timestamptz);
    create table audit_events (user_id text, name text, data jsonb, created_time timestamptz);
    create table contract_bets (user_id text, created_time timestamptz, is_redemption boolean);
    create function date_to_midnight_pt (d date) returns timestamp language sql immutable as
      $$ select timezone('America/Los_Angeles', d::timestamp)::timestamptz $$;`)
  await migrate('2026123001_email_sends')
  await migrate('2026123002_email_test_stops')
  await migrate('2026123003_email_unsubscribes_index')
})
beforeEach(async () => {
  await db.exec(
    'truncate email_sends, email_test_stops, user_events, audit_events, contract_bets'
  )
})
afterAll(async () => db.close())

const send = (
  day: string,
  user: string,
  version: string,
  status = 'sent',
  testName: string | null = 'example'
) =>
  query(
    `insert into email_sends (email, send_date, user_id, test, version, status)
     values ('trending_markets', $1, $2, $3, $4, $5)`,
    [day, user, testName, version, status]
  )
const visit = (ts: string, user: string | null, creative: string, data = {}) =>
  query('insert into user_events values ($1, $2, $3, $4)', [
    user,
    'view campaign',
    { campaign: 'email-trending', creative, ...data },
    ts,
  ])

it('finds the Monday before a day', () => {
  expect(getLastSendDay('2027-01-05')).toBe('2027-01-04')
  expect(getLastSendDay('2027-01-11')).toBe('2027-01-04')
  expect(getLastSendDay('2027-01-10')).toBe('2027-01-04')
})

it('counts each person once per version, inside the days asked for', async () => {
  await send('2027-01-04', 'a', 'current')
  await send('2027-01-11', 'a', 'current', 'failed')
  await send('2027-01-04', 'b', 'new')
  await send('2027-01-11', 'c', 'new', 'failed')
  await send('2027-01-11', 'd', 'new', 'skipped')
  // Outside the test: a QA account, and an earlier Monday.
  await send('2027-01-04', 'qa', 'new', 'sent', null)
  await send('2026-12-28', 'e', 'current', 'sent', null)

  await visit('2027-01-04T20:00:00Z', 'b', 'example-new')
  await visit('2027-01-12T20:00:00Z', 'b', 'example-new')
  await visit('2027-01-12T20:00:00Z', null, 'example-new', { deviceId: 'x' })
  await visit('2027-01-12T20:00:00Z', 'a', 'current') // an older email
  await visit('2027-01-18T07:59:00Z', 'a', 'example-current') // the last minute
  await visit('2027-01-18T08:01:00Z', 'd', 'example-new') // too late

  for (const [user, type, ts] of [
    ['b', 'trending_markets', '2027-01-05'],
    ['c', 'opt_out_all', '2027-01-12'],
    ['a', 'profit_loss_updates', '2027-01-05'],
    ['a', 'trending_markets', '2027-01-01'],
  ])
    await query('insert into audit_events values ($1, $2, $3, $4)', [
      user,
      'unsubscribe from emails',
      { type },
      ts,
    ])
  await db.exec(`insert into contract_bets values
    ('a', '2027-01-05', false), ('a', '2027-01-06', null),
    ('b', '2027-01-05', true), ('c', '2027-01-03', false)`)

  expect(await getEmailResults(pg, test, '2027-01-04', '2027-01-18')).toEqual([
    {
      version: 'current',
      picked: 1,
      sent: 1,
      skipped: 0,
      failed: 0,
      visitors: 1,
      unsubscribed: 0,
      traded: 1,
    },
    {
      version: 'new',
      picked: 3,
      sent: 1,
      skipped: 1,
      failed: 1,
      visitors: 2,
      unsubscribed: 2,
      traded: 0,
    },
  ])
})

describe('the report', () => {
  const sendToMany = (version: string, clicks: number) =>
    db.exec(`
      insert into email_sends (email, send_date, user_id, test, version, status)
      select 'trending_markets', '2027-01-11', '${version}' || i, 'example', '${version}', 'sent'
      from generate_series(1, 5000) i;
      insert into user_events
      select '${version}' || i, 'view campaign',
        '{"campaign":"email-trending","creative":"example-${version}"}', '2027-01-12'
      from generate_series(1, ${clicks}) i;`)

  it('says nothing when nobody was picked', async () => {
    expect(await buildEmailReport(pg, '2027-01-05', [])).toBeUndefined()
  })

  it('gives plain numbers without a test', async () => {
    await send('2027-01-04', 'a', 'current', 'sent', null)
    await visit('2027-01-04T20:00:00Z', 'a', 'current')
    const report = await buildEmailReport(pg, '2027-01-05', [])
    expect(report?.subject).toBe('Monday email: 1 sent, 1 came to Manifold')
    expect(report?.text).toContain('From 2027-01-04 to 2027-01-04.')
  })

  it('names a winner only once the test is over', async () => {
    await sendToMany('current', 20)
    await sendToMany('new', 60)
    const early = await buildEmailReport(pg, '2027-01-12', [test])
    expect(early?.subject).toBe('Monday email test "example" is still running')
    expect(early?.text).not.toMatch(/better|worse/)
    const final = await buildEmailReport(pg, '2027-01-18', [test])
    expect(final?.subject).toBe('Monday email test "example": "new" won')
    expect(final?.text).toContain('new: better, more people came to Manifold.')
    expect(final?.text).toContain('Came to a market from it: 60 (1.20%)')
  })

  it('names no winner for a test that was stopped', async () => {
    await sendToMany('current', 20)
    await sendToMany('new', 60)
    await db.exec(
      `insert into email_test_stops (test, reason) values ('example', 'broken links')`
    )
    const report = await buildEmailReport(pg, '2027-01-18', [test])
    expect(report?.subject).toBe('Monday email test "example" was stopped')
    expect(report?.text).toContain('Why: broken links')
  })
})
