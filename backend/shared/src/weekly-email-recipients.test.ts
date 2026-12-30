import { PGlite } from '@electric-sql/pglite'
import { PrivateUser } from 'common/user'
import {
  getDefaultNotificationPreferences,
  getNotificationDestinationsForUser,
  notification_destination_types,
} from 'common/user-notification-preferences'
import { resetWeeklyEmailsFlags } from 'scheduler/jobs/reset-weekly-emails-flags'
import * as init from './supabase/init'
import { getPrivateUsersNotSent } from './utils'

jest.setTimeout(60_000)

const db = new PGlite()
const pg = {
  map: async <T>(sql: string, args: unknown[], convert: (r: any) => T) =>
    (await db.query(init.pgp.as.format(sql, args))).rows.map(convert),
  none: (sql: string) => db.exec(sql),
} as unknown as ReturnType<typeof init.createSupabaseDirectClient>

afterAll(() => db.close())

const channels: notification_destination_types[] = [
  'email',
  'browser',
  'mobile',
]
// Every combination of the three channels, in both orders.
const combinations = Array.from({ length: 8 }, (_, bits) =>
  channels.filter((_, i) => bits & (1 << i))
).flatMap((c) => (c.length > 1 ? [c, [...c].reverse()] : [c]))

const users = combinations.flatMap((wanted, i) =>
  combinations.map(
    (optedOut, j) =>
      ({
        id: `wants-${i}-opted-out-${j}`,
        email: 'user@example.com',
        notificationPreferences: {
          ...getDefaultNotificationPreferences(),
          trending_markets: wanted,
          profit_loss_updates: wanted,
          opt_out_all: optedOut,
        },
      } as PrivateUser)
  )
)

const flags = {
  trending_markets: 'weekly_trending_email_sent',
  profit_loss_updates: 'weekly_portfolio_email_sent',
} as const

beforeEach(async () => {
  await db.exec(`
    drop table if exists private_users;
    drop table if exists users;
    create table users (id text primary key, name text, data jsonb, created_time timestamptz);
    create table private_users (id text primary key, data jsonb not null,
      weekly_portfolio_email_sent boolean default false,
      weekly_trending_email_sent boolean default false);`)
  await db.query(
    `insert into private_users (id, data)
     select u->>'id', u from jsonb_array_elements($1::jsonb) u`,
    [JSON.stringify(users)]
  )
  await db.exec(
    `insert into users select id, id, '{}', now() from private_users`
  )
})

describe.each(['trending_markets', 'profit_loss_updates'] as const)(
  'weekly email for %s',
  (preference) => {
    const selected = async () =>
      (await getPrivateUsersNotSent(preference, 1000, pg))
        .map((u) => u.id)
        .sort()

    it('selects everyone the email code would send to, and nobody else', async () => {
      const wouldSend = users
        .filter(
          (u) => getNotificationDestinationsForUser(u, preference).sendToEmail
        )
        .map((u) => u.id)
        .sort()
      expect(wouldSend.length).toBeGreaterThan(0)
      expect(await selected()).toEqual(wouldSend)
    })

    it('selects them again only after the weekly reset', async () => {
      const everyone = await selected()
      await db.exec(`update private_users set ${flags[preference]} = true`)
      // A row that never had a flag is reset too.
      await db.exec(
        `update private_users set ${flags[preference]} = null
         where id = '${everyone[0]}'`
      )
      expect(await selected()).toEqual([])
      jest.spyOn(init, 'createSupabaseDirectClient').mockReturnValue(pg)
      await resetWeeklyEmailsFlags()
      expect(await selected()).toEqual(everyone)
    })
  }
)
