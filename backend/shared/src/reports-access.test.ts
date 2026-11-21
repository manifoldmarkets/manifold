jest.mock('./utils', () => ({ LOCAL_ONLY: true, log: { warn: jest.fn() } }))
jest.mock('./supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))

import { PGlite } from '@electric-sql/pglite'
import { Request, Response } from 'express'
import * as pgPromise from 'pg-promise'
import { API } from 'common/api/schema'
import { ENV_CONFIG, MOD_IDS } from 'common/envs/constants'
import { Row } from 'common/supabase/utils'
import { AuthedUser, typedEndpoint } from 'api/helpers/endpoint'
import { getModReports } from 'api/get-mod-reports'
import { getUserReports } from 'api/get-user-reports'
import { createSupabaseDirectClient } from './supabase/init'

jest.setTimeout(30_000)

const MOD = MOD_IDS[0]
const ADMIN = ENV_CONFIG.adminIds[0]
const USER = 'ordinary-user'

type DirectClient = ReturnType<typeof createSupabaseDirectClient>
const useClient = (client: object) =>
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(client as unknown as DirectClient)

const readModReports = (uid: string, props: Record<string, unknown>) =>
  getModReports(
    API['get-mod-reports'].props.parse(props),
    { uid } as AuthedUser,
    {} as Request
  )

const readUserReports = (uid: string, props: Record<string, unknown> = {}) =>
  getUserReports(
    API['get-user-reports'].props.parse(props),
    { uid } as AuthedUser,
    {} as Request
  ) as Promise<{ reports: Row<'reports'>[] }>

beforeEach(() => jest.mocked(createSupabaseDirectClient).mockReset())

test('the test accounts are what they claim to be', () => {
  expect(MOD).toBeTruthy()
  expect(ADMIN).toBeTruthy()
  expect(MOD_IDS).not.toContain(USER)
  expect(ENV_CONFIG.adminIds).not.toContain(USER)
})

test('both report reads need a signed-in caller', async () => {
  for (const name of ['get-mod-reports', 'get-user-reports'] as const) {
    expect(API[name].authed).toBe(true)
    const handler = jest.fn()
    const next = jest.fn()
    await typedEndpoint(name, handler)(
      { get: () => undefined } as unknown as Request,
      {} as Response,
      next
    )
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 401 }))
    expect(handler).not.toHaveBeenCalled()
  }
})

describe('get-mod-reports', () => {
  test.each([
    ['a page of reports', { statuses: ['new'] }],
    ['the count', { statuses: ['new'], count: true }],
    ['an empty status list', { statuses: [] }],
  ])('refuses %s to a user who is not a mod or admin', async (_, props) => {
    await expect(readModReports(USER, props)).rejects.toMatchObject({
      code: 403,
    })
    // Refused before any query runs.
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  })

  test.each([
    ['a mod', MOD],
    ['an admin', ADMIN],
  ])('serves the reports and the count to %s', async (_, uid) => {
    const report = { report_id: 7, status: 'new' }
    const manyOrNone = jest.fn(async () => [report])
    const one = jest.fn(async () => ({ count: 3 }))
    useClient({ manyOrNone, one })

    await expect(readModReports(uid, { statuses: ['new'] })).resolves.toEqual({
      status: 'success',
      reports: [report],
    })
    await expect(
      readModReports(uid, { statuses: ['new'], count: true })
    ).resolves.toEqual({ status: 'success', count: 3, reports: [] })
    expect(manyOrNone).toHaveBeenCalledTimes(1)
    expect(one).toHaveBeenCalledTimes(1)
  })
})

describe('get-user-reports', () => {
  test('refuses a user who is not a mod or admin', async () => {
    await expect(readUserReports(USER)).rejects.toMatchObject({ code: 403 })
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  })

  test('bounds the page size, offset and cursor', () => {
    const { props } = API['get-user-reports']
    expect(props.parse({})).toEqual({ limit: 50, offset: 0, order: 'desc' })
    expect(props.safeParse({ limit: '100' }).success).toBe(true)
    for (const bad of [
      { limit: '101' },
      { limit: '0' },
      { limit: '1.5' },
      { offset: '-1' },
      { order: 'sideways' },
      { cursorTime: 'yesterday' },
      { status: 'dismissed' },
    ])
      expect(props.safeParse(bad).success).toBe(false)
    // The timestamp format the endpoint itself returns is a valid cursor.
    expect(
      props.safeParse({ cursorTime: '2026-11-01T10:00:00.123456Z' }).success
    ).toBe(true)
  })

  describe('against a database', () => {
    const pgp = pgPromise()
    let db: PGlite
    // pg-promise formats the parameters into the query text itself, as it does
    // in production; PGlite runs the result.
    const client = {
      manyOrNone: async (sql: string, params?: unknown[]) =>
        (await db.query(pgp.as.format(sql, params))).rows,
    }

    const insert = (
      id: string,
      createdTime: string,
      dismissedBy: string | null = null
    ) =>
      db.query(
        `insert into reports (id, user_id, content_owner_id, content_type, content_id, description, created_time, dismissed_by_user_id)
         values ($1, 'reporter', 'owner', 'comment', 'content-' || $1, 'because ' || $1, $2, $3)`,
        [id, createdTime, dismissedBy]
      )

    beforeAll(async () => {
      db = new PGlite()
      await db.exec(`
        create table reports (
          content_id text not null,
          content_owner_id text not null,
          content_type text not null,
          created_time timestamp with time zone default now(),
          description text,
          id text not null,
          parent_id text,
          parent_type text,
          user_id text not null,
          dismissed_by_user_id text
        );
      `)
      await insert('a', '2026-11-01T10:00:00.000001Z')
      // Same instant as c, d and the dismissed x: the id breaks the tie.
      await insert('b', '2026-11-01T10:00:00.000002Z')
      await insert('c', '2026-11-01T10:00:00.000002Z')
      await insert('x', '2026-11-01T10:00:00.000002Z', 'some-mod')
      await insert('d', '2026-11-01T10:00:00.000002Z')
      // One microsecond later: lost if the cursor were rounded to milliseconds.
      await insert('e', '2026-11-01T10:00:00.000003Z')
      await insert('y', '2026-11-02T00:00:00Z', 'some-mod')
      await insert('f', '2026-11-03T00:00:00Z')
    })
    afterAll(() => db.close())
    beforeEach(() => useClient(client))

    // Pages the way the report pages do: the last row of a full page is the
    // cursor for the next one.
    const readAll = async (order: 'asc' | 'desc', limit: number) => {
      const ids: string[] = []
      let cursor: { cursorTime?: string; cursorId?: string } = {}
      for (let page = 0; page < 20; page++) {
        const { reports } = await readUserReports(MOD, {
          order,
          limit,
          ...cursor,
        })
        ids.push(...reports.map((r) => r.id))
        const last = reports.at(-1)
        if (reports.length < limit || !last?.created_time) return ids
        cursor = { cursorTime: last.created_time, cursorId: last.id }
      }
      throw new Error('paging did not end')
    }

    test('returns whole report rows, newest first, without dismissed ones', async () => {
      const { reports } = await readUserReports(ADMIN)
      expect(reports.map((r) => r.id)).toEqual(['f', 'e', 'd', 'c', 'b', 'a'])
      expect(reports[0]).toEqual({
        id: 'f',
        user_id: 'reporter',
        content_owner_id: 'owner',
        content_type: 'comment',
        content_id: 'content-f',
        description: 'because f',
        parent_id: null,
        parent_type: null,
        dismissed_by_user_id: null,
        created_time: '2026-11-03T00:00:00.000000Z',
      })
      // Microseconds survive, so the cursor can tell neighbouring rows apart.
      expect(reports[1].created_time).toBe('2026-11-01T10:00:00.000003Z')
    })

    test.each([1, 2, 3, 6, 100])(
      'pages through every open report exactly once (page size %i)',
      async (limit) => {
        expect(await readAll('desc', limit)).toEqual([
          'f',
          'e',
          'd',
          'c',
          'b',
          'a',
        ])
        expect(await readAll('asc', limit)).toEqual([
          'a',
          'b',
          'c',
          'd',
          'e',
          'f',
        ])
      }
    )

    test('supports offset paging and a cursor with no id', async () => {
      const page = await readUserReports(MOD, { limit: 2, offset: 2 })
      expect(page.reports.map((r) => r.id)).toEqual(['d', 'c'])

      const older = await readUserReports(MOD, {
        cursorTime: '2026-11-01T10:00:00.000002Z',
      })
      expect(older.reports.map((r) => r.id)).toEqual(['a'])
      const newer = await readUserReports(MOD, {
        order: 'asc',
        cursorTime: '2026-11-01T10:00:00.000002Z',
      })
      expect(newer.reports.map((r) => r.id)).toEqual(['e', 'f'])
    })

    test('treats the cursor as data, not as query text', async () => {
      const { reports } = await readUserReports(MOD, {
        cursorTime: '2026-11-04T00:00:00Z',
        cursorId: `'; drop table reports; --`,
      })
      expect(reports).toHaveLength(6)
      expect((await readUserReports(MOD)).reports).toHaveLength(6)
    })
  })
})
