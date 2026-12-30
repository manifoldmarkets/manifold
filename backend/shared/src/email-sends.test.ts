jest.mock('./monitoring/log', () => ({ log: { warn: jest.fn() } }))

import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  getEmailSendDate,
  recordEmailOutcomes,
  recordEmailPicks,
} from './email-sends'
import { log } from './monitoring/log'
import { pgp, SupabaseDirectClient } from './supabase/init'

const db = new PGlite()
const pg = {
  none: async (sql: string, params: unknown[]) => {
    await db.query(pgp.as.format(sql, params))
  },
} as unknown as SupabaseDirectClient
const migration = readFileSync(
  join(__dirname, '../../supabase/migrations/2026123001_email_sends.sql'),
  'utf8'
)
const day = '2027-01-04'
const rows = async () =>
  (
    await db.query(
      'select user_id, test, version, status, sent_time is not null as timed from email_sends order by user_id'
    )
  ).rows

beforeAll(async () => {
  await db.exec('create role anon; create role authenticated;')
})
afterAll(async () => db.close())

it('says so, and does not throw, while the table is missing', async () => {
  const picks = [{ userId: 'a', version: 'current' }]
  expect(await recordEmailPicks(pg, 'trending_markets', day, picks)).toBe(false)
  expect(log.warn).toHaveBeenCalled()
})

it('keeps what someone was really sent, whatever is picked later', async () => {
  await db.exec(migration)
  await db.exec(migration)
  const record = (picks: Parameters<typeof recordEmailPicks>[3]) =>
    recordEmailPicks(pg, 'trending_markets', day, picks)
  const outcome = (outcomes: Parameters<typeof recordEmailOutcomes>[3]) =>
    recordEmailOutcomes(pg, 'trending_markets', day, outcomes)

  expect(
    await record([
      { userId: 'a', version: 'current' },
      { userId: 'b', version: 'new', test: 'subject' },
      { userId: 'c', version: 'current' },
    ])
  ).toBe(true)
  await outcome([
    { userId: 'a', outcome: 'failed' },
    { userId: 'b', outcome: 'sent' },
  ])
  // Picked again two minutes later: 'a' goes through this time.
  await record([
    { userId: 'a', version: 'new', test: 'subject' },
    { userId: 'b', version: 'current' },
  ])
  await outcome([
    { userId: 'a', outcome: 'sent' },
    { userId: 'b', outcome: 'failed' },
  ])

  expect(await rows()).toEqual([
    {
      user_id: 'a',
      test: 'subject',
      version: 'new',
      status: 'sent',
      timed: true,
    },
    {
      user_id: 'b',
      test: 'subject',
      version: 'new',
      status: 'sent',
      timed: true,
    },
    {
      user_id: 'c',
      test: null,
      version: 'current',
      status: 'picked',
      timed: false,
    },
  ])
})

it('is closed to the public roles', async () => {
  const { rows } = await db.query(
    `select has_table_privilege('anon', 'email_sends', 'select') as anon,
       has_table_privilege('authenticated', 'email_sends', 'select') as authenticated,
       (select relrowsecurity from pg_class where relname = 'email_sends') as rls`
  )
  expect(rows).toEqual([{ anon: false, authenticated: false, rls: true }])
})

it('uses the day in Los Angeles', () => {
  expect(getEmailSendDate(new Date('2027-01-05T01:00:00Z'))).toBe('2027-01-04')
})
