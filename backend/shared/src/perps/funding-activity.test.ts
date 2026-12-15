import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { getPerpEvents } from 'api/get-perp-events'
import { getPerpsDashboard } from 'api/get-perps-dashboard'
import { APIParams, APIResponse } from 'common/api/schema'
import { ENV_CONFIG } from 'common/envs/constants'
import { createSupabaseDirectClient } from 'shared/supabase/init'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/helpers/openai-utils', () => ({}))
jest.mock('shared/helpers/prompt-ai', () => ({}))
jest.mock('shared/websockets/helpers', () => ({}))
jest.mock('api/helpers/perp-dashboard', () => ({}))

jest.setTimeout(60_000)

it('rejects an admin key before reading any dashboard markets', async () => {
  const dashboard = getPerpsDashboard as unknown as (
    params: APIParams<'get-perps-dashboard'>,
    auth: { uid: string; creds: { kind: 'key' } }
  ) => Promise<unknown>
  await expect(
    dashboard({}, { uid: ENV_CONFIG.adminIds[0], creds: { kind: 'key' } })
  ).rejects.toMatchObject({
    code: 403,
    message: expect.stringContaining('Sign in'),
  })
  expect(createSupabaseDirectClient).not.toHaveBeenCalled()
})

it('keeps an hourly funding burst out of public pages but in position history', async () => {
  const events = getPerpEvents as unknown as (
    params: APIParams<'get-perp-events'>
  ) => Promise<APIResponse<'get-perp-events'>>
  const db = new PGlite()
  const pgp = pgPromise()
  const client = {
    manyOrNone: async (sql: string, params: unknown) =>
      (await db.query(pgp.as.format(sql, params))).rows,
  } as unknown as ReturnType<typeof createSupabaseDirectClient>
  jest.mocked(createSupabaseDirectClient).mockReturnValue(client)
  try {
    await db.exec(`
      create table users (id text, name text, username text, data jsonb);
      create table contract_perp_events (
        id serial, contract_id text default 'c', ts timestamptz default now(),
        user_id text default 'u', direction text default 'long', event_type text,
        oracle_price numeric, size_delta numeric, cost_basis_delta numeric,
        original_cost_basis_delta numeric, leverage numeric, data jsonb
      );
      insert into contract_perp_events (event_type) values ('open'), ('add');
      insert into contract_perp_events (event_type, data)
        select 'funding', '{"basis":"notional"}'::jsonb from generate_series(1, 60);
      insert into contract_perp_events (event_type, data) values
        ('close', '{"reason":"funding","payout":5}'),
        ('close', '{}');
    `)
    const page = await events({ contractId: 'c', limit: 2 })
    expect(page.map((e) => [e.eventType, e.reason])).toEqual([
      ['close', undefined],
      ['close', 'funding'],
    ])
    const more = await events({
      contractId: 'c',
      beforeId: page[1].id,
      limit: 2,
    })
    expect(more.map((e) => e.eventType)).toEqual(['add', 'open'])
    const hub = await events({ contractIds: ['c', 'd'], excludeApi: true })
    expect(hub.map((e) => e.eventType)).toEqual([
      'close',
      'close',
      'add',
      'open',
    ])
    const history = await events({
      contractId: 'c',
      userId: 'u',
      includeFunding: true,
      limit: 3,
    })
    expect(history[1]).toMatchObject({
      eventType: 'close',
      reason: 'funding',
      payout: 5,
    })
    expect(history[2].eventType).toBe('funding')
  } finally {
    await db.close()
  }
})
