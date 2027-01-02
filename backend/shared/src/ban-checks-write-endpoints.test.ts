// Endpoints that must turn a banned user away before they do anything else.

jest.mock('shared/supabase/init', () => {
  // The real module and shared/utils import each other, so this factory can
  // run twice while they load. Both runs have to hand out the same function,
  // or shared/utils ends up with one the tests never set up.
  const shared = globalThis as { mockDirectClient?: jest.Mock }
  shared.mockDirectClient = shared.mockDirectClient ?? jest.fn()
  return {
    ...jest.requireActual('shared/supabase/init'),
    createSupabaseDirectClient: shared.mockDirectClient,
  }
})
// Only imported for revalidatePost, and loading it needs a Firebase app.
jest.mock('api/create-post-comment', () => ({ revalidatePost: jest.fn() }))
// With the token check taken off, an authEndpoint handler is (req, auth).
jest.mock('api/helpers/endpoint', () => ({
  ...jest.requireActual('api/helpers/endpoint'),
  authEndpoint: (handler: unknown) => handler,
}))

import { addOrRemoveTopicFromTopic } from 'api/add-topic-to-topic'
import { closeMarket } from 'api/close-market'
import { createdashboard } from 'api/create-dashboard'
import { createTask } from 'api/create-task'
import { deleteSpamComments } from 'api/delete-spam-comments'
import { editPostComment, updatePostComment } from 'api/edit-post-comment'
import { manachantweet } from 'api/manachan-tweet'
import { applyPendingClarification } from 'api/pending-clarifications'
import { pinComment } from 'api/pin-comment'
import { requestLoan } from 'api/request-loan'
import { updatedashboard } from 'api/update-dashboard'
import { updateTask } from 'api/update-task'
import { APIError } from 'common/api/utils'
import {
  BANNED_TRADING_USER_IDS,
  ENV_CONFIG,
  MOD_IDS,
} from 'common/envs/constants'
import { BanType } from 'common/user'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const USER = 'user-1'
const OTHER = 'user-2'
const MOD = MOD_IDS[0]
const ADMIN = ENV_CONFIG.adminIds[0]
const REACHED_HANDLER = 'reached the handler'

const userRow = (id: string, data: Record<string, unknown> = {}) => ({
  id,
  name: 'User',
  username: 'user',
  balance: 1000,
  data,
})
const ban = (ban_type: BanType, fields: Record<string, unknown> = {}) => ({
  id: 1,
  ban_type,
  reason: null,
  created_at: new Date().toISOString(),
  created_by: 'mod',
  end_time: null,
  ended_by: null,
  ended_at: null,
  ...fields,
})

// The database, as far as these handlers get into it. The ban check's query
// is answered for the user id it was bound to, from `accounts`. A test can
// answer more queries with `answer`. Anything else fails loudly, so a handler
// that gets past the check says so.
type Account = { data?: Record<string, unknown>; bans?: object[] } | 'missing'
let accounts: Record<string, Account> = {}
let answer: (method: string, query: string, params: unknown[]) => unknown
let queries: {
  client: object
  method: string
  query: string
  params: unknown[]
}[] = []
const NOT_ANSWERED = Symbol('not answered')

const isBanCheck = (method: string, query: string) =>
  method === 'multi' && query.includes('from user_bans')
const banChecks = () => queries.filter((q) => isBanCheck(q.method, q.query))

const dbMethods: ProxyHandler<object> = {
  get: (_target, method, client: object) => {
    if (method === 'then') return undefined
    if (method === 'tx')
      return (...args: unknown[]) => {
        const fn = args[args.length - 1] as (tx: object) => unknown
        return fn(new Proxy({}, dbMethods))
      }
    return async (
      query: unknown,
      params: unknown[] = [],
      convert?: (row: unknown) => unknown
    ) => {
      const text = String(query)
      queries.push({ client, method: String(method), query: text, params })
      if (isBanCheck(String(method), text)) {
        const uid = params[0] as string
        const account = accounts[uid] ?? {}
        if (account === 'missing') return [[], []]
        return [
          [userRow(uid, account.data)],
          (account.bans ?? []).map((b) => ({ ...b, user_id: uid })),
        ]
      }
      const value = answer(String(method), text, params)
      if (value === NOT_ANSWERED) throw new Error(REACHED_HANDLER)
      return convert ? convert(value) : value
    }
  },
}
const db = new Proxy({}, dbMethods)

beforeEach(() => {
  accounts = {}
  queries = []
  answer = () => NOT_ANSWERED
  jest.mocked(createSupabaseDirectClient).mockReturnValue(db as never)
})

type Run = (uid: string) => Promise<unknown>
const typed = (handler: unknown, props: object): Run => {
  const run = handler as (props: object, auth: object, req: object) => unknown
  return async (uid) =>
    run(props, { uid, creds: { kind: 'jwt', data: {} } }, {})
}
const legacy = (handler: unknown, body: object): Run => {
  const run = handler as (req: object, auth: object) => unknown
  return async (uid) => run({ body }, { uid, creds: { kind: 'jwt', data: {} } })
}
const dashboard = { title: 'Board', items: [], topics: [] }

// name, the kind of ban that covers it, who calls it, the call.
const ENDPOINTS: [string, BanType, string, Run][] = [
  ['request-loan', 'trading', USER, typed(requestLoan, { amount: 10 })],
  [
    'market/:contractId/close',
    'marketControl',
    USER,
    typed(closeMarket, { contractId: 'c1' }),
  ],
  [
    'apply-pending-clarification',
    'marketControl',
    USER,
    typed(applyPendingClarification, { clarificationId: 1 }),
  ],
  [
    'edit-post-comment',
    'posting',
    USER,
    typed(editPostComment, {
      commentId: 'comment-1',
      postId: 'post-1',
      content: { type: 'doc', content: [] },
    }),
  ],
  [
    'update-post-comment (hide)',
    'marketControl',
    MOD,
    typed(updatePostComment, {
      commentId: 'comment-1',
      postId: 'post-1',
      hidden: true,
    }),
  ],
  [
    'delete-spam-comments',
    'marketControl',
    MOD,
    typed(deleteSpamComments, { commentIds: ['comment-1'] }),
  ],
  [
    'pin-comment',
    'marketControl',
    USER,
    typed(pinComment, { commentPath: 'user/c1/comment/comment-1' }),
  ],
  [
    'group/by-id/:topId/group/:bottomId',
    'marketControl',
    ADMIN,
    typed(addOrRemoveTopicFromTopic, { topId: 'g1', bottomId: 'g2' }),
  ],
  [
    'create-task for someone else',
    'posting',
    USER,
    typed(createTask, { text: 'do this', priority: 0, assignee_id: OTHER }),
  ],
  ['createdashboard', 'posting', USER, legacy(createdashboard, dashboard)],
  [
    'updatedashboard',
    'posting',
    USER,
    legacy(updatedashboard, { ...dashboard, dashboardId: 'board-1' }),
  ],
  [
    // authEndpoint handlers take (req, auth).
    'manachantweet',
    'posting',
    USER,
    async (uid) =>
      (manachantweet as unknown as (req: object, auth: object) => unknown)(
        { body: { tweet: 'hello' } },
        { uid }
      ),
  ],
]
const POSTING = ENDPOINTS.filter(([, banType]) => banType === 'posting')
const NOT_POSTING = ENDPOINTS.filter(([, banType]) => banType !== 'posting')

describe.each(ENDPOINTS)('%s', (_name, banType, uid, run) => {
  it(`refuses a user with a ${banType} ban, before doing anything`, async () => {
    accounts = { [uid]: { bans: [ban(banType, { reason: 'spam' })] } }
    const error = await run(uid).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(APIError)
    expect(error).toMatchObject({ code: 403 })
    expect((error as APIError).message).toMatch(/^You are banned from /)
    expect((error as APIError).message).toContain('Reason: spam')
    // One query, and it asked about the caller.
    expect(queries).toHaveLength(1)
    expect(banChecks()).toEqual([expect.objectContaining({ params: [uid] })])
  })

  it('goes by the bans of whoever is calling, not those of someone else', async () => {
    const someoneElse = uid === OTHER ? USER : OTHER
    accounts = { [someoneElse]: { bans: [ban(banType)] } }
    await expect(run(uid)).rejects.toThrow(REACHED_HANDLER)
    expect(banChecks()[0].params).toEqual([uid])
  })

  it('refuses a temporary ban that has not run out', async () => {
    const end_time = new Date(Date.now() + 60_000).toISOString()
    accounts = { [uid]: { bans: [ban(banType, { end_time })] } }
    await expect(run(uid)).rejects.toMatchObject({ code: 403 })
  })

  it('lets a user with no bans through', async () => {
    await expect(run(uid)).rejects.toThrow(REACHED_HANDLER)
  })

  it('lets through bans of other kinds, and bans that are over', async () => {
    const others = (
      ['posting', 'marketControl', 'trading', 'purchase', 'modAlert'] as const
    ).filter((type) => type !== banType)
    accounts = {
      [uid]: {
        bans: [
          ...others.map((type) => ban(type)),
          ban(banType, { ended_at: new Date().toISOString(), ended_by: 'mod' }),
          ban(banType, {
            end_time: new Date(Date.now() - 60_000).toISOString(),
          }),
        ],
      },
    }
    await expect(run(uid)).rejects.toThrow(REACHED_HANDLER)
  })

  it('refuses a deleted account and an account that does not exist', async () => {
    accounts = { [uid]: { data: { userDeleted: true } } }
    await expect(run(uid)).rejects.toMatchObject({ code: 403 })
    expect(queries).toHaveLength(1)
    accounts = { [uid]: 'missing' }
    await expect(run(uid)).rejects.toMatchObject({ code: 404 })
  })
})

describe('the older isBannedFromPosting flag, with no ban on record', () => {
  it.each(POSTING)('%s is refused', async (_name, _type, uid, run) => {
    accounts = { [uid]: { data: { isBannedFromPosting: true } } }
    const error = await run(uid).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 403 })
    expect((error as APIError).message).toMatch(/^You are banned from /)
    expect(queries).toHaveLength(1)
  })

  it.each(NOT_POSTING)(
    '%s is let through: the flag stands for a posting ban only',
    async (_name, _type, uid, run) => {
      accounts = { [uid]: { data: { isBannedFromPosting: true } } }
      await expect(run(uid)).rejects.toThrow(REACHED_HANDLER)
    }
  )
})

describe('the fixed list of accounts barred from trading', () => {
  const listed = BANNED_TRADING_USER_IDS[0]

  it('refuses a margin loan to an account on it, with no ban on record', async () => {
    const [, , , run] = ENDPOINTS[0]
    const error = await run(listed).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 403 })
    expect((error as APIError).message).toBe('You are banned from trading')
    expect(queries).toHaveLength(1)
  })

  it('does not stop that account commenting or editing a market', async () => {
    for (const [name, , , run] of ENDPOINTS) {
      if (!['edit-post-comment', 'market/:contractId/close'].includes(name))
        continue
      await expect(run(listed)).rejects.toThrow(REACHED_HANDLER)
    }
  })
})

describe('a margin loan that waited in the queue', () => {
  it('rechecks the trading ban on the loan transaction after locking', async () => {
    // Clean when the request is let in, banned by the time it holds the lock.
    answer = (method, query) => {
      if (query.includes('system_trading_status')) return { status: true }
      if (query.includes('for update')) {
        accounts = { [USER]: { bans: [ban('trading', { reason: 'late' })] } }
        return { '?column?': 1 }
      }
      if (method === 'oneOrNone' && query.includes('from users'))
        return userRow(USER)
      return NOT_ANSWERED
    }
    const [, , , run] = ENDPOINTS[0]
    const error = await run(USER).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 403 })
    expect((error as APIError).message).toContain('Reason: late')
    // Checked once on the way in and once under the lock, and nothing after.
    expect(banChecks()).toHaveLength(2)
    const [entry, recheck] = banChecks()
    const lock = queries[queries.length - 2]
    expect(entry.client).toBe(db)
    expect(lock.query).toContain('for update')
    expect(lock.client).not.toBe(db)
    expect(recheck.client).toBe(lock.client)
    expect(recheck).toBe(queries[queries.length - 1])
  })

  it('goes ahead when nothing changed', async () => {
    answer = (method, query) => {
      if (query.includes('system_trading_status')) return { status: true }
      if (query.includes('for update')) return { '?column?': 1 }
      if (method === 'oneOrNone' && query.includes('from users'))
        return userRow(USER)
      return NOT_ANSWERED
    }
    const [, , , run] = ENDPOINTS[0]
    await expect(run(USER)).rejects.toThrow(REACHED_HANDLER)
    expect(banChecks()).toHaveLength(2)
    // It got past the second check, as far as the membership lookup.
    expect(banChecks()[1]).not.toBe(queries[queries.length - 1])
  })
})

describe('tasks', () => {
  const postingBan = () => ({ [USER]: { bans: [ban('posting')] } })
  const isTaskLock = (query: string) =>
    /from tasks[\s\S]*for update/.test(query)
  const taskRow = (creator_id: string, assignee_id: string) => {
    answer = (_method, query) => {
      if (isTaskLock(query)) return { creator_id, assignee_id, category_id: -1 }
      if (query.startsWith('update tasks')) return { id: 7 }
      if (query.includes('from categories c')) return { id: 3 }
      return NOT_ANSWERED
    }
  }
  const update = (props: object) => typed(updateTask, { id: 7, ...props })(USER)

  it('lets a posting-banned user keep their own list', async () => {
    accounts = postingBan()
    for (const props of [
      { text: 'mine', priority: 0 },
      { text: 'mine', priority: 0, assignee_id: USER },
    ]) {
      await expect(typed(createTask, props)(USER)).rejects.toThrow(
        REACHED_HANDLER
      )
    }
    taskRow(USER, USER)
    await expect(update({ text: 'reworded' })).resolves.toEqual({
      success: true,
    })
    expect(banChecks()).toHaveLength(0)
  })

  it('refuses a posting-banned user rewording a task someone else can see', async () => {
    accounts = postingBan()
    for (const [creator, assignee] of [
      [USER, OTHER],
      [OTHER, USER],
    ]) {
      taskRow(creator, assignee)
      const error = await update({ text: 'reworded' }).catch((e: unknown) => e)
      expect(error).toMatchObject({ code: 403 })
      expect((error as APIError).message).toBe('You are banned from messaging')
    }
  })

  it('refuses a posting-banned user handing their own task to someone else', async () => {
    accounts = postingBan()
    taskRow(USER, USER)
    await expect(update({ assignee_id: OTHER })).rejects.toMatchObject({
      code: 403,
    })
  })

  it('lets a banned creator take a shared task back', async () => {
    accounts = postingBan()
    taskRow(USER, OTHER)
    await expect(update({ assignee_id: USER })).resolves.toEqual({
      success: true,
    })
    expect(queries[1]).toMatchObject({
      query: expect.stringMatching(/^update tasks/),
      params: [7, USER, `"assignee_id"='${USER}'`],
    })
    expect(banChecks()).toHaveLength(0)
  })

  it('refuses a banned creator reassigning a shared task to a third person', async () => {
    accounts = postingBan()
    taskRow(USER, OTHER)
    await expect(update({ assignee_id: 'user-3' })).rejects.toMatchObject({
      code: 403,
      message: 'You are banned from messaging',
    })
    expect(queries.some(({ query }) => query.startsWith('update tasks'))).toBe(
      false
    )
  })

  it('lets them tick off, file and archive a shared task', async () => {
    accounts = postingBan()
    taskRow(OTHER, USER)
    for (const props of [
      { completed: true },
      { priority: 2 },
      { archived: true },
    ]) {
      await expect(update(props)).resolves.toEqual({ success: true })
    }
    expect(banChecks()).toHaveLength(0)
    expect(
      queries.filter(({ query }) => query.startsWith('update tasks'))
    ).toHaveLength(3)
    // A move checks the category in the write's transaction, not the ban.
    queries = []
    await expect(update({ category_id: 3 })).resolves.toEqual({
      success: true,
    })
    const [lock, check, write] = queries
    expect(queries).toHaveLength(3)
    expect(isTaskLock(lock.query)).toBe(true)
    expect(check.query).toContain('from categories c')
    expect(write.query).toMatch(/^update tasks/)
    expect(check.client).toBe(lock.client)
    expect(write.client).toBe(lock.client)
    expect(lock.client).not.toBe(db)
  })

  it('locks, checks the message ban and edits a shared task in one transaction', async () => {
    taskRow(USER, OTHER)
    await expect(update({ text: 'reworded' })).resolves.toEqual({
      success: true,
    })
    expect(queries).toHaveLength(3)
    const [lock, check, write] = queries
    expect(lock.query).toMatch(
      /where id = \$1 and \(creator_id = \$2 or assignee_id = \$2\)\s+for update/
    )
    expect(lock.params).toEqual([7, USER])
    expect(lock.client).not.toBe(db)
    expect(banChecks()).toEqual([check])
    expect(check.params).toEqual([USER])
    expect(check.client).toBe(lock.client)
    expect(write.query).toContain('update tasks')
    expect(write.params).toEqual([7, USER, `"text"='reworded'`])
    expect(write.client).toBe(lock.client)
  })

  it('still says not found for a task that is not theirs', async () => {
    answer = (_method, query) => (isTaskLock(query) ? null : NOT_ANSWERED)
    await expect(update({ text: 'reworded' })).rejects.toMatchObject({
      code: 404,
    })
  })
})
