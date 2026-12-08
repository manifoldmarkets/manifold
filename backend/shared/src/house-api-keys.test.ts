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
import { hashApiKey } from 'shared/api-keys'
import { PERP_LAUNCH_CREATOR_IDS } from 'shared/perps/launch-manifest'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { isApiKeyFresh } from 'shared/utils'

describe('house account list', () => {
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
  const pg = {
    oneOrNone: async (sql: string, params?: unknown) => {
      const { rows } = await db.query(pgp.as.format(sql, params))
      if (rows.length > 1) throw new Error('Multiple rows were not expected.')
      return rows[0] ?? null
    },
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

  it('counts from when a key was replaced', async () => {
    // As REPLACE_KEY in api-keys.ts does: a new hash and a new created_time.
    await db.query(
      `update user_api_keys set key_hash = $1, created_time = now()
       where user_id = 'user-old'`,
      [hashApiKey('replacement')]
    )
    expect(
      await isApiKeyFresh('replacement', HOUSE_API_KEY_LIFETIME_HOURS, pg)
    ).toBe(true)
    expect(await isApiKeyFresh('old', HOUSE_API_KEY_LIFETIME_HOURS, pg)).toBe(
      false
    )
  })
})
