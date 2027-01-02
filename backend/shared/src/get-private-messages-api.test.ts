import { PGlite } from '@electric-sql/pglite'
import type { Request } from 'express'
import { setChannelLastSeenTime } from 'api/get-private-messages'

jest.setTimeout(30_000)

let db: PGlite
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    none: (sql: string, params: unknown[]) => db.query(sql, params),
  }),
}))

beforeAll(async () => {
  db = new PGlite()
  // The API bypasses RLS, so the statement itself must check membership.
  await db.exec(`
    create table private_user_message_channel_members (
      user_id text, channel_id bigint, status text
    );
    create table private_user_seen_message_channels (user_id text, channel_id bigint);
    insert into private_user_message_channel_members values
      ('alice', 1, 'joined'), ('bob', 2, 'joined'),
      ('alice', 3, 'left'), ('alice', 4, 'proposed');
  `)
})
afterEach(async () => {
  await db.exec('truncate private_user_seen_message_channels')
})
afterAll(async () => db.close())

it.each([
  { channelId: 1, membership: 'joined', seen: true },
  { channelId: 2, membership: 'none', seen: false },
  { channelId: 3, membership: 'left', seen: false },
  { channelId: 4, membership: 'proposed', seen: true },
])(
  'membership $membership records seen = $seen',
  async ({ channelId, seen }) => {
    await setChannelLastSeenTime(
      { channelId },
      { uid: 'alice', creds: { kind: 'key', data: 'test' } },
      {} as Request
    )
    const { rows } = await db.query(
      'select user_id, channel_id from private_user_seen_message_channels'
    )
    expect(rows).toEqual(
      seen ? [{ user_id: 'alice', channel_id: channelId }] : []
    )
  }
)
