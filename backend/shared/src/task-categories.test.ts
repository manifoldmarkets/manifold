import { PGlite, type Transaction } from '@electric-sql/pglite'
import type { Request } from 'express'

import { createTask } from 'api/create-task'
import { getCategories } from 'api/get-categories'
import { updateTask } from 'api/update-task'
import { createSupabaseDirectClient, pgp } from './supabase/init'

jest.mock('./utils', () => ({ log: jest.fn() }))
// The message-ban check has its own suite; this database has no ban tables.
jest.mock('api/helpers/rate-limit', () => ({
  throwIfBannedFromAction: jest.fn(async () => undefined),
}))
jest.mock('./monitoring/log', () => ({
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.setTimeout(30_000)

let db: PGlite
let deadlocksLeft: number
const transactions: string[][] = []
const taskLock = expect.stringMatching(/from tasks[\s\S]*for update/i)
const categoryCheck = expect.stringMatching(/from categories[\s\S]*for share/i)
const auth = { uid: 'alice', creds: { kind: 'key', data: 'test' } } as const
const bob = { ...auth, uid: 'bob' }
const req = {} as Request
const create = (category_id?: number) =>
  createTask({ text: 'new', priority: 0, category_id }, auth, req)
const move = (category_id: number) =>
  updateTask({ id: 1, category_id }, auth, req)
const categories = () => getCategories({}, auth, req)

// Use the same pg-promise formatting inside and outside the transaction.
const client = (pg: PGlite | Transaction, statements?: string[]) => {
  const rows = async (sql: string, params?: unknown[]) => {
    statements?.push(sql)
    if (deadlocksLeft && /insert into tasks|update tasks/.test(sql)) {
      deadlocksLeft--
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
    }
    return (await pg.query(pgp.as.format(sql, params))).rows
  }
  return {
    manyOrNone: rows,
    oneOrNone: async (sql: string, params?: unknown[]) => {
      const result = await rows(sql, params)
      if (result.length > 1) throw new Error('Expected at most one row')
      return result[0] ?? null
    },
    one: async (sql: string, params?: unknown[]) => {
      const result = await rows(sql, params)
      if (result.length !== 1) throw new Error('Expected exactly one row')
      return result[0]
    },
  }
}

type Run<T> = (tx: ReturnType<typeof client>) => Promise<T>

beforeAll(async () => {
  db = new PGlite({ parsers: { 20: Number } })
  const pg = {
    ...client(db),
    tx: <T>(...args: [Run<T>] | [object, Run<T>]) =>
      db.transaction((tx) => {
        if (args.length === 2) expect(args[0]).toStrictEqual({}) // Default isolation
        const run = args.length === 2 ? args[1] : args[0]
        const statements: string[] = []
        transactions.push(statements)
        return run(client(tx, statements))
      }),
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  await db.exec(`
    create table categories (
      id bigint primary key, user_id text not null, name text not null,
      display_order integer default 0, created_time timestamptz default now()
    );
    create table tasks (
      id bigserial primary key, creator_id text not null, assignee_id text not null,
      category_id bigint not null, text text not null, priority integer default 0,
      completed boolean default false, archived boolean default false
    );
    insert into categories (id, user_id, name) values
      (1, 'alice', 'Own'), (2, 'bob', 'Shared'), (3, 'bob', 'Private');
  `)
})
afterAll(() => db.close())

beforeEach(async () => {
  transactions.length = 0
  deadlocksLeft = 0
  await db.exec(`
    truncate tasks restart identity;
    insert into tasks (creator_id, assignee_id, category_id, text) values
      ('alice', 'alice', -1, 'inbox'),
      ('bob', 'alice', 2, 'assigned'),
      ('bob', 'bob', 3, 'private');
  `)
})

describe.each([
  { action: 'create', write: create, taskId: 4, sql: 'insert into tasks' },
  { action: 'move', write: move, taskId: 1, sql: 'update tasks' },
])('$action a task', ({ action, write, taskId, sql }) => {
  const statements = [
    ...(action === 'move' ? [taskLock] : []),
    categoryCheck,
    expect.stringContaining(sql),
  ]

  it('cannot grant access to an unrelated category', async () => {
    const visible = { categories: [{ name: 'Own' }, { name: 'Shared' }] }
    await expect(categories()).resolves.toMatchObject(visible)
    await expect(write(3)).rejects.toMatchObject({ code: 403 })
    await expect(categories()).resolves.toMatchObject(visible)
    const { rows } = await db.query(
      'select id, category_id from tasks order by id'
    )
    expect(rows).toEqual([
      { id: 1, category_id: -1 },
      { id: 2, category_id: 2 },
      { id: 3, category_id: 3 },
    ])
  })

  it('rejects a missing category even for id zero', async () => {
    await expect(write(0)).rejects.toMatchObject({ code: 403 })
  })

  it.each([1, 2])('can use accessible category %i', async (id) => {
    await write(id)
    const { rows } = await db.query(
      'select category_id from tasks where id = $1',
      [taskId]
    )
    expect(rows).toEqual([{ category_id: id }])
    expect(transactions).toEqual([statements])
  })

  it('does not lock another task as proof of category access', async () => {
    await write(2)
    expect(transactions.flat().join(' ')).not.toMatch(/for no key update/i)
  })

  it('rechecks access and retries the write after a deadlock', async () => {
    deadlocksLeft = 1
    await write(2)
    expect(transactions).toEqual([statements, statements])
    const { rows } = await db.query(
      'select category_id from tasks where id = $1',
      [taskId]
    )
    expect(rows).toEqual([{ category_id: 2 }])
  })

  it('stops after three deadlocks', async () => {
    deadlocksLeft = 4
    await expect(write(2)).rejects.toMatchObject({ code: '40P01' })
    expect(transactions).toHaveLength(3)
  })
})

it('keeps Inbox available without a category row', async () => {
  await expect(create(-1)).resolves.toMatchObject({ category_id: -1 })
  await expect(create()).resolves.toMatchObject({ category_id: -1 })
  await move(1)
  await expect(move(-1)).resolves.toEqual({ success: true, category_id: -1 })
})

it('still allows ordinary edits without a move', async () => {
  await updateTask({ id: 2, completed: true, text: "Alice's $1" }, auth, req)
  const { rows } = await db.query(
    'select completed, text, category_id from tasks where id = 2'
  )
  expect(rows).toEqual([
    { completed: true, text: "Alice's $1", category_id: 2 },
  ])
})

it("does not allow moving someone else's task into an owned category", async () => {
  await expect(
    updateTask({ id: 3, category_id: 1 }, auth, req)
  ).rejects.toMatchObject({
    code: 404,
  })
})

it.each([3, 99])(
  'returns 404 before checking a private category for task %i',
  async (id) => {
    await expect(
      updateTask({ id, category_id: 3 }, auth, req)
    ).rejects.toMatchObject({
      code: 404,
    })
    expect(transactions).toEqual([[taskLock]])
  }
)

it('rejects an id-only update before building an empty set clause', async () => {
  await expect(updateTask({ id: 1 }, auth, req)).rejects.toMatchObject({
    code: 400,
  })
})

const fileForBob = async () => {
  const result = await createTask(
    { text: 'for Bob', priority: 0, assignee_id: bob.uid },
    auth,
    req
  )
  const { id } = 'result' in result ? result.result : result
  await updateTask({ id, category_id: 3 }, bob, req)
  return id
}

it("lets Alice take back a task without gaining access to Bob's private category", async () => {
  const id = await fileForBob()
  await expect(
    updateTask({ id, assignee_id: auth.uid, category_id: 3 }, auth, req)
  ).rejects.toMatchObject({ code: 403 })

  await expect(
    updateTask({ id, assignee_id: auth.uid }, auth, req)
  ).resolves.toEqual({ success: true, category_id: -1 })
  expect(transactions[3]).toEqual([
    taskLock,
    categoryCheck,
    expect.stringContaining('update tasks'),
  ])
  const { rows } = await db.query(
    'select assignee_id, category_id from tasks where id = $1',
    [id]
  )
  expect(rows).toEqual([{ assignee_id: auth.uid, category_id: -1 }])
  await expect(categories()).resolves.toMatchObject({
    categories: [{ name: 'Own' }, { name: 'Shared' }],
  })
})

it("keeps Bob's category when Bob assigns his task to Alice", async () => {
  await expect(
    updateTask({ id: 3, assignee_id: auth.uid }, bob, req)
  ).resolves.toEqual({ success: true, category_id: 3 })
  const { rows } = await db.query(
    'select assignee_id, category_id from tasks where id = 3'
  )
  expect(rows).toEqual([{ assignee_id: auth.uid, category_id: 3 }])
  expect(transactions).toEqual([
    [taskLock, categoryCheck, expect.stringContaining('update tasks')],
  ])
})

it('leaves the category alone when the assignee is unchanged', async () => {
  const id = await fileForBob()
  await updateTask({ id, assignee_id: bob.uid, text: 'edited' }, auth, req)
  const { rows } = await db.query(
    'select text, category_id from tasks where id = $1',
    [id]
  )
  expect(rows).toEqual([{ text: 'edited', category_id: 3 }])
  expect(transactions[2]).toEqual([
    taskLock,
    expect.stringContaining('update tasks'),
  ])
})

it.each([
  [2, 3],
  [3, 2],
])(
  'after moving the last assignment from %i to %i, the reverse move is denied',
  async (from, to) => {
    // Alice now has just task 2 in category 2 and task 3 in category 3.
    await updateTask({ id: 3, assignee_id: auth.uid }, bob, req)
    await updateTask({ id: from, category_id: to }, auth, req)
    await expect(
      updateTask({ id: to, category_id: from }, auth, req)
    ).rejects.toMatchObject({ code: 403 })
  }
)
