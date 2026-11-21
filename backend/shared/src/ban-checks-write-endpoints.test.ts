// Endpoints that must turn a banned user away before they do anything else.

jest.mock('shared/supabase/init', () => ({
  ...jest.requireActual('shared/supabase/init'),
  createSupabaseDirectClient: jest.fn(),
}))
// Only imported for revalidatePost, and loading it needs a Firebase app.
jest.mock('api/create-post-comment', () => ({ revalidatePost: jest.fn() }))
// With the token check taken off, an authEndpoint handler is (req, auth).
jest.mock('api/helpers/endpoint', () => ({
  ...jest.requireActual('api/helpers/endpoint'),
  authEndpoint: (handler: unknown) => handler,
}))

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { closeMarket } from 'api/close-market'
import { editPostComment } from 'api/edit-post-comment'
import { manachantweet } from 'api/manachan-tweet'
import { applyPendingClarification } from 'api/pending-clarifications'
import { requestLoan } from 'api/request-loan'
import { APIError } from 'common/api/utils'
import { getBanTypesForAction } from 'common/ban-utils'
import { BanType } from 'common/user'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const USER_ID = 'user-1'
const auth = { uid: USER_ID, creds: { kind: 'jwt', data: {} } }
const REACHED_HANDLER = 'reached the handler'

const userRow = (data: Record<string, unknown> = {}) => ({
  id: USER_ID,
  name: 'User',
  username: 'user',
  balance: 1000,
  data,
})
const ban = (ban_type: BanType, fields: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: USER_ID,
  ban_type,
  reason: null,
  created_at: new Date().toISOString(),
  created_by: 'mod',
  end_time: null,
  ended_by: null,
  ended_at: null,
  ...fields,
})

// A database that answers the ban check's one query, which comes first, and
// fails loudly on anything after it. So a handler that gets past the check
// says so.
const queries: string[] = []
const useDatabase = (user: object | undefined, bans: object[]) => {
  queries.length = 0
  const pg = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (method === 'then') return undefined
        return async () => {
          queries.push(String(method))
          if (method === 'multi' && queries.length === 1)
            return [user ? [user] : [], bans]
          throw new Error(REACHED_HANDLER)
        }
      },
    }
  )
  jest.mocked(createSupabaseDirectClient).mockReturnValue(pg as never)
}

type Call = () => Promise<unknown>
const call = (handler: unknown, props: object): Call => {
  const run = handler as (props: object, auth: object, req: object) => unknown
  return async () => run(props, auth, {})
}

const ENDPOINTS: [name: string, banType: BanType, call: Call][] = [
  ['request-loan', 'trading', call(requestLoan, { amount: 10 })],
  [
    'market/:contractId/close',
    'marketControl',
    call(closeMarket, { contractId: 'c1' }),
  ],
  [
    'apply-pending-clarification',
    'marketControl',
    call(applyPendingClarification, { clarificationId: 1 }),
  ],
  [
    'edit-post-comment',
    'posting',
    call(editPostComment, {
      commentId: 'comment-1',
      postId: 'post-1',
      content: { type: 'doc', content: [] },
    }),
  ],
  [
    // authEndpoint handlers take (req, auth).
    'manachantweet',
    'posting',
    async () =>
      (manachantweet as unknown as (req: object, auth: object) => unknown)(
        { body: { tweet: 'hello' } },
        auth
      ),
  ],
]

describe.each(ENDPOINTS)('%s', (_name, banType, run) => {
  it(`refuses a user with a ${banType} ban, before doing anything`, async () => {
    useDatabase(userRow(), [ban(banType, { reason: 'spam' })])
    const error = await run().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(APIError)
    expect(error).toMatchObject({ code: 403 })
    expect((error as APIError).message).toMatch(/^You are banned from /)
    expect((error as APIError).message).toContain('Reason: spam')
    expect(queries).toEqual(['multi'])
  })

  it('refuses a temporary ban that has not run out', async () => {
    const end_time = new Date(Date.now() + 60_000).toISOString()
    useDatabase(userRow(), [ban(banType, { end_time })])
    await expect(run()).rejects.toMatchObject({ code: 403 })
  })

  it('lets a user with no bans through', async () => {
    useDatabase(userRow(), [])
    await expect(run()).rejects.toThrow(REACHED_HANDLER)
  })

  it('lets through bans of other kinds, and bans that are over', async () => {
    const others = (
      ['posting', 'marketControl', 'trading', 'purchase', 'modAlert'] as const
    ).filter((type) => type !== banType)
    useDatabase(userRow(), [
      ...others.map((type) => ban(type)),
      ban(banType, { ended_at: new Date().toISOString(), ended_by: 'mod' }),
      ban(banType, { end_time: new Date(Date.now() - 60_000).toISOString() }),
    ])
    await expect(run()).rejects.toThrow(REACHED_HANDLER)
  })

  it('refuses a deleted account and an account that does not exist', async () => {
    useDatabase(userRow({ userDeleted: true }), [])
    await expect(run()).rejects.toMatchObject({ code: 403 })
    expect(queries).toEqual(['multi'])
    useDatabase(undefined, [])
    await expect(run()).rejects.toMatchObject({ code: 404 })
  })
})

// A name that isn't in getBanTypesForAction checks nothing, and still compiles.
describe('ban action names used by the API', () => {
  const apiSrc = join(__dirname, '../../api/src')
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return sourceFiles(path)
      return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : []
    })
  const used = new Map<string, string>()
  for (const file of sourceFiles(apiSrc)) {
    const source = readFileSync(file, 'utf8')
    const calls = [
      ...source.matchAll(/onlyUsersWhoCanPerformAction\(\s*'([^']+)'/g),
      ...source.matchAll(/throwIfBannedFromAction\([^,()]+,\s*'([^']+)'/g),
    ]
    for (const match of calls) used.set(match[1], file)
  }

  it('finds the checks', () => {
    expect(used.size).toBeGreaterThan(10)
    for (const action of ['trade', 'updateMarket', 'comment', 'post'])
      expect([...used.keys()]).toContain(action)
  })

  it.each([...used.keys()])('%s blocks at least one ban type', (action) => {
    expect(getBanTypesForAction(action).length).toBeGreaterThan(0)
  })
})
