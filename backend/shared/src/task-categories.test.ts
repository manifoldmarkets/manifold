import { PGlite, type Transaction } from '@electric-sql/pglite'
import type { Request } from 'express'

import { createTask } from 'api/create-task'
import { getCategories } from 'api/get-categories'
import { updateTask } from 'api/update-task'
import { createSupabaseDirectClient, pgp } from './supabase/init'

jest.mock('./utils', () => ({ log: jest.fn() }))
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.setTimeout(30_000)

let db: PGlite
const transactions: string[][] = []
const auth = { uid: 'alice', creds: { kind: 'key', data: 'test' } } as const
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

beforeAll(async () => {
  db = new PGlite({ parsers: { 20: Number } })
  const pg = {
    ...client(db),
    tx: <T>(run: (tx: ReturnType<typeof client>) => Promise<T>) =>
      db.transaction((tx) => {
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
])('$action a task', ({ write, taskId, sql }) => {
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
    expect(transactions).toEqual([
      [
        expect.stringContaining('from categories'),
        expect.stringContaining(sql),
      ],
    ])
  })
})

it('keeps Inbox available without a category row', async () => {
  await expect(create(-1)).resolves.toMatchObject({ category_id: -1 })
  await expect(create()).resolves.toMatchObject({ category_id: -1 })
  await move(1)
  await expect(move(-1)).resolves.toEqual({ success: true })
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
