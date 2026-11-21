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
// PostgreSQL. get-best-comments cannot (it calls out to a model), so the last
// test only checks its two queries still carry the condition.
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual('shared/supabase/init')
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})
jest.mock('shared/utils', () => ({
  getContractFromSlugSupabase: jest.fn(),
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))

import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { getComments } from 'api/get-comments'
import { getmaxminprofit2025 } from 'api/get-max-min-profit-2025'
import { getUserLimitOrdersWithContracts } from 'api/get-user-limit-orders-with-contracts'
import { getWatchedMarkets } from 'api/get-watched-markets'
import { ENV_CONFIG } from 'common/envs/constants'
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
  setHeader: jest.Mock
}
const callAs = <T extends (...args: never[]) => unknown>(
  uid: string | undefined
): Called<T> => {
  const setHeader = jest.fn()
  return {
    auth: (uid ? { uid } : undefined) as Parameters<T>[1],
    req: { res: { setHeader } } as unknown as Parameters<T>[2],
    setHeader,
  }
}
const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id).sort()

const watched = async (
  uid: string | undefined,
  props: { term?: string; limit?: number; offset?: number } = {}
) => {
  const { auth, req, setHeader } = callAs<typeof getWatchedMarkets>(uid)
  const result = (await getWatchedMarkets(
    { userId: OWNER, limit: 100, offset: 0, ...props },
    auth,
    req
  )) as { contracts: { id: string }[]; totalCount: number }
  return { ...result, ids: idsOf(result.contracts), setHeader }
}

const orders = async (uid: string | undefined) => {
  const { auth, req, setHeader } =
    callAs<typeof getUserLimitOrdersWithContracts>(uid)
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
    setHeader,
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
      token text, resolution_time timestamptz, data jsonb not null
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

beforeEach(() => {
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(getContractFromSlugSupabase).mockResolvedValue(undefined)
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

  it('never lets a signed-in answer be stored by a shared cache', async () => {
    for (const uid of [OWNER, STRANGER, ADMIN])
      expect((await watched(uid)).setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, no-store'
      )
    expect((await watched(undefined)).setHeader).not.toHaveBeenCalled()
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

  it('never lets a signed-in answer be stored by a shared cache', async () => {
    expect((await orders(OWNER)).setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store'
    )
    expect((await orders(undefined)).setHeader).not.toHaveBeenCalled()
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
  it('both queries keep to public markets', () => {
    const text = readFileSync(
      resolve(__dirname, '../../api/src/get-best-comments.ts'),
      'utf8'
    )
    expect(text.split(`and c.visibility = 'public'`).length - 1).toBe(2)
  })
})
