import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { User } from 'common/user'
import { sendContractResolvedNotifications } from '../create-notification'
import type { SupabaseDirectClient } from '../supabase/init'
import { deliverSportsResolutionNotices } from './sports-resolution-notices'

jest.mock('../create-notification', () => ({
  sendContractResolvedNotifications: jest.fn(),
}))
jest.mock('../resolve-market-helpers', () => ({}))
jest.mock('../supabase/init', () => ({}))
jest.mock('../utils', () => ({}))
const creator = { id: 'sports' } as User
jest.setTimeout(30_000)
it('retries the oldest committed notice first and sends each durable ID once', async () => {
  const db = new PGlite()
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table contracts(id text primary key); insert into contracts values('game');`)
    await db.exec(
      readFileSync(
        resolve(
          __dirname,
          '../../../supabase/migrations/2026112904_sports_resolution_notices.sql'
        ),
        'utf8'
      )
    )
    const pg = {
      oneOrNone: async (q: string, params: unknown[]) =>
        (await db.query(q, params)).rows[0] ?? null,
      none: async (q: string, params: unknown[]) => {
        await db.query(q, params)
      },
    } as unknown as SupabaseDirectClient
    for (const [key, second] of [
      ['first', 1],
      ['next', 2],
    ] as const) {
      await db.query(
        'insert into sports_resolution_notices(comment_id,contract_id,created_time,payload) values($1,$2,to_timestamp($3),$4::jsonb)',
        [
          key,
          'game',
          second,
          JSON.stringify({
            contract: { id: 'game' },
            outcome: 'answer',
            resolutionData: {},
          }),
        ]
      )
    }
    const send = jest.mocked(sendContractResolvedNotifications)
    send
      .mockRejectedValueOnce(Error('connection lost'))
      .mockResolvedValue(undefined)
    const deliver = () => deliverSportsResolutionNotices(pg, 'game', creator)
    await expect(deliver()).rejects.toThrow('connection lost')
    // A second worker cannot overtake the first, including after 61 seconds.
    let release!: () => void
    let started!: () => void
    const inFlight = new Promise<void>((r) => {
      started = r
    })
    send.mockImplementationOnce(async () => {
      started()
      await new Promise<void>((r) => {
        release = r
      })
    })
    const slow = deliver()
    await inFlight
    await db.query(
      "update sports_resolution_notices set claimed_until=claimed_until-interval '61 seconds' where comment_id='first'"
    )
    await deliver()
    expect(send).toHaveBeenCalledTimes(2)
    release()
    await slow
    await deliver()
    await deliver()
    expect(send.mock.calls.map((call) => call[8])).toEqual([
      'first',
      'first',
      'next',
    ])
    expect(
      (await db.query('select * from sports_resolution_notices')).rows
    ).toEqual([])
  } finally {
    await db.close()
  }
})
