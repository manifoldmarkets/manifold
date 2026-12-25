// Three endpoints given an empty list or a topic that doesn't exist, against
// real SQL. Each used to answer with a server error.
const mockDb: { pg?: unknown } = {}
jest.mock('firebase-admin', () => ({
  auth: () => ({ verifyIdToken: async () => ({ user_id: 'ann' }) }),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => mockDb.pg,
}))
jest.mock('shared/utils', () => ({ LOCAL_ONLY: false, log: jest.fn() }))
jest.mock('shared/supabase/users', () => ({ updatePrivateUser: jest.fn() }))

import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import type { Request, Response } from 'express'
import { blockGroup } from 'api/block-group'
import { getSeenMarketIds } from 'api/get-seen-market-ids'
import { getuserisgroupmember } from 'api/get-user-is-group-member'
import type { AuthedUser } from 'api/helpers/endpoint'
import { updatePrivateUser } from 'shared/supabase/users'

const { as } = pgPromise()
const db = new PGlite()
const ann = { uid: 'ann' } as AuthedUser

const rows = async (sql: string, values: unknown) =>
  (await db.query<{ id: string }>(as.format(sql, values))).rows

beforeAll(async () => {
  await db.exec(`
    create function millis_to_ts(millis bigint) returns timestamptz
      language sql as 'select to_timestamp(millis / 1000.0)';
    create table user_contract_views (
      user_id text, contract_id text, last_page_view_ts timestamptz,
      last_promoted_view_ts timestamptz, last_card_view_ts timestamptz
    );
    insert into user_contract_views values
      ('ann', 'seen', now(), null, null), ('bob', 'unseen', now(), null, null);
    create table groups (id text, slug text);
    insert into groups values ('g1', 'joined'), ('g2', 'not-joined');
    create table group_members (group_id text, member_id text)`)
  mockDb.pg = {
    one: async (sql: string, values: unknown) => {
      const found = await rows(sql, values)
      if (found.length !== 1) throw new Error('No data returned')
      return found[0]
    },
    oneOrNone: async (sql: string, values: unknown) =>
      (await rows(sql, values))[0] ?? null,
    none: rows,
    map: async (
      sql: string,
      values: unknown,
      pick: (row: unknown) => unknown
    ) => (await rows(sql, values)).map(pick),
  }
}, 30_000)
beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec(`
    delete from group_members;
    insert into group_members values ('g1', 'ann'), ('g1', 'bob')`)
})
afterAll(() => db.close())

describe('get-seen-market-ids', () => {
  const seen = (contractIds: string[], types?: 'page'[]) =>
    getSeenMarketIds({ contractIds, types, since: 0 }, ann, {} as Request)

  it('answers with nothing when asked about no markets or no views', async () => {
    expect(await seen([])).toEqual([])
    expect(await seen(['seen'], [])).toEqual([])
  })

  it('still finds the markets this user has seen', async () => {
    expect(await seen(['seen', 'unseen'])).toEqual(['seen'])
    expect(await seen(['seen', 'unseen'], ['page'])).toEqual(['seen'])
  })
})

describe('group/:slug/block', () => {
  const members = async () =>
    (await db.query('select * from group_members order by member_id')).rows

  it('answers 404 for an unknown topic and changes nothing', async () => {
    await expect(
      blockGroup({ slug: 'no-such-topic' }, ann, {} as Request)
    ).rejects.toMatchObject({ code: 404, message: 'Group not found' })
    expect(updatePrivateUser).not.toHaveBeenCalled()
    expect(await members()).toHaveLength(2)
  })

  it('still leaves the topic and blocks it', async () => {
    await blockGroup({ slug: 'joined' }, ann, {} as Request)
    expect(await members()).toEqual([{ group_id: 'g1', member_id: 'bob' }])
    expect(updatePrivateUser).toHaveBeenCalledTimes(1)
  })
})

describe('getuserisgroupmember', () => {
  it.each([
    ['no-such-topic', false],
    ['not-joined', false],
    ['joined', true],
  ])('answers for the topic %s: %s', async (groupSlug, isGroupMember) => {
    const req = { body: { groupSlug }, get: () => 'Bearer session' }
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()
    await getuserisgroupmember(
      req as unknown as Request,
      res as unknown as Response,
      next
    )
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ isGroupMember })
  })
})
