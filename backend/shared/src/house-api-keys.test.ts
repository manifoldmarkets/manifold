// House accounts may use short-lived API keys (the API refuses other admin and
// mod keys). Checks the list against the accounts the scripts need, and the
// freshness query against a real Postgres (PGlite) with the user_api_keys
// table as backend/supabase defines it.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))

import {
  HOUSE_API_KEY_ACCOUNT_IDS,
  HOUSE_API_KEY_LIFETIME_HOURS,
} from 'common/envs/constants'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { createApiKey, hashApiKey } from 'shared/api-keys'
import { PERP_LAUNCH_CREATOR_IDS } from 'shared/perps/launch-manifest'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { isApiKeyFresh } from 'shared/utils'

describe('house account list', () => {
  // Changing who may hold a key, or for how long, should be a deliberate edit
  // here too.
  it('is exactly these accounts, for 24 hours', () => {
    expect([...HOUSE_API_KEY_ACCOUNT_IDS].sort()).toEqual(
      [
        'IPTOzEqrpkWmEzh6hwvAyY9PqFb2', // ManifoldMarkets (prod)
        'vuI5upWB8yU00rP7yxj95J2zd952', // ManifoldPolitics (prod)
        '8lZo8X5lewh4hnCoreI7iSc0GxK2', // ManifoldAI (prod)
        'MxyCh2xvsFMFywwjg3Az0w4xP5B3', // Dev Manifold (dev)
      ].sort()
    )
    expect(HOUSE_API_KEY_LIFETIME_HOURS).toBe(24)
  })

  it('includes the account the perp creation scripts call with', () => {
    expect(HOUSE_API_KEY_ACCOUNT_IDS).toContain(PERP_LAUNCH_CREATOR_IDS.PROD)
    expect(HOUSE_API_KEY_ACCOUNT_IDS).toContain(PERP_LAUNCH_CREATOR_IDS.DEV)
  })

  it('holds only admin accounts, the ones whose keys are otherwise refused', () => {
    const admins = [...PROD_CONFIG.adminIds, ...DEV_CONFIG.adminIds]
    for (const id of HOUSE_API_KEY_ACCOUNT_IDS) expect(admins).toContain(id)
  })
})

describe('isApiKeyFresh', () => {
  let db: PGlite
  const rowsOf = async (sql: string, params?: unknown) =>
    (await db.query(pgp.as.format(sql, params))).rows
  const oneOrNone = async (sql: string, params?: unknown) => {
    const rows = await rowsOf(sql, params)
    if (rows.length > 1) throw new Error('Multiple rows were not expected.')
    return rows[0] ?? null
  }
  const client = {
    oneOrNone,
    one: async (sql: string, params?: unknown) => {
      const row = await oneOrNone(sql, params)
      if (!row) throw new Error('No data returned from the query.')
      return row
    },
    none: async (sql: string, params?: unknown) => {
      await rowsOf(sql, params)
      return null
    },
  }
  const pg = {
    ...client,
    tx: (fn: (tx: typeof client) => Promise<unknown>) => fn(client),
  } as unknown as ReturnType<typeof createSupabaseDirectClient>

  const addKey = (key: string, hoursAgo: number) =>
    db.query(
      `insert into user_api_keys (key_hash, user_id, label, created_time)
       values ($1, $2, 'personal', now() - make_interval(hours => $3))`,
      [hashApiKey(key), `user-${key}`, hoursAgo]
    )

  beforeAll(async () => {
    db = new PGlite()
    await db.exec(`
      create table user_api_keys (
        created_time timestamp with time zone default now() not null,
        key_hash text primary key not null,
        label text not null,
        user_id text not null,
        constraint user_api_keys_label_check check (
          label = any (array['personal'::text, 'discord'::text])
        )
      );
      create unique index user_api_keys_user_id_label_key
        on user_api_keys using btree (user_id, label);
      create table private_users (
        id text primary key not null,
        data jsonb not null default '{}'::jsonb
      );
      insert into private_users (id) values ('house');
    `)
    await addKey('new', 0)
    await addKey('almost', HOUSE_API_KEY_LIFETIME_HOURS - 1)
    await addKey('old', HOUSE_API_KEY_LIFETIME_HOURS + 1)
  })

  afterAll(() => db.close())

  it('accepts a key made within the lifetime', async () => {
    expect(await isApiKeyFresh('new', HOUSE_API_KEY_LIFETIME_HOURS, pg)).toBe(
      true
    )
    expect(
      await isApiKeyFresh('almost', HOUSE_API_KEY_LIFETIME_HOURS, pg)
    ).toBe(true)
  })

  it('refuses a key older than the lifetime', async () => {
    expect(await isApiKeyFresh('old', HOUSE_API_KEY_LIFETIME_HOURS, pg)).toBe(
      false
    )
  })

  it('refuses a key it has no record of', async () => {
    expect(
      await isApiKeyFresh('unknown', HOUSE_API_KEY_LIFETIME_HOURS, pg)
    ).toBe(false)
  })

  it('counts from when createApiKey made or replaced the key', async () => {
    const fresh = (key: string | undefined) =>
      isApiKeyFresh(key ?? 'missing', HOUSE_API_KEY_LIFETIME_HOURS, pg)
    const age = (label: string, hours: number) =>
      db.query(
        `update user_api_keys
         set created_time = now() - make_interval(hours => $2)
         where user_id = 'house' and label = $1`,
        [label, hours]
      )
    const row = async (label: string) =>
      (
        await db.query(
          `select key_hash, created_time from user_api_keys
           where user_id = 'house' and label = $1`,
          [label]
        )
      ).rows[0]

    const personal = await createApiKey(pg, 'house', 'personal', {
      replace: false,
    })
    const discord = await createApiKey(pg, 'house', 'discord', {
      replace: false,
    })
    expect(await fresh(personal)).toBe(true)
    expect(await fresh(discord)).toBe(true)

    await age('personal', HOUSE_API_KEY_LIFETIME_HOURS + 1)
    await age('discord', HOUSE_API_KEY_LIFETIME_HOURS + 1)
    expect(await fresh(personal)).toBe(false)

    // Replacing the personal key restarts its clock and kills the old key. The
    // Discord row is left exactly as it was: same key, same age.
    const discordBefore = await row('discord')
    const replacement = await createApiKey(pg, 'house', 'personal', {
      replace: true,
    })
    expect(replacement).not.toBe(personal)
    expect(await fresh(replacement)).toBe(true)
    expect(await fresh(personal)).toBe(false)
    expect(await row('discord')).toEqual(discordBefore)
    expect(await fresh(discord)).toBe(false)
  })
})
