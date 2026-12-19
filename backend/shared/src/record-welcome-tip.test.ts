import { PGlite } from '@electric-sql/pglite'
import type { Request } from 'express'

import { AuthedUser } from 'api/helpers/endpoint'
import { recordWelcomeTip } from 'api/record-welcome-tip'
import { API } from 'common/api/schema'
import { WelcomeTipEvent } from 'common/onboarding'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUpdatedPrivateUser } from 'shared/websockets/helpers'

jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/utils', () => ({}))
jest.mock('shared/analytics', () => ({}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedPrivateUser: jest.fn(),
}))

let db: PGlite
beforeAll(async () => {
  db = new PGlite()
  await db.exec(`create table private_users (id text primary key, data jsonb);
    insert into private_users values ('a', '{"keep": true, "welcomeGuide":{"experiment":"welcome-guides-v1","variant":"b"}}'), ('b', '{}')`)
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    oneOrNone: async (sql: string, params: string[]) =>
      (await db.query(sql, params)).rows[0] ?? null,
  } as ReturnType<typeof createSupabaseDirectClient>)
}, 30000)
afterAll(async () => {
  await db.close()
})

it('shows a tip to only one tab and never replays it after skipping', async () => {
  expect(
    await recordWelcomeTip(
      { event: 'start' },
      { uid: 'b' } as AuthedUser,
      { path: '/record-welcome-tip' } as Request
    )
  ).toEqual({ recorded: false })
  const send = (event: WelcomeTipEvent) =>
    recordWelcomeTip(
      { event },
      { uid: 'a' } as AuthedUser,
      { path: '/record-welcome-tip' } as Request
    )
  expect(await send('bet')).toEqual({ recorded: false })
  expect(broadcastUpdatedPrivateUser).not.toHaveBeenCalled()
  await send('start')
  const results = await Promise.all([send('balance'), send('balance')])
  expect(results).toEqual(
    expect.arrayContaining([{ recorded: true }, { recorded: false }])
  )
  expect(broadcastUpdatedPrivateUser).toHaveBeenCalledTimes(2)
  expect(broadcastUpdatedPrivateUser).toHaveBeenLastCalledWith('a')
  for (const event of [
    'market',
    'discover',
    'chance',
    'sides',
    'linked',
    'independent',
  ] as const) {
    expect(API['record-welcome-tip'].props.safeParse({ event }).success).toBe(
      true
    )
    expect(await send(event)).toEqual({ recorded: true })
    expect(await send(event)).toEqual({ recorded: false })
  }
  await send('skip')
  jest.mocked(broadcastUpdatedPrivateUser).mockClear()
  expect(await send('start')).toEqual({ recorded: false })
  expect(await send('bet')).toEqual({ recorded: false })
  expect(broadcastUpdatedPrivateUser).not.toHaveBeenCalled()
  const { rows } = await db.query(
    'select id, data from private_users order by id'
  )
  expect(rows).toEqual([
    {
      id: 'a',
      data: expect.objectContaining({
        keep: true,
        welcomeGuide: { experiment: 'welcome-guides-v1', variant: 'b' },
      }),
    },
    { id: 'b', data: {} },
  ])
})
