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
  await db.exec('create role anon; create role authenticated;')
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

it('goes back to the current email once the test is stopped', async () => {
  await db.exec(
    `insert into email_test_stops (test, reason) values ('example', 'why')`
  )
  expect(await versionsSent([test])).toEqual(['current'])
})
