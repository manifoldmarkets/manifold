import { API_KEY_FORMAT } from 'common/user'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { createApiKey, getApiKeyCreatedTime, hashApiKey } from './api-keys'
import { getUnbannedPrivateUserByKey } from './utils'

const KEY = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

// The key insert returns a row unless the user already has a key with that
// label and replace is off.
const fakePg = () => {
  const tx = {
    none: jest.fn().mockResolvedValue(undefined),
    one: jest.fn().mockResolvedValue({}),
    oneOrNone: jest.fn().mockResolvedValue({ user_id: 'u1' }),
  }
  const pg = {
    tx: jest.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
    oneOrNone: jest.fn().mockResolvedValue(null),
  }
  return { pg, tx, client: pg as unknown as SupabaseDirectClient }
}

describe('hashApiKey', () => {
  it('is the hex SHA-256 of the key, as Postgres computes it', () => {
    // encode(sha256(convert_to(<key>, 'UTF8')), 'hex') on prod Postgres 15,
    // which the migrations use to hash existing keys.
    expect(hashApiKey('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
    expect(hashApiKey(KEY)).toBe(
      '6316e01c9e1d33dec091e5469b8fe3f63ae270f7471846f380d926c3454b4027'
    )
  })
})

const REPLACE = { replace: true }

describe('createApiKey', () => {
  it('returns a new random key and stores only its hash', async () => {
    const { tx, client } = fakePg()
    const key = await createApiKey(client, 'u1', 'personal', REPLACE)

    expect(key).toMatch(API_KEY_FORMAT)
    const [sql, params] = tx.oneOrNone.mock.calls[0]
    expect(sql).toContain('insert into user_api_keys')
    expect(params).toEqual([hashApiKey(key as string), 'u1', 'personal'])
    expect(JSON.stringify(tx.oneOrNone.mock.calls)).not.toContain(key)
    expect(JSON.stringify(tx.none.mock.calls)).not.toContain(key)
  })

  it('makes a different key each time', async () => {
    const { client } = fakePg()
    const a = await createApiKey(client, 'u1', 'personal', REPLACE)
    const b = await createApiKey(client, 'u1', 'personal', REPLACE)
    expect(a).not.toBe(b)
  })

  it('replaces an existing key only with replace', async () => {
    const { tx, client } = fakePg()
    await createApiKey(client, 'u1', 'personal', REPLACE)
    expect(tx.oneOrNone.mock.calls[0][0]).toContain('do update')

    await createApiKey(client, 'u1', 'personal', { replace: false })
    expect(tx.oneOrNone.mock.calls[1][0]).toContain('do nothing')
  })

  it('returns undefined and changes nothing else when a key exists and replace is off', async () => {
    const { tx, client } = fakePg()
    tx.oneOrNone.mockResolvedValueOnce(null)
    expect(
      await createApiKey(client, 'u1', 'personal', { replace: false })
    ).toBe(undefined)
    const statements = tx.none.mock.calls.map(([sql]) => sql).join('\n')
    expect(statements).not.toContain("data - 'apiKey'")
  })

  it('locks the account row before the key row for a personal key', async () => {
    const { tx, client } = fakePg()
    await createApiKey(client, 'u1', 'personal', REPLACE)

    // tx.one: the lock returns the account's row, which tx.none would reject.
    const [sql, params] = tx.one.mock.calls[0]
    expect(sql).toContain('from private_users where id = $1 for update')
    expect(params).toEqual(['u1'])
    expect(tx.one.mock.invocationCallOrder[0]).toBeLessThan(
      tx.oneOrNone.mock.invocationCallOrder[0]
    )
  })

  it('drops a leftover plaintext key when making a personal key', async () => {
    const { tx, client } = fakePg()
    await createApiKey(client, 'u1', 'personal', REPLACE)

    expect(tx.none).toHaveBeenCalledTimes(1)
    const [sql, params] = tx.none.mock.calls[0]
    expect(sql).toContain("data = data - 'apiKey'")
    expect(params).toEqual(['u1'])
  })

  it("leaves the personal key's row alone when making a Discord key", async () => {
    const { tx, client } = fakePg()
    await createApiKey(client, 'u1', 'discord', REPLACE)

    expect(tx.none).not.toHaveBeenCalled()
    expect(tx.oneOrNone.mock.calls[0][1]).toEqual([
      expect.any(String),
      'u1',
      'discord',
    ])
  })
})

describe('getApiKeyCreatedTime', () => {
  it('is undefined without a key, and the creation time with one', async () => {
    const { pg, client } = fakePg()
    expect(await getApiKeyCreatedTime(client, 'u1', 'personal')).toBe(undefined)

    pg.oneOrNone.mockResolvedValueOnce({ created_time: 1765000000000 })
    expect(await getApiKeyCreatedTime(client, 'u1', 'personal')).toBe(
      1765000000000
    )
  })
})

describe('getUnbannedPrivateUserByKey', () => {
  it('looks a key up by its hash, never by the key itself', async () => {
    const { pg, client } = fakePg()
    await getUnbannedPrivateUserByKey(KEY, client)

    const [sql, params] = pg.oneOrNone.mock.calls[0]
    expect(sql).toContain('user_api_keys')
    expect(sql).not.toContain("'apiKey'")
    expect(params).toEqual([hashApiKey(KEY)])
  })
})
