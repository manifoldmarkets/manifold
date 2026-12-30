import { PGlite } from '@electric-sql/pglite'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { sendInterestingMarketsEmail } from 'shared/emails'
import * as init from './supabase/init'
import * as utils from './utils'
import { sendWeeklyMarketsEmails } from './weekly-markets-emails'

jest.mock('shared/emails', () => ({ sendInterestingMarketsEmail: jest.fn() }))
jest.mock('shared/topic-interests', () => ({
  buildUserInterestsCache: jest.fn(),
  userIdsToAverageTopicConversionScores: {},
}))
jest.mock('shared/supabase/search-contracts', () => ({
  getForYouSQL: async () => 'select * from contracts',
}))

jest.setTimeout(60_000)

const db = new PGlite()
const query = async (sql: string, args?: unknown[]) =>
  (await db.query<any>(init.pgp.as.format(sql, args))).rows
const pg = {
  map: async <T>(sql: string, args: unknown[], convert: (r: any) => T) =>
    (await query(sql, args)).map(convert),
  none: query,
} as unknown as ReturnType<typeof init.createSupabaseDirectClient>

const BATCH = 1000

beforeEach(async () => {
  jest.spyOn(init, 'createSupabaseDirectClient').mockReturnValue(pg)
  jest.spyOn(utils, 'isProd').mockReturnValue(true)
  await db.exec(`
    create table contracts (id text);
    create table users (id text primary key, name text, data jsonb, created_time timestamptz);
    create table private_users (id text primary key, data jsonb not null,
      weekly_trending_email_sent boolean default false);`)
})
afterAll(() => db.close())

it('gives everyone a turn before retrying people who could not be emailed', async () => {
  // A full batch of people the email code declines, ahead of everyone else.
  const ids = [
    ...Array.from({ length: BATCH }, (_, i) => `declined-${i}`),
    ...Array.from({ length: BATCH }, (_, i) => `reachable-${i}`),
  ]
  await db.query(
    `insert into private_users (id, data)
     select id, jsonb_build_object('id', id, 'email', id || '@example.com',
       'notificationPreferences', $2::jsonb)
     from unnest($1::text[]) with ordinality as t(id, i) order by i`,
    [ids, JSON.stringify(getDefaultNotificationPreferences())]
  )
  await db.exec(
    `insert into users select id, id, '{}', now() from private_users`
  )
  const emailed: string[] = []
  const declined: string[] = []
  jest
    .mocked(sendInterestingMarketsEmail)
    .mockImplementation(async (_name, privateUser) => {
      const reachable = privateUser.id.startsWith('reachable')
      ;(reachable ? emailed : declined).push(privateUser.id)
      return reachable
    })

  await sendWeeklyMarketsEmails()
  await sendWeeklyMarketsEmails()
  expect(new Set(emailed).size).toBe(BATCH)
  expect(emailed.length).toBe(BATCH)
  expect(declined.length).toBe(BATCH)

  // They are still eligible, and get another try once the queue is clear.
  await sendWeeklyMarketsEmails()
  expect(declined.length).toBe(2 * BATCH)
  expect(emailed.length).toBe(BATCH)
})
