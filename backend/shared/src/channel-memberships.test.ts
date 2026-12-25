// get-channel-memberships, which the unread badge and the messages page use,
// joined each chat to all of its messages only to check that it has one. It
// now asks whether one exists. The handler runs here on an in-memory
// PostgreSQL and is compared with the statement it used before.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))

import { getChannelMemberships } from 'api/get-private-messages'
import * as pgPromise from 'pg-promise'
import { createSupabaseDirectClient } from 'shared/supabase/init'

jest.setTimeout(60_000)

const pgp = pgPromise()
const OLD_SQL = `with latest_channels as (
  select distinct on (pumc.id) pumc.id as channel_id, notify_after_time, pumc.created_time,
    (select created_time from private_user_messages
     where channel_id = pumc.id and visibility != 'system_status' and user_id != $1
     order by created_time desc limit 1) as last_updated_time,
    pumc.last_updated_time as last_updated_channel_time
  from private_user_message_channels pumc
  join private_user_message_channel_members pumcm on pumcm.channel_id = pumc.id
  inner join private_user_messages pum on pumc.id = pum.channel_id
    and (pum.visibility != 'introduction' or pum.user_id != $1)
  where pumcm.user_id = $1 and not status = 'left'
    and ($2 is null or pumcm.created_time > $2)
    and ($4 is null or pumc.last_updated_time > $4)
  order by pumc.id, pumc.last_updated_time desc
)
select * from latest_channels order by last_updated_channel_time desc limit $3`

let db: PGlite
const rows = async (sql: string, params?: unknown) =>
  (await db.query<Record<string, any>>(pgp.as.format(sql, params))).rows

type Props = { limit: number; createdTime?: string; lastUpdatedTime?: string }
const list = async (props: Partial<Props> = {}, uid = 'me') =>
  getChannelMemberships(
    { limit: 100, ...props },
    { uid } as Parameters<typeof getChannelMemberships>[1],
    {} as Parameters<typeof getChannelMemberships>[2]
  ) as Promise<{
    channels: { channel_id: number; last_updated_time: string | null }[]
    memberIdsByChannelId: Record<string, string[]>
  }>

const time = (n: number) => `2026-11-${String(n).padStart(2, '0')} 00:00:00+00`

beforeAll(async () => {
  // The app's client reads timestamps as text too.
  db = new PGlite({ parsers: { 1184: (value: string) => value } })
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    map: async (sql: string, params: unknown, fn: (row: any) => unknown) =>
      (await rows(sql, params)).map(fn),
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  await db.exec(`
    create table private_user_message_channels (id bigint primary key,
      created_time timestamptz, last_updated_time timestamptz);
    create table private_user_message_channel_members (channel_id bigint,
      user_id text, status text, created_time timestamptz,
      notify_after_time timestamptz, unique (channel_id, user_id));
    create table private_user_messages (id bigint generated always as identity,
      channel_id bigint, user_id text, visibility text, created_time timestamptz);`)
  // Each chat's messages: who sent it, what kind it is, and the day.
  const chat = async (
    id: number,
    messages: [string, string, number][],
    { status = 'joined', updated = id } = {}
  ) => {
    await rows(
      `insert into private_user_message_channels values ($1, $2, $3)`,
      [id, time(id), time(updated)]
    )
    for (const [user, userStatus] of [
      ['me', status],
      ['ann', 'joined'],
      ['gone', 'left'],
    ])
      await rows(
        `insert into private_user_message_channel_members values ($1, $2, $3, $4, $4)`,
        [id, user, userStatus, time(id)]
      )
    for (const [user, visibility, day] of messages)
      await rows(
        `insert into private_user_messages (channel_id, user_id, visibility, created_time)
         values ($1, $2, $3, $4)`,
        [id, user, visibility, time(day)]
      )
  }
  await chat(1, [
    ['ann', 'private', 2],
    ['me', 'private', 9],
    ['ann', 'private', 7],
    ['ann', 'system_status', 8],
  ])
  await chat(2, [])
  await chat(3, [['me', 'introduction', 3]])
  await chat(4, [['ann', 'introduction', 4]])
  await chat(5, [['me', 'private', 5]])
  await chat(6, [['ann', 'system_status', 6]])
  await chat(7, [['ann', 'private', 7]], { status: 'left' })
  await chat(8, [['ann', 'private', 8]], { status: 'proposed', updated: 12 })
  // A chat of other people.
  await rows(`insert into private_user_message_channels values (9, $1, $1)`, [
    time(9),
  ])
  await rows(
    `insert into private_user_messages (channel_id, user_id, visibility, created_time)
     values (9, 'ann', 'private', $1)`,
    [time(9)]
  )
})
afterAll(() => db.close())

it('lists each chat that has a message once, latest first', async () => {
  const { channels, memberIdsByChannelId } = await list()
  // With the time of the last message someone else wrote. Chats 2 and 3 have
  // no message to show, 7 was left, and nobody else has written in 5 and 6.
  expect(channels.map((c) => [c.channel_id, c.last_updated_time])).toEqual([
    [8, '2026-11-08 00:00:00+00'],
    [6, null],
    [5, null],
    [4, '2026-11-04 00:00:00+00'],
    [1, '2026-11-07 00:00:00+00'],
  ])
  expect(memberIdsByChannelId).toEqual(
    Object.fromEntries([8, 6, 5, 4, 1].map((id) => [id, ['ann']]))
  )
})

it.each<[string, Partial<Props>, string]>([
  ['everything', {}, 'me'],
  ['the first two', { limit: 2 }, 'me'],
  ['chats joined since a time', { createdTime: time(4) }, 'me'],
  ['chats changed since a time', { lastUpdatedTime: time(6) }, 'me'],
  ['the other person', {}, 'ann'],
  ['someone with no chats', {}, 'nobody'],
])('lists what the old statement did: %s', async (_name, props, uid) => {
  const old = await rows(OLD_SQL, [
    uid,
    props.createdTime ?? null,
    props.limit ?? 100,
    props.lastUpdatedTime ?? null,
  ])
  const { channels } = await list(props, uid)
  expect(channels).toEqual(
    old.map(({ last_updated_channel_time: _, ...row }) => row)
  )
})
