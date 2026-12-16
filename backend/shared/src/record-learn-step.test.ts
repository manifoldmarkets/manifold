import { PGlite } from '@electric-sql/pglite'
import type { Request } from 'express'
import { times } from 'lodash'

import { AuthedUser } from 'api/helpers/endpoint'
import { recordLearnStep } from 'api/record-learn-step'
import { recordWelcomeTip } from 'api/record-welcome-tip'
import { API } from 'common/api/schema'
import { LearnStep, WelcomeTipEvent } from 'common/onboarding'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUpdatedPrivateUser } from 'shared/websockets/helpers'

jest.mock('common/onboarding', () => ({
  ...jest.requireActual('common/onboarding'),
  LEARN_STEPS_ENABLED: true,
  WELCOME_V3_ENABLED: true,
}))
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
    insert into private_users values ('a', '{"keep": true}'), ('b', '{}')`)
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    oneOrNone: async (sql: string, params: string[]) =>
      (await db.query(sql, params)).rows[0] ?? null,
  } as ReturnType<typeof createSupabaseDirectClient>)
}, 30000)
afterAll(async () => {
  await db.close()
})

const record = (step: LearnStep, uid = 'a') =>
  recordLearnStep(
    { step },
    { uid } as AuthedUser,
    { path: '/record-learn-step' } as Request
  )

it('accepts only authenticated progress on the caller’s two learning steps', () => {
  const route = API['record-learn-step']
  expect(route.authed).toBe(true)
  expect(route.props.safeParse({ step: 'starter-trades' }).success).toBe(false)
  expect(route.props.safeParse({ step: 'quests', userId: 'b' }).success).toBe(
    false
  )
})

it('records concurrent opens once without changing other private data or paying', async () => {
  await Promise.all([record('quests'), record('quests'), record('loan-chest')])
  const { rows } = await db.query<{
    data: { keep?: boolean; learnSteps?: string[] }
  }>('select data from private_users order by id')
  expect(rows[0].data.keep).toBe(true)
  expect(rows[0].data.learnSteps?.sort()).toEqual(['loan-chest', 'quests'])
  expect(rows[1].data).toEqual({})
  expect(broadcastUpdatedPrivateUser).toHaveBeenCalledTimes(2)
})

it('rate limits repeated calls per user', async () => {
  await Promise.all(times(10, () => record('quests', 'b')))
  await expect(record('quests', 'b')).rejects.toMatchObject({ code: 429 })
  await expect(record('quests')).resolves.toBeUndefined()
})

it('shows a tip to only one tab and never replays it after skipping', async () => {
  const send = (event: WelcomeTipEvent) =>
    recordWelcomeTip(
      { event },
      { uid: 'a' } as AuthedUser,
      { path: '/record-welcome-tip' } as Request
    )
  expect(await send('bet')).toEqual({ recorded: false })
  await send('start')
  const results = await Promise.all([send('balance'), send('balance')])
  expect(results).toEqual(
    expect.arrayContaining([{ recorded: true }, { recorded: false }])
  )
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
  expect(await send('start')).toEqual({ recorded: false })
  expect(await send('bet')).toEqual({ recorded: false })
})
