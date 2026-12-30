jest.mock('./monitoring/log', () => ({
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))

import { PGlite } from '@electric-sql/pglite'
import { EmailTest } from 'common/email-tests'
import { readFileSync } from 'fs'
import { join } from 'path'
import { pickEmailVersions } from './email-tests'
import { pgp, SupabaseDirectClient } from './supabase/init'

const db = new PGlite()
const query = async (sql: string, params: unknown[]) =>
  (await db.query(pgp.as.format(sql, params))).rows
const pg = {
  none: query,
  manyOrNone: query,
  oneOrNone: async (sql: string, params: unknown[]) =>
    (await query(sql, params))[0] ?? null,
} as unknown as SupabaseDirectClient
const migrate = async (name: string) =>
  await db.exec(
    readFileSync(
      join(__dirname, '../../supabase/migrations', `${name}.sql`),
      'utf8'
    )
  )

const test: EmailTest = {
  name: 'example',
  email: 'trending_markets',
  versions: ['current', 'new'],
  firstDay: '2027-01-04',
  weeks: 1,
}
const userIds = Array.from({ length: 40 }, (_, i) => `user${i}`)
const versionsSent = async (tests: EmailTest[]) => {
  const picks = await pickEmailVersions(
    pg,
    'trending_markets',
    '2027-01-04',
    userIds,
    tests
  )
  expect([...picks.keys()]).toEqual(userIds)
  return [...new Set([...picks.values()].map((p) => p.version))].sort()
}

beforeAll(async () => {
  await db.exec(`create role anon; create role authenticated;
    create table audit_events (user_id text, name text, data jsonb, created_time timestamptz);
    create function date_to_midnight_pt (d date) returns timestamp language sql immutable as
      $$ select timezone('America/Los_Angeles', d::timestamp)::timestamptz $$;`)
})
afterAll(async () => db.close())

// In order: each step adds what the one before was missing.
it('sends everyone the current email unless a test can be stopped and measured', async () => {
  expect(await versionsSent([test])).toEqual(['current'])
  await migrate('2026123002_email_test_stops')
  expect(await versionsSent([test])).toEqual(['current'])
  await migrate('2026123001_email_sends')
  expect(await versionsSent([test])).toEqual(['current', 'new'])
  expect(await versionsSent([])).toEqual(['current'])
})

it('records the version each person is about to get', async () => {
  await versionsSent([test])
  const { rows } = await db.query(
    'select distinct test, version from email_sends order by version'
  )
  expect(rows).toEqual([
    { test: 'example', version: 'current' },
    { test: 'example', version: 'new' },
  ])
})

it('stops by itself when a version keeps failing, and stays stopped', async () => {
  await db.exec(`truncate email_sends;
    insert into email_sends (email, send_date, user_id, test, version, status)
    select 'trending_markets', '2027-01-04', v || i, 'example', v,
      case v when 'new' then 'failed' else 'sent' end
    from generate_series(1, 100) i, unnest(array['current', 'new']) v`)
  expect(await versionsSent([test])).toEqual(['current'])
  const stops = async () =>
    (await db.query('select test, reason from email_test_stops')).rows
  expect(await stops()).toEqual([
    {
      test: 'example',
      reason:
        'Stopped automatically: "new" failed to send to 100 of 100 people, against 0 of 100 for the current email.',
    },
  ])
  await db.exec('truncate email_sends')
  expect(await versionsSent([test])).toEqual(['current'])
  await db.exec('truncate email_test_stops')
})

it('stops by itself when many more people unsubscribe', async () => {
  await db.exec(`truncate email_sends;
    insert into email_sends (email, send_date, user_id, test, version, status)
    select 'trending_markets', '2027-01-04', v || i, 'example', v, 'sent'
    from generate_series(1, 1000) i, unnest(array['current', 'new']) v;
    insert into audit_events
    select 'new' || i, 'unsubscribe from emails', '{"type":"trending_markets"}', '2027-01-04T20:00:00Z'
    from generate_series(1, 30) i`)
  expect(await versionsSent([test])).toEqual(['current'])
  await db.exec('truncate email_test_stops, audit_events, email_sends')
  expect(await versionsSent([test])).toEqual(['current', 'new'])
})

it('goes back to the current email once the test is stopped', async () => {
  await db.exec(
    `insert into email_test_stops (test, reason) values ('example', 'why')`
  )
  expect(await versionsSent([test])).toEqual(['current'])
})
