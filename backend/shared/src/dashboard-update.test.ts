// The dashboard create and update endpoints against a real Postgres engine
// (PGlite), with real transactions: a failed statement aborts the transaction
// and a thrown error rolls it back, as in production.
jest.mock('api/helpers/require-profile', () => ({ requireProfile: jest.fn() }))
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
  revalidateStaticProps: jest.fn(),
}))
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  // The real query helpers: updateDashboardGroups builds its insert with them.
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('./analytics', () => ({ track: jest.fn() }))

import { PGlite } from '@electric-sql/pglite'
import { NextFunction, Request, Response } from 'express'
import { ITask } from 'pg-promise'
import { ENV_CONFIG, MOD_IDS } from 'common/envs/constants'
import { BanType, User } from 'common/user'
import { createdashboard } from 'api/create-dashboard'
import { updatedashboard } from 'api/update-dashboard'
import { updateDashboardGroups } from './supabase/dashboard'
import { createSupabaseDirectClient, pgp } from './supabase/init'
import { getUser } from './utils'

jest.setTimeout(30_000)

const MOD = MOD_IDS[0]
const ADMIN = ENV_CONFIG.adminIds[0]
const CREATOR = 'dashboard-creator'
const STRANGER = 'someone-else'

let db: PGlite
let creatorBan: BanType | undefined
// Every statement sent inside a transaction, in order.
let statements: string[] = []

type Rows = Record<string, unknown>[]
// Runs one statement whose parameters are already written into its text.
type Runner = (sql: string) => Promise<Rows>

// The pg-promise calls the handlers use, over PGlite. pg-promise formats the
// parameters into the query text itself, as it does in production.
const taskOver = (runner: Runner, track: <T>(p: Promise<T>) => Promise<T>) => {
  const rows = (sql: string, params?: unknown[]) =>
    track(runner(pgp.as.format(sql, params)))
  return {
    none: async (sql: string, params?: unknown[]) => {
      await rows(sql, params)
    },
    one: async (sql: string, params?: unknown[]) => {
      const result = await rows(sql, params)
      if (result.length !== 1)
        throw new Error('No data returned from the query.')
      return result[0]
    },
    oneOrNone: async (sql: string, params?: unknown[]) => {
      const result = await rows(sql, params)
      if (result.length > 1) throw new Error('Multiple rows were not expected.')
      return result[0] ?? null
    },
    manyOrNone: rows,
  }
}

const client = {
  ...taskOver(
    async (sql) => (await db.query<Rows[number]>(sql)).rows,
    (p) => p
  ),
  // The ban check reads the caller's account and active bans together.
  multi: async (_sql: string, [id]: string[]) => [
    [{ id, data: {} }],
    id === CREATOR && creatorBan ? [{ user_id: id, ban_type: creatorBan }] : [],
  ],
  // A transaction that commits when the function resolves and rolls back when
  // it throws. It also refuses a function that returns while statements it
  // started are still running: those are statements nobody awaited.
  tx: async <T>(run: (task: unknown) => Promise<T>) => {
    let result: T | undefined
    await db.transaction(async (tx) => {
      const running = new Set<Promise<unknown>>()
      const track = <R>(p: Promise<R>) => {
        running.add(p)
        // Marks the promise as handled so an un-awaited failure shows up as
        // the error below, not as a crash of the test process.
        p.catch(() => undefined).finally(() => running.delete(p))
        return p
      }
      const task = taskOver(async (sql) => {
        statements.push(sql)
        return (await tx.query<Rows[number]>(sql)).rows
      }, track)
      result = await run(task)
      if (running.size > 0)
        throw new Error(
          `${running.size} statement(s) were still running when the transaction function returned`
        )
    })
    return result as T
  },
}

type Handler = (req: Request, res: Response, next: NextFunction) => unknown
const call = async (handler: Handler, uid: string, body: object) => {
  const json = jest.fn()
  const next = jest.fn()
  await handler(
    {
      get: (header: string) => (header === 'X-Local-User' ? uid : undefined),
      body,
    } as unknown as Request,
    { status: () => ({ json }) } as unknown as Response,
    next
  )
  const error = next.mock.calls[0]?.[0] as
    | { name?: string; code?: unknown }
    | undefined
  const isApiError = error?.name === 'APIError'
  return {
    ok: json.mock.calls.length === 1 && !error,
    // What the API's error handler answers: an APIError's own status, and 500
    // for anything else (a database error among them).
    code: error ? (isApiError ? error.code : 500) : undefined,
    // The Postgres error code, when the database refused a statement.
    dbCode: error && !isApiError ? error.code : undefined,
    body: json.mock.calls[0]?.[0] as Record<string, unknown> | undefined,
  }
}

// Postgres: foreign_key_violation.
const FOREIGN_KEY_VIOLATION = '23503'

const update = (uid: string, dashboardId: string, topics: string[]) =>
  call(updatedashboard as Handler, uid, {
    title: 'New title',
    dashboardId,
    items: [{ type: 'link', url: 'https://example.com/new' }],
    topics,
  })

const create = (uid: string, title: string, topics: string[]) =>
  call(createdashboard as Handler, uid, { title, items: [], topics })

const addDashboard = async (topics: string[]) => {
  const { rows } = await db.query<{ id: string }>(
    `insert into dashboards (slug, creator_id, title, items)
     values ('slug-' || gen_random_uuid()::text, $1, 'Old title', '[]')
     returning id`,
    [CREATOR]
  )
  for (const topic of topics)
    await db.query(
      `insert into dashboard_groups (dashboard_id, group_id) values ($1, $2)`,
      [rows[0].id, topic]
    )
  return rows[0].id
}

const titleOf = async (id: string) =>
  (
    await db.query<{ title: string }>(
      `select title from dashboards where id = $1`,
      [id]
    )
  ).rows[0]?.title
const topicsOf = async (id: string) =>
  (
    await db.query<{ group_id: string }>(
      `select group_id from dashboard_groups where dashboard_id = $1 order by 1`,
      [id]
    )
  ).rows.map((r) => r.group_id)
const countDashboards = async () =>
  Number(
    (await db.query<{ n: number }>(`select count(*) as n from dashboards`))
      .rows[0].n
  )

beforeAll(async () => {
  db = new PGlite()
  // The keys are the ones the real tables have: a topic that does not exist,
  // or the same topic twice, makes the insert fail.
  await db.exec(`
    create table groups (id text primary key);
    create table dashboards (
      id text primary key default gen_random_uuid()::text,
      slug text not null unique,
      creator_id text not null,
      title text,
      items jsonb,
      creator_username text,
      creator_name text,
      creator_avatar_url text
    );
    create table dashboard_groups (
      dashboard_id text not null references dashboards (id),
      group_id text not null references groups (id),
      primary key (dashboard_id, group_id)
    );
    insert into groups values ('politics'), ('sports'), ('tech');
  `)
})
afterAll(() => db.close())
beforeEach(() => {
  statements = []
  creatorBan = undefined
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest
    .mocked(getUser)
    .mockImplementation(
      async (id) =>
        ({ id, username: 'user', name: 'User', avatarUrl: '' } as User)
    )
})

test('the test accounts are what they claim to be', () => {
  expect(MOD).toBeTruthy()
  expect(ADMIN).toBeTruthy()
  for (const uid of [CREATOR, STRANGER]) {
    expect(MOD_IDS).not.toContain(uid)
    expect(ENV_CONFIG.adminIds).not.toContain(uid)
  }
})

describe('dashboard posting bans', () => {
  test('refuses creation before writing a dashboard or topics', async () => {
    creatorBan = 'posting'
    const before = await countDashboards()
    const result = await create(CREATOR, 'Blocked board', ['tech'])
    expect(result).toMatchObject({ ok: false, code: 403 })
    expect(statements).toEqual([])
    expect(await countDashboards()).toBe(before)
  })

  test('refuses an edit by the owner without changing the dashboard or topics', async () => {
    creatorBan = 'posting'
    const id = await addDashboard(['politics'])
    const result = await update(CREATOR, id, ['tech'])
    expect(result).toMatchObject({ ok: false, code: 403 })
    expect(statements).toEqual([])
    expect(await titleOf(id)).toBe('Old title')
    expect(await topicsOf(id)).toEqual(['politics'])
  })

  test.each<[string, BanType | undefined]>([
    ['an unbanned owner', undefined],
    ['an owner with only a trading ban', 'trading'],
  ])('%s can create and edit a dashboard', async (_, ban) => {
    creatorBan = ban
    const result = await create(CREATOR, 'My board', ['politics'])
    expect(result.ok).toBe(true)
    const id = String(result.body?.id)
    expect(await titleOf(id)).toBe('My board')
    expect((await update(CREATOR, id, ['tech'])).ok).toBe(true)
    expect(await titleOf(id)).toBe('New title')
    expect(await topicsOf(id)).toEqual(['tech'])
  })
})

describe('updating a dashboard', () => {
  test('saves the title and replaces the topics', async () => {
    const id = await addDashboard(['politics', 'sports'])
    const result = await update(CREATOR, id, ['tech', 'sports'])
    expect(result).toMatchObject({ ok: true })
    expect(result.body).toMatchObject({
      updateDashboard: { id, title: 'New title', topics: ['tech', 'sports'] },
    })
    expect(await titleOf(id)).toBe('New title')
    expect(await topicsOf(id)).toEqual(['sports', 'tech'])
  })

  test('an empty topic list clears the topics', async () => {
    const id = await addDashboard(['politics'])
    expect((await update(CREATOR, id, [])).ok).toBe(true)
    expect(await topicsOf(id)).toEqual([])
  })

  test('a topic that does not exist fails the whole update: nothing is saved and the caller is told', async () => {
    const id = await addDashboard(['politics', 'sports'])
    const result = await update(CREATOR, id, ['tech', 'no-such-topic'])
    // Not a success, and not left for the process to trip over later: the
    // database's refusal is what the request fails with.
    expect(result).toMatchObject({
      ok: false,
      code: 500,
      dbCode: FOREIGN_KEY_VIOLATION,
    })
    expect(await titleOf(id)).toBe('Old title')
    expect(await topicsOf(id)).toEqual(['politics', 'sports'])
  })

  test('returns and saves each topic once', async () => {
    const id = await addDashboard([])
    const result = await update(CREATOR, id, ['tech', 'tech', 'sports'])
    expect(result.body).toMatchObject({
      updateDashboard: { topics: ['tech', 'sports'] },
    })
    expect(await topicsOf(id)).toEqual(['sports', 'tech'])
  })

  test('someone else cannot edit it, and its topics are not even touched', async () => {
    const id = await addDashboard(['politics'])
    const result = await update(STRANGER, id, ['tech'])
    expect(result).toMatchObject({ ok: false, code: 404 })
    expect(await titleOf(id)).toBe('Old title')
    expect(await topicsOf(id)).toEqual(['politics'])
    // Stopped at the first statement: no delete or insert of topics was sent.
    expect(statements.filter((sql) => /dashboard_groups/.test(sql))).toEqual([])
  })

  test('a dashboard that does not exist is a 404', async () => {
    expect(await update(CREATOR, 'no-such-dashboard', ['tech'])).toMatchObject({
      ok: false,
      code: 404,
    })
  })

  test.each([
    ['a mod', MOD],
    ['an admin', ADMIN],
  ])("%s can edit someone else's dashboard", async (_, uid) => {
    const id = await addDashboard(['politics'])
    expect((await update(uid, id, ['tech'])).ok).toBe(true)
    expect(await titleOf(id)).toBe('New title')
    expect(await topicsOf(id)).toEqual(['tech'])
  })

  test('the statements run one after another inside the transaction', async () => {
    const id = await addDashboard(['politics'])
    await update(CREATOR, id, ['tech'])
    expect(
      statements.map((sql) => sql.trim().split(/\s+/, 3).join(' '))
    ).toEqual([
      'update dashboards set',
      'delete from dashboard_groups',
      'insert into "dashboard_groups"("dashboard_id","group_id")',
    ])
  })
})

describe('creating a dashboard', () => {
  test('creates the dashboard with its topics', async () => {
    const result = await create(STRANGER, 'A new board', ['politics', 'tech'])
    expect(result.ok).toBe(true)
    const id = String(result.body?.id)
    expect(await titleOf(id)).toBe('A new board')
    expect(await topicsOf(id)).toEqual(['politics', 'tech'])
  })

  test('retries when another creator takes the slug after the check', async () => {
    const title = 'Shared board'
    const read = client.manyOrNone
    const check = jest
      .spyOn(client, 'manyOrNone')
      .mockImplementationOnce(async (sql, params) => {
        const rows = await read(sql, params)
        await db.query(
          `insert into dashboards (slug, creator_id, title) values ($1, $2, $3)`,
          ['shared-board', CREATOR, title]
        )
        return rows
      })
    const result = await create(STRANGER, title, ['tech'])
    check.mockRestore()

    expect(result).toHaveProperty(
      'body.slug',
      expect.stringMatching(/^shared-board-[a-z0-9]{8}$/i)
    )
    const { rows } = await db.query(
      `select id, creator_id, slug from dashboards where title = $1 order by slug`,
      [title]
    )
    expect(rows).toEqual([
      { id: expect.any(String), creator_id: CREATOR, slug: 'shared-board' },
      { id: result.body?.id, creator_id: STRANGER, slug: result.body?.slug },
    ])
    expect(await topicsOf(String(result.body?.id))).toEqual(['tech'])
  })

  test('a topic that does not exist fails the creation and leaves no dashboard behind', async () => {
    const before = await countDashboards()
    const result = await create(STRANGER, 'Half made', ['no-such-topic'])
    expect(result).toMatchObject({
      ok: false,
      code: 500,
      dbCode: FOREIGN_KEY_VIOLATION,
    })
    expect(await countDashboards()).toBe(before)
    const leftover = await db.query(
      `select 1 from dashboards where title = 'Half made'`
    )
    expect(leftover.rows).toEqual([])
  })

  test('the same topic twice is saved once', async () => {
    const result = await create(STRANGER, 'Twice', ['tech', 'tech'])
    expect(result.ok).toBe(true)
    expect(await topicsOf(String(result.body?.id))).toEqual(['tech'])
  })
})

describe('updateDashboardGroups', () => {
  const inTransaction = <T>(run: (txn: ITask<{}>) => Promise<T>) =>
    client.tx((task) => run(task as ITask<{}>))

  test('resolves only after both statements have run', async () => {
    const id = await addDashboard(['politics'])
    await inTransaction((txn) => updateDashboardGroups(id, ['sports'], txn))
    expect(await topicsOf(id)).toEqual(['sports'])
  })

  test('rejects when the insert fails, and the old topics survive the rollback', async () => {
    const id = await addDashboard(['politics'])
    await expect(
      inTransaction((txn) => updateDashboardGroups(id, ['no-such-topic'], txn))
    ).rejects.toThrow(/foreign key/)
    expect(await topicsOf(id)).toEqual(['politics'])
  })
})
