// An unlisted market is reachable by its link and should never turn up in a
// list. Search, the market list, bets by user, the feeds and topic pages
// already keep to that. Four reads that take a user id did not: that user's
// watchlist, their open limit orders, their comments (asked for by user
// alone) and their best and worst market of 2025 all returned unlisted
// markets to anyone who asked.
//
// Now those answer with public markets only, except that the watchlist and
// the orders still show everything to the user they belong to and to admins.
//
// The real handlers run here with their own SQL against an in-memory
// PostgreSQL. Best comments uses a mock ranker.
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual('shared/supabase/init')
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('shared/helpers/openai-utils', () => ({}))
jest.mock('shared/helpers/prompt-ai', () => ({
  aiModels: { haiku: 'test' },
  promptAI: jest.fn(),
}))
jest.mock('shared/topic-interests', () => ({
  userIdsToAverageTopicConversionScores: { stranger: { topic: 1 } },
}))
jest.mock('shared/websockets/helpers', () => ({}))
jest.mock('shared/resolve-market-helpers', () => ({}))
jest.mock('shared/supabase/users', () => ({ updateUser: jest.fn() }))
jest.mock('shared/utils', () => ({
  contractColumnsToSelect: 'data',
  getUser: (id: string) => ({ id, createdTime: 0 }),
  revalidateContractStaticProps: jest.fn(),
  getContractFromSlugSupabase: jest.fn(),
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))

import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { getBestComments } from 'api/get-best-comments'
import { getComments } from 'api/get-comments'
import { getmaxminprofit2025 } from 'api/get-max-min-profit-2025'
import { getUserLimitOrdersWithContracts } from 'api/get-user-limit-orders-with-contracts'
import { getWatchedMarkets } from 'api/get-watched-markets'
import { superBanUser } from 'api/super-ban-user'
import { API, APIResponse } from 'common/api/schema'
import { ENV_CONFIG } from 'common/envs/constants'
import { promptAI } from 'shared/helpers/prompt-ai'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { getContractFromSlugSupabase } from 'shared/utils'

jest.setTimeout(30_000)

const ADMIN = ENV_CONFIG.adminIds[0]
const OWNER = 'owner'
const STRANGER = 'stranger'
const PUBLIC = 'public-market'
const UNLISTED = 'unlisted-market'
const SECRET_QUESTION = 'Will the surprise party stay secret?'

let db: PGlite

type AnyRow = Record<string, unknown>
const query = async (sql: string, params?: unknown) =>
  (await db.query<AnyRow>(pgp.as.format(sql, params))).rows

// pg-promise formats the placeholders as it would in production; PGlite
// executes the result.
const client = {
  multi: async (sql: string, params: unknown) =>
    (await db.exec(pgp.as.format(sql, params))).map((result) => result.rows),
  none: query,
  result: jest.fn(async (sql: string, params: unknown) => ({
    rowCount: (await db.query(pgp.as.format(sql, params))).affectedRows,
  })),
  map: async <T>(sql: string, params: unknown, fn: (row: AnyRow) => T) =>
    (await query(sql, params)).map(fn),
  one: async (sql: string, params?: unknown) => {
    const rows = await query(sql, params)
    if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`)
    return rows[0]
  },
  manyOrNone: (sql: string, params?: unknown) => query(sql, params),
}

type Called<T extends (...args: never[]) => unknown> = {
  auth: Parameters<T>[1]
  req: Parameters<T>[2]
}
// Signed in on the website unless `kind` says the call came with an API key.
const callAs = <T extends (...args: never[]) => unknown>(
  uid: string | undefined,
  kind: 'jwt' | 'key' = 'jwt'
): Called<T> => {
  const creds = kind === 'jwt' ? { kind, data: {} } : { kind, data: 'key' }
  return {
    auth: (uid ? { uid, creds } : undefined) as Parameters<T>[1],
    req: {} as Parameters<T>[2],
  }
}
const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id).sort()

const watched = async (
  uid: string | undefined,
  props: { term?: string; limit?: number; offset?: number } = {},
  kind: 'jwt' | 'key' = 'jwt'
) => {
  const { auth, req } = callAs<typeof getWatchedMarkets>(uid, kind)
  const result = (await getWatchedMarkets(
    { userId: OWNER, limit: 100, offset: 0, ...props },
    auth,
    req
  )) as { contracts: { id: string }[]; totalCount: number }
  return { ...result, ids: idsOf(result.contracts) }
}

const orders = async (uid: string | undefined, kind: 'jwt' | 'key' = 'jwt') => {
  const { auth, req } = callAs<typeof getUserLimitOrdersWithContracts>(
    uid,
    kind
  )
  const result = (await getUserLimitOrdersWithContracts(
    {
      userId: OWNER,
      count: 100,
      includeExpired: false,
      includeCancelled: false,
      includeFilled: false,
    },
    auth,
    req
  )) as { bets: { contractId: string }[]; contracts: { id: string }[] }
  return {
    contractIds: idsOf(result.contracts),
    betContractIds: result.bets.map((b) => b.contractId).sort(),
    json: JSON.stringify(result),
  }
}

const comments = async (
  uid: string | undefined,
  props: { userId?: string; contractId?: string; contractSlug?: string }
) => {
  const { auth, req } = callAs<typeof getComments>(uid)
  const result = (await getComments(
    { limit: 1000, page: 0, ...props },
    auth,
    req
  )) as { id: string; contractId: string }[]
  return { ids: idsOf(result), json: JSON.stringify(result) }
}

const bestAndWorst = async (uid: string | undefined) => {
  const { auth, req } = callAs<typeof getmaxminprofit2025>(uid)
  const result = (await getmaxminprofit2025({ userId: OWNER }, auth, req)) as {
    profit: number
    data: { id: string }
  }[]
  return {
    contractIds: result.map((r) => r.data.id),
    json: JSON.stringify(result),
  }
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contracts (
      id text primary key, slug text, question text, visibility text,
      token text, resolution_time timestamptz, close_time timestamptz,
      creator_id text, data jsonb not null
    );
    create table answers (contract_id text);
    create table group_contracts (contract_id text, group_id text);
    create table user_comment_view_events (comment_id text, user_id text);
    create table old_posts (id text, creator_id text);
    create table old_post_comments (user_id text);
    create table user_notifications (user_id text, data jsonb);
    create table user_bans (
      user_id text, ban_type text, reason text, created_by text,
      end_time timestamptz, ended_by text, ended_at timestamptz
    );
    create table contract_follows (
      contract_id text, follow_id text, created_time timestamptz default now()
    );
    create table contract_bets (
      bet_id text primary key, contract_id text, user_id text, data jsonb,
      created_time timestamptz default now(),
      updated_time timestamptz default now(), expires_at timestamptz,
      is_filled boolean, is_cancelled boolean, is_redemption boolean
    );
    create table contract_comments (
      comment_id text primary key, contract_id text, user_id text,
      created_time timestamptz default now(), likes int default 0, data jsonb
    );
    create table user_contract_metrics (
      contract_id text, user_id text, answer_id text, profit numeric,
      has_yes_shares boolean, has_no_shares boolean
    );

    insert into contracts
      (id, slug, question, visibility, token, resolution_time, data)
    values
      ('${PUBLIC}', 'public-market', 'Will it rain?', 'public', 'MANA',
       '2025-06-01', '{"id":"${PUBLIC}","question":"Will it rain?"}'),
      ('${UNLISTED}', 'unlisted-market', '${SECRET_QUESTION}', 'unlisted',
       'MANA', '2025-06-01',
       '{"id":"${UNLISTED}","question":"${SECRET_QUESTION}"}');

    insert into contract_follows (contract_id, follow_id) values
      ('${PUBLIC}', '${OWNER}'), ('${UNLISTED}', '${OWNER}');

    insert into contract_bets
      (bet_id, contract_id, user_id, is_filled, is_cancelled, is_redemption,
       data)
    values
      ('b1', '${PUBLIC}', '${OWNER}', false, false, false,
       '{"id":"b1","contractId":"${PUBLIC}","limitProb":0.4}'),
      ('b2', '${UNLISTED}', '${OWNER}', false, false, false,
       '{"id":"b2","contractId":"${UNLISTED}","limitProb":0.6}');

    insert into contract_comments (comment_id, contract_id, user_id, data)
    values
      ('c1', '${PUBLIC}', '${OWNER}',
       '{"id":"c1","contractId":"${PUBLIC}","contractQuestion":"Will it rain?"}'),
      ('c2', '${UNLISTED}', '${OWNER}',
       '{"id":"c2","contractId":"${UNLISTED}","contractSlug":"unlisted-market","contractQuestion":"${SECRET_QUESTION}"}');

    -- The unlisted market holds both the best and the worst result.
    insert into user_contract_metrics
      (contract_id, user_id, profit, has_yes_shares, has_no_shares)
    values
      ('${PUBLIC}', '${OWNER}', 10, true, false),
      ('${UNLISTED}', '${OWNER}', 500, true, false),
      ('${UNLISTED}', '${OWNER}', -500, false, true);
  `)
})

beforeEach(async () => {
  await db.exec('begin')
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(getContractFromSlugSupabase).mockResolvedValue(undefined)
})

afterEach(async () => {
  await db.exec('rollback')
})

afterAll(async () => {
  await db.close()
})

const OTHERS: [string, string | undefined][] = [
  ['a signed-out caller', undefined],
  ['another signed-in user', STRANGER],
]

describe("a user's watchlist", () => {
  it.each(OTHERS)('shows %s the public markets only', async (_who, uid) => {
    const { ids, totalCount, contracts } = await watched(uid)
    expect(ids).toEqual([PUBLIC])
    expect(totalCount).toBe(1)
    expect(JSON.stringify(contracts)).not.toContain(SECRET_QUESTION)
  })

  it.each(OTHERS)(
    'does not let %s find an unlisted market by searching',
    async (_who, uid) => {
      const { ids, totalCount } = await watched(uid, { term: 'surprise' })
      expect(ids).toEqual([])
      expect(totalCount).toBe(0)
    }
  )

  it('shows the user and admins everything on it', async () => {
    for (const uid of [OWNER, ADMIN]) {
      const { ids, totalCount } = await watched(uid)
      expect(ids).toEqual([PUBLIC, UNLISTED])
      expect(totalCount).toBe(2)
      expect((await watched(uid, { term: 'surprise' })).ids).toEqual([UNLISTED])
    }
  })

  it("shows the user's own key everything, an admin's key the public ones", async () => {
    expect((await watched(OWNER, {}, 'key')).ids).toEqual([PUBLIC, UNLISTED])
    const { ids, totalCount } = await watched(ADMIN, {}, 'key')
    expect(ids).toEqual([PUBLIC])
    expect(totalCount).toBe(1)
  })

  it('declares every response private and uncacheable', () => {
    expect(API['get-watched-markets'].cache).toBe('private, no-store')
  })
})

describe("a user's open limit orders", () => {
  it.each(OTHERS)(
    'shows %s the orders on public markets only',
    async (_who, uid) => {
      const { contractIds, betContractIds, json } = await orders(uid)
      expect(contractIds).toEqual([PUBLIC])
      expect(betContractIds).toEqual([PUBLIC])
      expect(json).not.toContain(SECRET_QUESTION)
      expect(json).not.toContain(UNLISTED)
    }
  )

  it('shows the user and admins every order', async () => {
    for (const uid of [OWNER, ADMIN]) {
      const { contractIds, betContractIds } = await orders(uid)
      expect(contractIds).toEqual([PUBLIC, UNLISTED])
      expect(betContractIds).toEqual([PUBLIC, UNLISTED])
    }
  })

  it("shows the user's own key every order, an admin's key the public ones", async () => {
    expect((await orders(OWNER, 'key')).contractIds).toEqual([PUBLIC, UNLISTED])
    const { contractIds, betContractIds } = await orders(ADMIN, 'key')
    expect(contractIds).toEqual([PUBLIC])
    expect(betContractIds).toEqual([PUBLIC])
  })

  it('declares every response private and uncacheable', () => {
    expect(API['get-user-limit-orders-with-contracts'].cache).toBe(
      'private, no-store'
    )
  })
})

describe('comments', () => {
  it('asked for by user leave out comments on unlisted markets, for everyone', async () => {
    for (const uid of [undefined, STRANGER, OWNER, ADMIN]) {
      const { ids, json } = await comments(uid, { userId: OWNER })
      expect(ids).toEqual(['c1'])
      expect(json).not.toContain(SECRET_QUESTION)
    }
  })

  it('asked for by a slug that matches no market do not fall back to every comment', async () => {
    // The slug resolves to nothing, which left the query with no market at all.
    const { ids } = await comments(undefined, {
      contractSlug: 'no-such-market',
      userId: OWNER,
    })
    expect(ids).toEqual(['c1'])
  })

  it('asked for by market still come back for an unlisted market', async () => {
    // Whoever has the link has the market id.
    for (const uid of [undefined, STRANGER]) {
      expect((await comments(uid, { contractId: UNLISTED })).ids).toEqual([
        'c2',
      ])
      expect(
        (await comments(uid, { contractId: UNLISTED, userId: OWNER })).ids
      ).toEqual(['c2'])
    }
    jest
      .mocked(getContractFromSlugSupabase)
      .mockResolvedValue({ id: UNLISTED } as Awaited<
        ReturnType<typeof getContractFromSlugSupabase>
      >)
    expect(
      (await comments(undefined, { contractSlug: 'unlisted-market' })).ids
    ).toEqual(['c2'])
  })
})

describe("a user's best and worst market of 2025", () => {
  it('never names an unlisted market, whoever asks', async () => {
    for (const uid of [undefined, STRANGER, OWNER, ADMIN]) {
      const { contractIds, json } = await bestAndWorst(uid)
      // Both rows fall back to the best public result.
      expect(contractIds).toEqual([PUBLIC, PUBLIC])
      expect(json).not.toContain(SECRET_QUESTION)
    }
  })
})

describe('best comments', () => {
  it('drops a selected comment and its market if it becomes unlisted during ranking', async () => {
    await db.exec(`
      update contracts set resolution_time = null, visibility = 'public',
        data = data || '{"visibility":"public"}';
      insert into group_contracts select id, 'topic' from contracts;
      update contract_comments set likes = 1, data = data || '{"content":"A forecast"}';
      -- The candidate query takes one comment per timestamp.
      update contract_comments set created_time = now() - interval '1 minute' where comment_id = 'c1';
    `)
    jest
      .mocked(promptAI)
      .mockResolvedValueOnce('c1,c2')
      .mockImplementationOnce(async (prompt) => {
        expect(prompt).toContain('Comment ID: c1')
        expect(prompt).toContain('Comment ID: c2')
        await db.query(
          `update contracts set visibility = 'unlisted', data = data || '{"visibility":"unlisted"}'
           where id = $1`,
          [UNLISTED]
        )
        return 'c1,c2'
      })

    const { auth, req } = callAs<typeof getBestComments>(STRANGER)
    const result = (await getBestComments(
      { limit: 2, offset: 0 },
      auth,
      req
    )) as APIResponse<'get-best-comments'>
    expect(idsOf(result.comments)).toEqual(['c1'])
    expect(idsOf(result.contracts)).toEqual([PUBLIC])
  })

  it('both queries keep to public markets', () => {
    const text = readFileSync(
      resolve(__dirname, '../../api/src/get-best-comments.ts'),
      'utf8'
    )
    expect(text.split(`and c.visibility = 'public'`).length - 1).toBe(2)
  })
})

describe('super-ban comment cleanup', () => {
  const ban = (userId: string) => {
    const { auth, req } = callAs<typeof superBanUser>(ADMIN)
    return superBanUser({ userId }, auth, req)
  }

  it('leaves all comments in place when an unlisted market puts the user over the limit', async () => {
    // The owner already has one public comment and one unlisted comment.
    await db.query(
      `insert into contract_comments (comment_id, contract_id, user_id, data)
       select 'extra-' || n, $1, $2, jsonb_build_object('id', 'extra-' || n, 'contractId', $1::text)
       from generate_series(1, 29) as n`,
      [PUBLIC, OWNER]
    )
    expect((await comments(ADMIN, { userId: OWNER })).ids).toHaveLength(30)
    await expect(ban(OWNER)).resolves.toMatchObject({
      success: true,
      skippedMarketCleanup: false,
      deletedCommentCount: null,
      commentCleanupFailed: false,
    })
    expect(
      await query(`select count(*)::int as remaining from contract_comments
      where data->>'deleted' is distinct from 'true'`)
    ).toEqual([{ remaining: 31 }])
  })

  it('returns the number of comments deleted, including unlisted market comments', async () => {
    await expect(ban(OWNER)).resolves.toMatchObject({
      deletedCommentCount: 2,
      commentCleanupFailed: false,
    })
    expect(
      await query(`select count(*)::int as deleted from contract_comments
      where data->>'deleted' = 'true'`)
    ).toEqual([{ deleted: 2 }])
  })

  it('applies the bans when the comment update response is lost', async () => {
    client.result.mockImplementationOnce(async (sql, params) => {
      await query(sql, params)
      throw new Error('Connection lost')
    })

    await expect(ban(OWNER)).resolves.toMatchObject({
      success: true,
      deletedCommentCount: null,
      commentCleanupFailed: true,
    })
    expect(
      await query(`select count(*)::int as deleted from contract_comments
        where data->>'deleted' = 'true'`)
    ).toEqual([{ deleted: 2 }])
    expect(
      await query(
        `select count(distinct ban_type)::int as bans from user_bans
         where user_id = $1 and end_time is null and ended_at is null`,
        [OWNER]
      )
    ).toEqual([{ bans: 4 }])
  })

  it('reports zero when the user had no comments', async () => {
    await expect(ban(STRANGER)).resolves.toMatchObject({
      deletedCommentCount: 0,
      commentCleanupFailed: false,
    })
  })
})
