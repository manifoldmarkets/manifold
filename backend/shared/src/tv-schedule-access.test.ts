jest.mock('./utils', () => ({
  LOCAL_ONLY: true,
  // Every level: the endpoint wrapper also logs requests made by staff.
  log: Object.assign(jest.fn(), {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  getUser: jest.fn(),
}))
jest.mock('./supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('./supabase/contracts', () => ({
  getContractIdFromSlug: jest.fn(
    async (_pg: unknown, slug: string) => `contract-of-${slug}`
  ),
}))
jest.mock('./websockets/helpers', () => ({
  broadcastTVScheduleUpdate: jest.fn(),
}))
jest.mock('api/helpers/rate-limit', () => ({ getActiveUserBans: jest.fn() }))

import { PGlite } from '@electric-sql/pglite'
import { NextFunction, Request, Response } from 'express'
import * as pgPromise from 'pg-promise'
import { ENV_CONFIG, MOD_IDS } from 'common/envs/constants'
import { User, UserBan } from 'common/user'
import { getActiveUserBans } from 'api/helpers/rate-limit'
import { deletetv, settv } from 'api/set-tv'
import { createSupabaseDirectClient } from './supabase/init'
import { getUser } from './utils'
import { broadcastTVScheduleUpdate } from './websockets/helpers'

jest.setTimeout(30_000)

const MOD = MOD_IDS[0]
const ADMIN = ENV_CONFIG.adminIds[0]
const CREATOR = 'event-creator'
const STRANGER = 'someone-else'

const pgp = pgPromise()
let db: PGlite
// pg-promise formats the parameters into the query text itself, as it does in
// production; PGlite runs the result.
// Every statement the endpoints sent, and a hook that runs right after each
// one, standing in for another request that commits in between.
let statements: string[] = []
let afterStatement: (() => Promise<void>) | undefined
const run = async (sql: string, params?: unknown[]) => {
  statements.push(sql)
  const { rows } = await db.query<Record<string, unknown>>(
    pgp.as.format(sql, params)
  )
  await afterStatement?.()
  return rows
}
const client = {
  none: async (sql: string, params?: unknown[]) => {
    await run(sql, params)
  },
  one: async (sql: string, params?: unknown[]) => {
    const rows = await run(sql, params)
    if (rows.length !== 1) throw new Error('expected exactly one row')
    return rows[0]
  },
  oneOrNone: async (sql: string, params?: unknown[]) => {
    const rows = await run(sql, params)
    if (rows.length > 1) throw new Error('expected at most one row')
    return rows[0] ?? null
  },
}

type Handler = (req: Request, res: Response, next: NextFunction) => unknown

// Calls the endpoint the way express does. LOCAL_ONLY auth reads the caller
// from the X-Local-User header; no header is a signed-out request.
const call = async (
  handler: Handler,
  uid: string | undefined,
  body: object
) => {
  const json = jest.fn()
  const next = jest.fn()
  const res = { status: () => ({ json }) } as unknown as Response
  const req = {
    get: (header: string) => (header === 'X-Local-User' ? uid : undefined),
    body,
  } as unknown as Request
  await handler(req, res, next)
  const error = next.mock.calls[0]?.[0] as
    | { code?: number; message?: string }
    | undefined
  return { ok: json.mock.calls.length === 1 && !error, code: error?.code }
}

const edit = (uid: string | undefined, id: string | undefined, over = {}) =>
  call(settv as Handler, uid, {
    ...(id === undefined ? {} : { id }),
    slug: 'new-market',
    streamId: 'new-stream',
    source: 'twitch',
    title: 'New title',
    startTime: '2026-12-01T10:00:00.000Z',
    endTime: '2026-12-01T12:00:00.000Z',
    isFeatured: true,
    ...over,
  })

const remove = (uid: string | undefined, id: string) =>
  call(deletetv as Handler, uid, { id })

type EventRow = {
  id: number
  creator_id: string
  contract_id: string
  stream_id: string
  source: string
  title: string
  is_featured: boolean
}
const getEvent = async (id: string) =>
  (
    await db.query<EventRow>(
      `select id, creator_id, contract_id, stream_id, source, title, is_featured
       from tv_schedule where id = $1`,
      [Number(id)]
    )
  ).rows[0]

const ORIGINAL = {
  creator_id: CREATOR,
  contract_id: 'original-contract',
  stream_id: 'original-stream',
  source: 'youtube',
  title: 'Original title',
}

// A fresh event owned by CREATOR; returns its id as the client sends it.
const addEvent = async (isFeatured = false) => {
  const { rows } = await db.query<{ id: number }>(
    `insert into tv_schedule (creator_id, contract_id, stream_id, source, title, start_time, end_time, is_featured)
     values ($1, $2, $3, $4, $5, '2026-11-25T10:00:00Z', '2026-11-25T12:00:00Z', $6)
     returning id`,
    [
      ORIGINAL.creator_id,
      ORIGINAL.contract_id,
      ORIGINAL.stream_id,
      ORIGINAL.source,
      ORIGINAL.title,
      isFeatured,
    ]
  )
  return rows[0].id.toString()
}

const postingBan = { ban_type: 'posting' } as UserBan
const tradingBan = { ban_type: 'trading' } as UserBan

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table tv_schedule (
      contract_id text not null,
      creator_id text not null,
      end_time timestamp with time zone not null,
      id serial not null primary key,
      is_featured boolean default false,
      schedule_created_time timestamp with time zone default now(),
      source text not null,
      start_time timestamp with time zone not null,
      stream_id text not null,
      title text not null
    );
  `)
})
afterAll(() => db.close())
beforeEach(() => {
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(getActiveUserBans).mockReset().mockResolvedValue([])
  // Every caller has an ordinary account unless a test says otherwise.
  jest
    .mocked(getUser)
    .mockReset()
    .mockImplementation(async (id) => ({ id } as User))
  jest.mocked(broadcastTVScheduleUpdate).mockClear()
  statements = []
  afterStatement = undefined
})

test('the test accounts are what they claim to be', () => {
  expect(MOD).toBeTruthy()
  expect(ADMIN).toBeTruthy()
  for (const uid of [CREATOR, STRANGER]) {
    expect(MOD_IDS).not.toContain(uid)
    expect(ENV_CONFIG.adminIds).not.toContain(uid)
  }
})

describe('editing a TV event', () => {
  test('another user cannot change it, and the event is left as it was', async () => {
    const id = await addEvent(true)
    expect(await edit(STRANGER, id)).toEqual({ ok: false, code: 403 })
    expect(await getEvent(id)).toMatchObject({ ...ORIGINAL, is_featured: true })
  })

  test('its creator can change it', async () => {
    const id = await addEvent()
    expect(await edit(CREATOR, id)).toEqual({ ok: true, code: undefined })
    expect(await getEvent(id)).toMatchObject({
      creator_id: CREATOR,
      contract_id: 'contract-of-new-market',
      stream_id: 'new-stream',
      source: 'twitch',
      title: 'New title',
      // Only mods and admins can feature an event.
      is_featured: false,
    })
  })

  test.each([
    ['a mod', MOD],
    ['an admin', ADMIN],
  ])('%s can change and feature it; it stays the creator’s', async (_, uid) => {
    const id = await addEvent()
    expect(await edit(uid, id)).toEqual({ ok: true, code: undefined })
    expect(await getEvent(id)).toMatchObject({
      creator_id: CREATOR,
      title: 'New title',
      is_featured: true,
    })
  })

  test('pages showing the schedule hear of a change, but not of a refusal', async () => {
    const id = await addEvent()
    await edit(STRANGER, id)
    expect(broadcastTVScheduleUpdate).not.toHaveBeenCalled()
    await edit(CREATOR, id)
    expect(broadcastTVScheduleUpdate).toHaveBeenCalledTimes(1)
  })

  test('changes only the event that was named', async () => {
    const id = await addEvent()
    const other = await addEvent()
    expect((await edit(CREATOR, id)).ok).toBe(true)
    expect(await getEvent(other)).toMatchObject(ORIGINAL)
  })

  test('an event that does not exist is a 404, for anyone', async () => {
    for (const uid of [STRANGER, CREATOR, MOD])
      expect(await edit(uid, '999999')).toEqual({ ok: false, code: 404 })
  })

  test.each(['abc', '1 or 1=1', '-1', '1.5', '', '12345678901'])(
    'an id that is not a plain number (%p) is refused',
    async (badId) => {
      const id = await addEvent()
      expect(await edit(CREATOR, badId)).toEqual({ ok: false, code: 400 })
      expect(await getEvent(id)).toMatchObject(ORIGINAL)
    }
  )

  test('a signed-out caller is refused', async () => {
    const id = await addEvent()
    expect(await edit(undefined, id)).toEqual({ ok: false, code: 401 })
    expect(await getEvent(id)).toMatchObject(ORIGINAL)
  })
})

describe('scheduling a TV event', () => {
  const countEvents = async () =>
    Number(
      (await db.query<{ n: number }>(`select count(*) as n from tv_schedule`))
        .rows[0].n
    )

  test('any signed-in user can schedule one, as themselves and not featured', async () => {
    const before = await countEvents()
    expect(await edit(STRANGER, undefined)).toEqual({ ok: true })
    expect(await countEvents()).toBe(before + 1)
    const { rows } = await db.query<EventRow>(
      `select creator_id, title, is_featured from tv_schedule order by id desc limit 1`
    )
    expect(rows[0]).toMatchObject({
      creator_id: STRANGER,
      title: 'New title',
      is_featured: false,
    })
    expect(broadcastTVScheduleUpdate).toHaveBeenCalledTimes(1)
  })

  test('a user banned from posting cannot schedule or edit, but can still delete their own', async () => {
    const id = await addEvent()
    const before = await countEvents()
    jest.mocked(getActiveUserBans).mockResolvedValue([postingBan])

    expect(await edit(CREATOR, undefined)).toEqual({ ok: false, code: 403 })
    expect(await edit(CREATOR, id)).toEqual({ ok: false, code: 403 })
    expect(await countEvents()).toBe(before)
    expect(await getEvent(id)).toMatchObject(ORIGINAL)
    expect(getActiveUserBans).toHaveBeenCalledWith(CREATOR, client)

    expect(await remove(CREATOR, id)).toEqual({ ok: true })
    expect(await getEvent(id)).toBeUndefined()
  })

  test('a ban of another kind does not stop scheduling', async () => {
    jest.mocked(getActiveUserBans).mockResolvedValue([tradingBan])
    expect((await edit(STRANGER, undefined)).ok).toBe(true)
  })

  // The older way an account is stopped from posting: a flag on the user,
  // with no row in user_bans. Account deletion sets it too, and a deleted
  // account's session can still sign requests.
  test.each([
    ['only the older posting flag', { isBannedFromPosting: true }, 403],
    ['been deleted', { userDeleted: true, isBannedFromPosting: true }, 403],
    ['been deleted, flag aside', { userDeleted: true }, 403],
  ])(
    'an account that has %s, and no ban on record, cannot schedule or edit',
    async (_, flags, code) => {
      const id = await addEvent()
      const before = await countEvents()
      jest
        .mocked(getUser)
        .mockImplementation(async (uid) => ({ id: uid, ...flags } as User))
      // No active ban rows at all.
      jest.mocked(getActiveUserBans).mockResolvedValue([])

      expect(await edit(CREATOR, undefined)).toEqual({ ok: false, code })
      expect(await edit(CREATOR, id)).toEqual({ ok: false, code })
      expect(await countEvents()).toBe(before)
      expect(await getEvent(id)).toMatchObject(ORIGINAL)
      expect(getUser).toHaveBeenCalledWith(CREATOR, client)

      // Taking their own event down is still allowed.
      expect(await remove(CREATOR, id)).toEqual({ ok: true })
      expect(await getEvent(id)).toBeUndefined()
    }
  )

  test('a caller with no account row cannot schedule or edit', async () => {
    const id = await addEvent()
    const before = await countEvents()
    jest.mocked(getUser).mockResolvedValue(null)
    expect(await edit(CREATOR, undefined)).toEqual({ ok: false, code: 401 })
    expect(await edit(CREATOR, id)).toEqual({ ok: false, code: 401 })
    expect(await countEvents()).toBe(before)
    expect(await getEvent(id)).toMatchObject(ORIGINAL)
  })

  test('a mod or admin is held to the same rule', async () => {
    const id = await addEvent()
    jest
      .mocked(getUser)
      .mockImplementation(
        async (uid) => ({ id: uid, isBannedFromPosting: true } as User)
      )
    expect(await edit(MOD, id)).toEqual({ ok: false, code: 403 })
    expect(await edit(ADMIN, undefined)).toEqual({ ok: false, code: 403 })
    expect(await getEvent(id)).toMatchObject(ORIGINAL)
  })
})

describe('the answer comes from the statement that did the write', () => {
  const touching = () => statements.filter((sql) => /tv_schedule/.test(sql))

  // Another request creating the event with this id, committed straight after
  // the edit or delete found nothing there.
  const createdJustAfter = (id: number) => {
    let done = false
    afterStatement = async () => {
      if (done) return
      done = true
      await db.query(
        `insert into tv_schedule (id, creator_id, contract_id, stream_id, source, title, start_time, end_time)
         values ($1, 'late-creator', 'c', 's', 'youtube', 'Created a moment later', now(), now())`,
        [id]
      )
    }
  }

  test.each([
    ['a mod', MOD],
    ['a stranger', STRANGER],
  ])(
    'deleting an id that did not exist is a 404 for %s, even if the event appears a moment later',
    async (_, uid) => {
      const id = uid === MOD ? 700001 : 700002
      createdJustAfter(id)
      expect(await remove(uid, String(id))).toEqual({ ok: false, code: 404 })
      // The event created a moment later is untouched.
      expect(await getEvent(String(id))).toMatchObject({
        title: 'Created a moment later',
      })
      expect(touching()).toHaveLength(1)
    }
  )

  test('editing an id that did not exist is a 404, even if the event appears a moment later', async () => {
    createdJustAfter(700003)
    // The statement after the ban and account checks is the edit itself.
    expect(await edit(MOD, '700003')).toEqual({ ok: false, code: 404 })
    expect(await getEvent('700003')).toMatchObject({
      creator_id: 'late-creator',
      title: 'Created a moment later',
    })
    expect(touching()).toHaveLength(1)
  })

  test('one statement decides and writes, for an allowed and a refused caller alike', async () => {
    const id = await addEvent()
    expect((await edit(STRANGER, id)).code).toBe(403)
    expect((await remove(STRANGER, id)).code).toBe(403)
    expect((await edit(CREATOR, id)).ok).toBe(true)
    expect((await remove(CREATOR, id)).ok).toBe(true)
    const sent = touching()
    expect(sent).toHaveLength(4)
    for (const sql of sent) {
      // The event's row is locked, and the rule sits on the write.
      expect(sql).toMatch(/for update/)
      expect(sql).toMatch(/\(\$\d+ or creator_id = \$\d+\)/)
    }
  })
})

describe('deleting a TV event', () => {
  test('another user cannot delete it', async () => {
    const id = await addEvent()
    expect(await remove(STRANGER, id)).toEqual({ ok: false, code: 403 })
    expect(await getEvent(id)).toMatchObject(ORIGINAL)
    expect(broadcastTVScheduleUpdate).not.toHaveBeenCalled()
  })

  test.each([
    ['its creator', CREATOR],
    ['a mod', MOD],
    ['an admin', ADMIN],
  ])('%s can delete it, and only it', async (_, uid) => {
    const id = await addEvent()
    const other = await addEvent()
    expect(await remove(uid, id)).toEqual({ ok: true })
    expect(await getEvent(id)).toBeUndefined()
    expect(await getEvent(other)).toMatchObject(ORIGINAL)
    expect(broadcastTVScheduleUpdate).toHaveBeenCalledTimes(1)
  })

  test('an event that does not exist is a 404', async () => {
    expect(await remove(CREATOR, '999999')).toEqual({ ok: false, code: 404 })
    expect(await remove(MOD, '999999')).toEqual({ ok: false, code: 404 })
  })

  test('an id that is not a plain number, or a signed-out caller, is refused', async () => {
    const id = await addEvent()
    expect(await remove(MOD, `${id} or 1=1`)).toEqual({ ok: false, code: 400 })
    expect(await remove(undefined, id)).toEqual({ ok: false, code: 401 })
    expect(await getEvent(id)).toMatchObject(ORIGINAL)
  })
})
