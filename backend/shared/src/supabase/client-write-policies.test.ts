import { type Extension, PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'

jest.setTimeout(30_000)

const { vector } = jest.requireActual<{ vector: Extension }>(
  '@electric-sql/pglite/vector'
)
const ddl = (name: string) =>
  readFileSync(resolve(__dirname, '../../../supabase', name), 'utf8')
const table = (name: string) => ddl(name + '.sql').split('-- Indexes')[0]
const migration = ddl('migrations/2026121501_client_write_policies.sql')
const functions = ddl('functions.sql').split(
  /(?=create\s+or replace function)/i
)
const definition = (name: string) => {
  const sql = functions.find((fn) =>
    fn.includes('function public.' + name + ' ')
  )
  if (!sql) throw new Error('Missing SQL function ' + name)
  return sql
}

const denied = {
  code: '42501',
  message: expect.stringContaining('row-level security'),
}

it('loads the private seen policies after table-dependent functions', () => {
  const loader = ddl('local-dev/load-local-schema.sh')
  const lastPass = loader.lastIndexOf('\nrun_functions ')
  expect(loader.slice(lastPass)).toContain(
    'run_sql_file "$SCHEMA_DIR/private_user_seen_message_channels.sql"'
  )
})

describe.each(['migration', 'fresh install'])('%s', (setup) => {
  let db: PGlite
  beforeAll(async () => {
    db = new PGlite({ extensions: { vector } })
    await db.exec(`
      create extension vector;
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      alter default privileges in schema public
        grant all on tables to anon, authenticated, service_role;
    `)
    await db.exec(table('private_user_message_channel_members'))
    await db.exec(table('topic_embeddings'))
    await db.exec(table('user_topics'))
    await db.exec(definition('firebase_uid'))
    await db.exec(definition('can_access_private_messages'))
    await db.exec(definition('save_user_topics_blank'))
    await db.exec(table('user_seen_chats'))
    await db.exec(table('private_user_seen_message_channels'))
    if (setup === 'migration') {
      // Restore the old checks so a missing drop or replacement fails the test.
      await db.exec(`
        create policy "public write access" on user_topics for insert
          with check (true);
        alter policy "user can insert" on user_seen_chats with check (true);
        alter policy "private member insert" on private_user_seen_message_channels
          with check (firebase_uid() is not null
            and can_access_private_messages(channel_id, firebase_uid()));
      `)
      await db.exec(migration)
      await db.exec(migration)
    }
    await db.exec(`
      insert into private_user_message_channel_members (user_id, channel_id)
        values ('alice', 1), ('bob', 1), ('bob', 2);
      insert into topic_embeddings (topic, embedding)
        values ('test', array_fill(1, array[1536])::vector);
    `)
  })
  afterEach(async () => {
    await db.exec('reset role; truncate user_topics')
  })
  afterAll(async () => db.close())

  it('lets the service role save blank topics', async () => {
    await db.exec(
      "set role service_role; select save_user_topics_blank('service')"
    )
    const { rows } = await db.query('select user_id from user_topics')
    expect(rows).toEqual([{ user_id: 'service' }])
  })

  // getsupabasetoken uses the anon role even for signed-in users.
  describe.each([
    { role: 'anon', sub: undefined },
    { role: 'anon', sub: 'alice' },
    { role: 'authenticated', sub: 'alice' },
  ])('$role with sub $sub', ({ role, sub }) => {
    beforeEach(async () => {
      await db.exec(
        role === 'anon' ? 'set role anon' : 'set role authenticated'
      )
      await db.query("select set_config('request.jwt.claims', $1, false)", [
        JSON.stringify({ sub }),
      ])
    })

    it('denies direct topic inserts', async () => {
      await expect(
        db.exec(`insert into user_topics (user_id, topics, topic_embedding)
          values ('alice', '{}', array_fill(1, array[1536])::vector)`)
      ).rejects.toMatchObject(denied)
    })

    it('cannot use the blank topics function to bypass RLS', async () => {
      await expect(
        db.query('select save_user_topics_blank($1)', ['alice'])
      ).rejects.toMatchObject(denied)
    })

    it('accepts public seen rows only for the signed-in caller', async () => {
      const insert = (id: string) =>
        db.query(
          "insert into user_seen_chats (user_id, channel_id) values ($1, 'public')",
          [id]
        )
      await expect(insert('bob')).rejects.toMatchObject(denied)
      if (sub) await insert(sub)
      else await expect(insert('alice')).rejects.toMatchObject(denied)
    })

    const markPrivateSeen = (id: string, channel: number) =>
      db.query(
        'insert into private_user_seen_message_channels (user_id, channel_id) values ($1, $2)',
        [id, channel]
      )

    it('denies private writes when RLS hides membership', async () => {
      await expect(markPrivateSeen('alice', 1)).rejects.toMatchObject(denied)
    })

    describe('with membership visible to can_access_private_messages', () => {
      // The schema has no member read policy. Exercise the insert check
      // even when the invoker can see their own membership.
      beforeAll(async () => {
        await db.exec(`
          create policy test_membership on private_user_message_channel_members
            for select using (user_id = firebase_uid())
        `)
      })
      afterAll(async () => {
        await db.exec(
          'drop policy test_membership on private_user_message_channel_members'
        )
      })

      it('requires both the signed-in caller and their channel', async () => {
        await expect(markPrivateSeen('bob', 1)).rejects.toMatchObject(denied)
        await expect(markPrivateSeen('alice', 2)).rejects.toMatchObject(denied)
        const own = markPrivateSeen('alice', 1)
        if (sub) await own
        else await expect(own).rejects.toMatchObject(denied)
      })
    })
  })
})
