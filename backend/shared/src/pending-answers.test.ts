const quietLog = () =>
  Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  })
// Whether the scheduler job believes it's running on a developer's machine.
let mockLocalDev = false
jest.mock('shared/monitoring/log', () => ({ log: quietLog() }))
jest.mock('shared/utils', () => ({
  get LOCAL_DEV() {
    return mockLocalDev
  },
  log: quietLog(),
  getContract: jest.fn(),
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  revalidateContractStaticProps: jest.fn(),
}))
// What update-market does besides writing the contract.
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('shared/audit-events', () => ({ trackAuditEvent: jest.fn() }))
jest.mock('shared/record-contract-edit', () => ({
  recordContractEdit: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({
  updateContract: jest.fn(),
  updateContractNativeColumns: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/notifications', () => ({
  insertNotificationToSupabase: jest.fn(),
}))
jest.mock('shared/create-push-notifications', () => ({
  createPushNotifications: jest.fn(),
}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastPendingAnswersChanged: jest.fn(),
}))
// Adding the answer itself is covered in create-answer-cpmm.test.ts.
jest.mock('api/create-answer-cpmm', () => ({ createApprovedAnswer: jest.fn() }))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
  throwIfBannedFromAction: jest.fn(),
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (id: string) => id === 'admin',
  isModId: (id: string) => id === 'mod',
}))

import { Request } from 'express'
import { createApprovedAnswer } from 'api/create-answer-cpmm'
import { AuthedUser } from 'api/helpers/endpoint'
import { throwIfBannedFromAction } from 'api/helpers/rate-limit'
import {
  approvePendingAnswer,
  cancelPendingAnswer,
  getPendingAnswers,
  internalApprovePendingAnswer,
} from 'api/pending-answers'
import { updateMarket } from 'api/update-market'
import { Answer } from 'common/answer'
import { APIError } from 'common/api/utils'
import { CPMMMultiContract } from 'common/contract'
import { Notification } from 'common/notification'
import {
  ANSWER_AUTO_APPROVE_GIVE_UP_MS,
  MAX_PENDING_ANSWERS_PER_USER,
  PendingAnswer,
} from 'common/pending-answer'
import { getAnswerCostFromLiquidity } from 'common/tier'
import { PrivateUser, User } from 'common/user'
import { HOUR_MS } from 'common/util/time'
import { autoApprovePendingAnswers } from 'scheduler/jobs/auto-approve-pending-answers'
import { createPushNotifications } from 'shared/create-push-notifications'
import {
  createPendingAnswerNotification,
  createPendingAnswerReviewedNotification,
} from 'shared/notifications/create-pending-answer-notifications'
import {
  PendingAnswerRow,
  closePendingAnswer,
  convertPendingAnswer,
  submitPendingAnswer,
} from 'shared/pending-answers'
import { updateContract } from 'shared/supabase/contracts'
import {
  SupabaseDirectClient,
  createSupabaseDirectClient,
} from 'shared/supabase/init'
import { insertNotificationToSupabase } from 'shared/supabase/notifications'
import { getContract, getPrivateUser, getUser } from 'shared/utils'
import { broadcastPendingAnswersChanged } from 'shared/websockets/helpers'

const mocked = <T extends (...args: any[]) => any>(fn: T) =>
  fn as unknown as jest.MockedFunction<T>

const NOW = Date.parse('2026-12-04T00:00:00Z')
const ts = (ms: number) => new Date(ms).toISOString()

// The pending_answers table, as far as the code under test queries it.
type Row = PendingAnswerRow & {
  reviewer_id?: string | null
  failure_reason?: string | null
}
let rows: Row[]
const row = (id: number, fields: Partial<Row> = {}): Row => ({
  id,
  contract_id: 'c1',
  user_id: 'u1',
  text: `Answer ${id}`,
  created_time: ts(NOW - HOUR_MS),
  max_cost: 100,
  auto_approve_time: null,
  status: 'pending',
  ...fields,
})
const find = (id: unknown) => rows.find((r) => r.id === id)

const pg = {
  oneOrNone: jest.fn(async (sql: string, args: unknown[]) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q === 'select * from pending_answers where id = $1')
      return find(args[0]) ?? null
    if (
      q ===
      'select *, coalesce(auto_approve_time <= now(), false) as due from pending_answers where id = $1'
    ) {
      const r = find(args[0])
      const due =
        !!r?.auto_approve_time && Date.parse(r.auto_approve_time) <= NOW
      return r ? { ...r, due } : null
    }
    if (
      q ===
      "update pending_answers set status = $2, reviewed_time = now(), reviewer_id = $3, failure_reason = $4 where id = $1 and status = 'pending' returning id"
    ) {
      const r = find(args[0])
      if (!r || r.status !== 'pending') return null
      Object.assign(r, {
        status: args[1],
        reviewer_id: args[2],
        failure_reason: args[3],
      })
      return { id: r.id }
    }
    if (q === 'select creator_id from contracts where id = $1')
      return args[0] === 'c1' ? { creator_id: 'creator' } : null
    throw new Error('unexpected query: ' + q)
  }),
  map: jest.fn(
    async (sql: string, args: unknown[], fn: (r: any) => unknown) => {
      const q = sql.replace(/\s+/g, ' ').trim()
      const pending = rows.filter(
        (r) => r.contract_id === args[0] && r.status === 'pending'
      )
      if (
        q ===
        "select * from pending_answers where contract_id = $1 and status = 'pending' and ($3 or user_id = $2) order by created_time, id"
      )
        return pending.filter((r) => args[2] || r.user_id === args[1]).map(fn)
      if (
        q ===
        "select text from pending_answers where contract_id = $1 and user_id = $2 and status = 'pending'"
      )
        return pending.filter((r) => r.user_id === args[1]).map(fn)
      // The scheduler's scan, by the limit and the give-up window it passes.
      if (
        q ===
        "select id from pending_answers where status = 'pending' and auto_approve_time <= now() and auto_approve_time > now() - $2 * interval '1 millisecond' order by auto_approve_time limit $1"
      )
        return rows
          .filter(
            (r) =>
              r.status === 'pending' &&
              !!r.auto_approve_time &&
              Date.parse(r.auto_approve_time) <= NOW &&
              Date.parse(r.auto_approve_time) > NOW - (args[1] as number)
          )
          .sort((a, b) =>
            a.auto_approve_time!.localeCompare(b.auto_approve_time!)
          )
          .slice(0, args[0] as number)
          .map(fn)
      throw new Error('unexpected query: ' + q)
    }
  ),
  one: jest.fn(async (sql: string, args: unknown[]) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (
      q !==
      "insert into pending_answers (contract_id, user_id, text, max_cost, auto_approve_time) values ($1, $2, $3, $4, now() + $5 * interval '1 millisecond') returning *"
    )
      throw new Error('unexpected query: ' + q)
    const [contract_id, user_id, text, max_cost, wait] = args as [
      string,
      string,
      string,
      number,
      number | null
    ]
    const inserted = row(rows.length + 1, {
      contract_id,
      user_id,
      text,
      max_cost,
      created_time: ts(NOW),
      auto_approve_time: wait === null ? null : ts(NOW + wait),
    })
    rows.push(inserted)
    return inserted
  }),
}
const db = pg as unknown as SupabaseDirectClient

const answer = (id: string, resolution?: 'YES') =>
  ({ id, text: id, resolution } as Answer)
const contract = {
  id: 'c1',
  slug: 'which-fruit',
  question: 'Which fruit?',
  outcomeType: 'MULTIPLE_CHOICE',
  mechanism: 'cpmm-multi-2',
  creatorId: 'creator',
  creatorName: 'Casey',
  creatorUsername: 'casey',
  creatorAvatarUrl: 'casey.png',
  addAnswersMode: 'ANYONE',
  answersNeedApproval: true,
  shouldAnswersSumToOne: true,
  totalLiquidity: 1000,
  answers: [answer('a'), answer('b'), answer('other')],
} as unknown as CPMMMultiContract
const cost = getAnswerCostFromLiquidity(1000, 3)

const user = (id: string, fields: Partial<User> = {}) =>
  ({
    id,
    name: `Name of ${id}`,
    username: id,
    avatarUrl: `${id}.png`,
    balance: 10_000,
    ...fields,
  } as User)
const privateUser = (
  id: string,
  notificationPreferences: Partial<PrivateUser['notificationPreferences']> = {}
) =>
  ({
    id,
    notificationPreferences: { opt_out_all: [], ...notificationPreferences },
    blockedUserIds: [],
    blockedByUserIds: [],
  } as unknown as PrivateUser)

// A signed-in website session: since #4459 some actions refuse an API key.
const auth = (uid: string) =>
  ({ uid, creds: { kind: 'jwt' } } as unknown as AuthedUser)
const req = {} as Request
// A handler's result, once the work it leaves for after the response is done.
const finish = async <T>(
  response: T | { result: T; continue: () => Promise<void> }
) => {
  if (response && typeof response === 'object' && 'continue' in response) {
    await response.continue()
    return response.result
  }
  return response
}
const notifications = () =>
  mocked(insertNotificationToSupabase).mock.calls.map(([n]) => n)

beforeEach(() => {
  jest.clearAllMocks()
  rows = []
  mockLocalDev = false
  mocked(createSupabaseDirectClient).mockReturnValue(
    db as ReturnType<typeof createSupabaseDirectClient>
  )
  mocked(getContract).mockImplementation(async (_pg, id) =>
    id === 'c1' ? contract : undefined
  )
  mocked(getUser).mockImplementation(async (id) => user(id))
  mocked(getPrivateUser).mockImplementation(async (id) => privateUser(id))
  mocked(throwIfBannedFromAction).mockResolvedValue(undefined)
  mocked(createApprovedAnswer).mockResolvedValue({
    newAnswerId: 'new-answer',
    cost: 25,
    continuation: jest.fn(),
  })
})

describe('convertPendingAnswer', () => {
  it('reads times as milliseconds and leaves out a wait that was never set', () => {
    expect(convertPendingAnswer(row(3))).toEqual({
      id: 3,
      contractId: 'c1',
      userId: 'u1',
      text: 'Answer 3',
      createdTime: NOW - HOUR_MS,
      maxCost: 100,
      status: 'pending',
    })
    expect(
      convertPendingAnswer(row(3, { auto_approve_time: ts(NOW + HOUR_MS) }))
        .autoApproveTime
    ).toBe(NOW + HOUR_MS)
  })
})

describe('submitPendingAnswer', () => {
  const submit = (
    fields: Partial<CPMMMultiContract> = {},
    text = 'Cherry',
    userId = 'u1'
  ) => submitPendingAnswer(db, { ...contract, ...fields }, text, userId)
  const expectRefused = async (
    submission: Promise<unknown>,
    code: number,
    message: string
  ) => {
    const before = rows.length
    await expect(submission).rejects.toMatchObject({ code, message })
    expect(pg.one).not.toHaveBeenCalled()
    expect(rows).toHaveLength(before)
  }

  it("records what an answer costs now as the most it'll be charged, charging nothing yet", async () => {
    const { pendingAnswer, submitter } = await submit()
    expect(pendingAnswer).toEqual({
      id: 1,
      contractId: 'c1',
      userId: 'u1',
      text: 'Cherry',
      createdTime: NOW,
      maxCost: cost,
      status: 'pending',
    })
    expect(submitter.id).toBe('u1')
    // No wait: it stays until someone reviews it.
    expect(pg.one.mock.calls[0][1]).toEqual(['c1', 'u1', 'Cherry', cost, null])
  })

  it("gives it the wait the market's creator set", async () => {
    const { pendingAnswer } = await submit({ answerAutoApproveMs: 6 * HOUR_MS })
    expect(pendingAnswer.autoApproveTime).toBe(NOW + 6 * HOUR_MS)
    expect(pg.one.mock.calls[0][1][4]).toBe(6 * HOUR_MS)
  })

  it('refuses a resolved market, an unknown user, and a user who could not pay for it today', async () => {
    await expectRefused(
      submit({ isResolved: true }),
      403,
      'This market has already resolved'
    )
    mocked(getUser).mockResolvedValueOnce(null)
    await expectRefused(submit(), 401, 'Your account was not found')
    mocked(getUser).mockResolvedValueOnce(user('u1', { balance: cost - 1 }))
    await expectRefused(submit(), 403, 'Insufficient balance, need M' + cost)
  })

  it('refuses a market that already has as many open answers as it can hold', async () => {
    const full = (n: number) =>
      Array.from({ length: n }, (_, i) => answer(`a${i}`))
    await expectRefused(
      submit({ answers: full(100) }),
      403,
      'Cannot add an answer: Maximum number (100) of open answers reached.'
    )
    // Resolved answers of an independent market don't count against it.
    const answers = [...full(199), answer('done', 'YES')]
    await submit({ answers, shouldAnswersSumToOne: false })
    expect(rows).toHaveLength(1)
  })

  it("caps one user's queue on a market, counting only what is still pending there", async () => {
    rows = [
      ...Array.from({ length: MAX_PENDING_ANSWERS_PER_USER - 1 }, (_, i) =>
        row(i + 1)
      ),
      row(10, { status: 'denied' }),
      row(11, { user_id: 'someone-else' }),
      row(12, { contract_id: 'another-market' }),
    ]
    await submit()
    pg.one.mockClear()
    await expectRefused(
      submit({}, 'One more'),
      403,
      `You already have ${MAX_PENDING_ANSWERS_PER_USER} answers awaiting approval on this question. Wait for one to be reviewed, or withdraw one.`
    )
    // Somebody else still can.
    await submit({}, 'Theirs', 'u2')
  })

  it('refuses the same answer twice from one user, whatever its case or spacing', async () => {
    rows = [
      row(1, { text: 'Cherry' }),
      row(2, { text: 'Fig', status: 'denied' }),
    ]
    await expectRefused(
      submit({}, '  cHERRY '),
      400,
      'You have already submitted this answer for approval.'
    )
    // Declined before is no bar, and nor is another user's.
    await submit({}, 'Fig')
    await submit({}, 'Cherry', 'u2')
  })
})

describe('closePendingAnswer', () => {
  it('closes a pending answer once', async () => {
    rows = [row(1)]
    expect(await closePendingAnswer(db, 1, 'failed', null, 'Why')).toBe(true)
    expect(rows[0]).toMatchObject({
      status: 'failed',
      reviewer_id: null,
      failure_reason: 'Why',
    })
    expect(await closePendingAnswer(db, 1, 'denied', 'creator')).toBe(false)
    expect(rows[0].status).toBe('failed')
  })
})

describe('get-pending-answers', () => {
  beforeEach(() => {
    rows = [
      row(1, { user_id: 'u1' }),
      row(2, { user_id: 'u2' }),
      row(3, { user_id: 'u1', status: 'approved' }),
      row(4, { user_id: 'u1', contract_id: 'another-market' }),
    ]
  })
  const idsFor = async (uid: string, contractId = 'c1') =>
    (await finish(await getPendingAnswers({ contractId }, auth(uid), req))).map(
      (p) => p.id
    )

  it('shows the creator, a mod and an admin every pending answer on the market', async () => {
    for (const reviewer of ['creator', 'mod', 'admin'])
      expect(await idsFor(reviewer)).toEqual([1, 2])
  })

  it('shows anyone else only their own', async () => {
    expect(await idsFor('u1')).toEqual([1])
    expect(await idsFor('u2')).toEqual([2])
    expect(await idsFor('u3')).toEqual([])
  })

  it("doesn't make the creator of one market a reviewer of another", async () => {
    expect(await idsFor('creator', 'another-market')).toEqual([])
    expect(await idsFor('u1', 'another-market')).toEqual([4])
  })
})

describe('approve-pending-answer', () => {
  beforeEach(() => {
    rows = [row(1, { auto_approve_time: ts(NOW + HOUR_MS) })]
  })
  const approve = (uid: string, pendingAnswerId = 1) =>
    approvePendingAnswer({ pendingAnswerId }, auth(uid), req)

  it('adds the answer as its submitter, then tells them who approved it and what it cost', async () => {
    const response = await approve('creator')
    const [pendingAnswer, reviewerId] =
      mocked(createApprovedAnswer).mock.calls[0]
    expect(pendingAnswer).toEqual(convertPendingAnswer(rows[0]))
    expect(reviewerId).toBe('creator')
    expect(notifications()).toHaveLength(0)

    expect(await finish(response)).toEqual({ newAnswerId: 'new-answer' })
    const { continuation } = await mocked(createApprovedAnswer).mock.results[0]
      .value
    expect(continuation).toHaveBeenCalledTimes(1)
    expect(notifications()).toEqual([
      expect.objectContaining({
        id: 'pending-answer-1-approved',
        userId: 'u1',
        reason: 'answer_approvals',
        sourceType: 'answer',
        sourceText: 'Answer 1',
        sourceUserName: 'Casey',
        sourceUserUsername: 'casey',
        sourceContractId: 'c1',
        sourceContractSlug: 'which-fruit',
        data: { pendingAnswer: { status: 'approved', cost: 25 } },
      }),
    ])
  })

  it('lets a mod or an admin approve, under their own name', async () => {
    await finish(await approve('mod'))
    expect(mocked(createApprovedAnswer).mock.calls[0][1]).toBe('mod')
    expect(notifications()[0].sourceUserName).toBe('Name of mod')
    rows = [row(2)]
    await finish(await approve('admin', 2))
    expect(mocked(createApprovedAnswer).mock.calls[1][1]).toBe('admin')
  })

  it('refuses anyone else, its submitter included', async () => {
    for (const uid of ['u1', 'u2'])
      await expect(approve(uid)).rejects.toMatchObject({
        code: 403,
        message:
          "Only the question's creator or a moderator can review its pending answers",
      })
    expect(createApprovedAnswer).not.toHaveBeenCalled()
  })

  it("refuses one that isn't there, or has been reviewed already", async () => {
    await expect(approve('creator', 99)).rejects.toMatchObject({ code: 404 })
    rows[0].status = 'withdrawn'
    await expect(approve('creator')).rejects.toMatchObject({
      code: 409,
      message: 'This answer has already been reviewed',
    })
    expect(createApprovedAnswer).not.toHaveBeenCalled()
  })

  it("tells nobody when the answer couldn't be added, and leaves it pending", async () => {
    mocked(createApprovedAnswer).mockRejectedValueOnce(
      new APIError(403, 'Trading is closed')
    )
    await expect(approve('creator')).rejects.toMatchObject({
      code: 403,
      message: 'Trading is closed',
    })
    expect(notifications()).toHaveLength(0)
    expect(rows[0].status).toBe('pending')
  })
})

describe('cancel-pending-answer', () => {
  beforeEach(() => {
    rows = [row(1)]
  })
  const cancel = (uid: string, pendingAnswerId = 1) =>
    cancelPendingAnswer({ pendingAnswerId }, auth(uid), req)

  it('withdraws it for its submitter, who needs no standing and is told nothing', async () => {
    // Even banned from editing markets, and even on a market that's gone.
    mocked(throwIfBannedFromAction).mockRejectedValue(new APIError(403, 'No'))
    mocked(getContract).mockResolvedValue(undefined)
    expect(await finish(await cancel('u1'))).toEqual({ success: true })
    expect(rows[0]).toMatchObject({ status: 'withdrawn', reviewer_id: 'u1' })
    expect(throwIfBannedFromAction).not.toHaveBeenCalled()
    expect(broadcastPendingAnswersChanged).toHaveBeenCalledWith('c1')
    expect(notifications()).toHaveLength(0)
  })

  it('declines it for the creator or a mod, and tells its submitter who did', async () => {
    expect(await finish(await cancel('creator'))).toEqual({ success: true })
    expect(rows[0]).toMatchObject({ status: 'denied', reviewer_id: 'creator' })
    expect(throwIfBannedFromAction).toHaveBeenCalledWith(
      db,
      'creator',
      'updateMarket'
    )
    expect(broadcastPendingAnswersChanged).toHaveBeenCalledWith('c1')
    expect(notifications()).toEqual([
      expect.objectContaining({
        id: 'pending-answer-1-denied',
        userId: 'u1',
        reason: 'answer_approvals',
        sourceUserName: 'Casey',
        data: { pendingAnswer: { status: 'denied' } },
      }),
    ])

    rows = [row(2)]
    await finish(await cancel('mod', 2))
    expect(rows[0]).toMatchObject({ status: 'denied', reviewer_id: 'mod' })
    expect(notifications()[1].sourceUserName).toBe('Name of mod')
  })

  it('changes nothing for a stranger, or for a reviewer banned from editing markets', async () => {
    await expect(cancel('u2')).rejects.toMatchObject({ code: 403 })
    mocked(throwIfBannedFromAction).mockRejectedValueOnce(
      new APIError(403, 'You are banned from editing markets')
    )
    await expect(cancel('creator')).rejects.toMatchObject({
      code: 403,
      message: 'You are banned from editing markets',
    })
    expect(rows[0].status).toBe('pending')
    expect(broadcastPendingAnswersChanged).not.toHaveBeenCalled()
    expect(notifications()).toHaveLength(0)
  })

  it('refuses one already reviewed, to its submitter and its reviewers alike', async () => {
    rows[0].status = 'approved'
    for (const uid of ['u1', 'creator'])
      await expect(cancel(uid)).rejects.toMatchObject({
        code: 409,
        message: 'This answer has already been reviewed',
      })
    await expect(cancel('creator', 99)).rejects.toMatchObject({ code: 404 })
    expect(rows[0].status).toBe('approved')
    expect(broadcastPendingAnswersChanged).not.toHaveBeenCalled()
  })
})

describe('internal-approve-pending-answer', () => {
  const secret = process.env.API_SECRET
  beforeEach(() => {
    process.env.API_SECRET = 'the-secret'
    rows = [row(1, { auto_approve_time: ts(NOW - 60_000) })]
  })
  afterAll(() => {
    if (secret === undefined) delete process.env.API_SECRET
    else process.env.API_SECRET = secret
  })
  const autoApprove = (pendingAnswerId = 1, apiSecret = 'the-secret') =>
    internalApprovePendingAnswer({ apiSecret, pendingAnswerId }, undefined, req)

  it('does nothing without the API secret', async () => {
    // Too long, too short, and the right length.
    for (const wrong of ['the-secret-and-more', 'the-secre', 'the-secreT'])
      await expect(autoApprove(1, wrong)).rejects.toMatchObject({
        code: 403,
        message: 'Invalid API secret.',
      })
    delete process.env.API_SECRET
    await expect(autoApprove()).rejects.toMatchObject({ code: 500 })
    expect(pg.oneOrNone).not.toHaveBeenCalled()
    expect(createApprovedAnswer).not.toHaveBeenCalled()
  })

  it('approves one whose wait has run out, as nobody, and tells its submitter', async () => {
    const response = await autoApprove()
    const [pendingAnswer, reviewerId] =
      mocked(createApprovedAnswer).mock.calls[0]
    expect(pendingAnswer.id).toBe(1)
    expect(reviewerId).toBeNull()

    expect(await finish(response)).toEqual({ status: 'approved' })
    const { continuation } = await mocked(createApprovedAnswer).mock.results[0]
      .value
    expect(continuation).toHaveBeenCalledTimes(1)
    expect(notifications()).toEqual([
      expect.objectContaining({
        id: 'pending-answer-1-approved',
        userId: 'u1',
        reason: 'answer_approvals',
        // Nobody reviewed it: shown as coming from the market's creator.
        sourceUserName: 'Casey',
        data: {
          pendingAnswer: { status: 'approved', automatic: true, cost: 25 },
        },
      }),
    ])
  })

  it("leaves alone one that isn't due, was never given a wait, or is already reviewed", async () => {
    rows = [
      row(1, { auto_approve_time: ts(NOW + 60_000) }),
      row(2),
      row(3, { auto_approve_time: ts(NOW - 60_000), status: 'denied' }),
    ]
    for (const id of [1, 2])
      await expect(autoApprove(id)).rejects.toMatchObject({
        code: 400,
        message: 'This answer is not due for automatic approval',
      })
    expect(await finish(await autoApprove(3))).toEqual({ status: 'denied' })
    await expect(autoApprove(99)).rejects.toMatchObject({ code: 404 })
    expect(createApprovedAnswer).not.toHaveBeenCalled()
  })

  it("closes one that can't be added as things stand, and tells its submitter why", async () => {
    mocked(createApprovedAnswer).mockRejectedValueOnce(
      new APIError(403, 'Insufficient balance, need M25')
    )
    expect(await finish(await autoApprove())).toEqual({ status: 'failed' })
    expect(rows[0]).toMatchObject({
      status: 'failed',
      reviewer_id: null,
      failure_reason: 'Insufficient balance, need M25',
    })
    expect(broadcastPendingAnswersChanged).toHaveBeenCalledWith('c1')
    expect(notifications()).toEqual([
      expect.objectContaining({
        id: 'pending-answer-1-failed',
        userId: 'u1',
        data: {
          pendingAnswer: {
            status: 'failed',
            failureReason: 'Insufficient balance, need M25',
          },
        },
      }),
    ])
  })

  it('leaves one pending for the next run when the failure is ours', async () => {
    for (const error of [
      new APIError(503, 'High volume of requests'),
      new APIError(500, '"Other" answer not found'),
      new Error('Connection terminated due to connection timeout'),
    ]) {
      mocked(createApprovedAnswer).mockRejectedValueOnce(error)
      await expect(autoApprove()).rejects.toBe(error)
    }
    expect(rows[0].status).toBe('pending')
    expect(broadcastPendingAnswersChanged).not.toHaveBeenCalled()
    expect(notifications()).toHaveLength(0)
  })

  it("reports a review that beat it, and doesn't call that a failure", async () => {
    // The creator approved it while this waited for the market.
    mocked(createApprovedAnswer).mockImplementationOnce(async () => {
      rows[0].status = 'approved'
      throw new APIError(409, 'This answer has already been reviewed')
    })
    expect(await finish(await autoApprove())).toEqual({ status: 'approved' })

    // Withdrawn between the failed attempt and closing it.
    rows = [row(2, { auto_approve_time: ts(NOW - 60_000) })]
    mocked(createApprovedAnswer).mockImplementationOnce(async () => {
      rows[0].status = 'withdrawn'
      throw new APIError(403, 'Trading is closed')
    })
    expect(await finish(await autoApprove(2))).toEqual({ status: 'withdrawn' })
    expect(rows[0].failure_reason).toBeUndefined()
    expect(notifications()).toHaveLength(0)
    expect(broadcastPendingAnswersChanged).not.toHaveBeenCalled()
  })
})

describe('the auto-approve-pending-answers job', () => {
  const env = { ...process.env }
  // What the API answers for each pending answer id, or an error if it doesn't.
  let replies: Record<number, { status: number; body: string } | Error>
  const fetchMock = jest.fn(async (_address: unknown, init: RequestInit) => {
    const { pendingAnswerId } = JSON.parse(init.body as string)
    const reply = replies[pendingAnswerId] ?? {
      status: 200,
      body: '{"status":"approved"}',
    }
    if (reply instanceof Error) throw reply
    return {
      ok: reply.status === 200,
      status: reply.status,
      text: async () => reply.body,
    }
  })
  const requested = () =>
    fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(init.body as string).pendingAnswerId
    )
  const realFetch = global.fetch
  const realNow = Date.now

  beforeEach(() => {
    replies = {}
    global.fetch = fetchMock as unknown as typeof fetch
    process.env.API_SECRET = 'the-secret'
    process.env.NEXT_PUBLIC_API_URL = 'api.example.com'
    Date.now = () => NOW
    rows = [
      // Due, longest overdue first.
      row(1, { auto_approve_time: ts(NOW - 2 * HOUR_MS) }),
      row(2, { auto_approve_time: ts(NOW - HOUR_MS) }),
      row(3, { auto_approve_time: ts(NOW - 60_000) }),
      // Not due, never due, already reviewed, and overdue so long the job
      // has given up on it.
      row(4, { auto_approve_time: ts(NOW + 60_000) }),
      row(5),
      row(6, { auto_approve_time: ts(NOW - HOUR_MS), status: 'denied' }),
      row(7, {
        auto_approve_time: ts(NOW - ANSWER_AUTO_APPROVE_GIVE_UP_MS - 1),
      }),
    ]
  })
  afterAll(() => {
    global.fetch = realFetch
    Date.now = realNow
    process.env = env
  })

  it('asks the API to approve each pending answer whose wait has run out', async () => {
    await autoApprovePendingAnswers()
    expect(requested()).toEqual([1, 2, 3])
    const [address, init] = fetchMock.mock.calls[0]
    expect(String(address)).toBe(
      'http://api.example.com/internal-approve-pending-answer'
    )
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      apiSecret: 'the-secret',
      pendingAnswerId: 1,
    })
  })

  it('makes no request when nothing is due', async () => {
    rows = rows.filter((r) => r.id > 3)
    delete process.env.API_SECRET
    await autoApprovePendingAnswers()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("goes on to the others when the API refuses one or doesn't answer", async () => {
    replies[1] = { status: 500, body: '{"message":"Broken market"}' }
    replies[2] = new Error('The operation was aborted due to timeout')
    await autoApprovePendingAnswers()
    expect(requested()).toEqual([1, 2, 3])
  })

  it('stops asking once the API has gone unanswered three times', async () => {
    rows.push(
      row(8, { auto_approve_time: ts(NOW - 30_000) }),
      row(9, { auto_approve_time: ts(NOW - 20_000) })
    )
    for (const id of [1, 2, 3]) replies[id] = new Error('fetch failed')
    await expect(autoApprovePendingAnswers()).rejects.toThrow(
      'The API did not reply to 3 automatic approvals; leaving the rest for the next run'
    )
    expect(requested()).toEqual([1, 2, 3])
  })

  it('fails loudly without the API secret', async () => {
    delete process.env.API_SECRET
    await expect(autoApprovePendingAnswers()).rejects.toThrow(
      'Missing internal API credentials'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never has a deployed API add answers from a local run', async () => {
    mockLocalDev = true
    await autoApprovePendingAnswers()
    expect(fetchMock).not.toHaveBeenCalled()

    process.env.NEXT_PUBLIC_API_URL = 'localhost:8088'
    await autoApprovePendingAnswers()
    expect(requested()).toEqual([1, 2, 3])
  })
})

describe('changing whether a market reviews new answers (update-market)', () => {
  const update = (
    fields: {
      answersNeedApproval?: boolean
      answerAutoApproveMs?: number | null
    },
    uid = 'creator'
  ) => updateMarket({ contractId: 'c1', ...fields }, auth(uid), req)
  // The fields written to the contract, less the time of the edit.
  const written = () => {
    const { lastUpdatedTime, ...fields } = mocked(updateContract).mock
      .calls[0][2] as Record<string, unknown>
    expect(typeof lastUpdatedTime).toBe('number')
    return fields
  }
  const useContract = (fields: object) =>
    mocked(getContract).mockResolvedValue({
      ...contract,
      ...fields,
    } as CPMMMultiContract)

  it('turns approval on, with a wait or without', async () => {
    await update({ answersNeedApproval: true, answerAutoApproveMs: HOUR_MS })
    expect(written()).toEqual({
      answersNeedApproval: true,
      answerAutoApproveMs: HOUR_MS,
    })
    mocked(updateContract).mockClear()
    await update({ answersNeedApproval: true })
    expect(written()).toEqual({ answersNeedApproval: true })
  })

  it('changes the wait of a market that already reviews answers, or removes it', async () => {
    await update({ answerAutoApproveMs: 6 * HOUR_MS })
    expect(written()).toEqual({ answerAutoApproveMs: 6 * HOUR_MS })
    mocked(updateContract).mockClear()
    // Null: no automatic approval. The field is deleted, not stored as null.
    await update({ answerAutoApproveMs: null })
    expect(written()).toEqual({ answerAutoApproveMs: expect.any(Function) })
  })

  it('drops the wait when approval is turned off', async () => {
    useContract({ answerAutoApproveMs: HOUR_MS })
    await update({ answersNeedApproval: false })
    expect(written()).toEqual({
      answersNeedApproval: false,
      answerAutoApproveMs: expect.any(Function),
    })
  })

  it('refuses a wait where answers are not held for approval', async () => {
    useContract({ answersNeedApproval: false })
    for (const fields of [
      { answerAutoApproveMs: HOUR_MS },
      { answersNeedApproval: false, answerAutoApproveMs: HOUR_MS },
    ])
      await expect(update(fields)).rejects.toMatchObject({
        code: 400,
        message:
          'Answers are only approved automatically where they need approval',
      })
    expect(updateContract).not.toHaveBeenCalled()
  })

  it('refuses a market with no answers to add', async () => {
    useContract({ outcomeType: 'BINARY', mechanism: 'cpmm-1' })
    for (const fields of [
      { answersNeedApproval: true },
      { answerAutoApproveMs: null },
    ])
      await expect(update(fields)).rejects.toMatchObject({
        code: 400,
        message: 'Only multiple choice markets can hold answers for approval',
      })
    expect(updateContract).not.toHaveBeenCalled()
  })

  it("is the creator's to change, or a mod's", async () => {
    await expect(
      update({ answersNeedApproval: false }, 'u1')
    ).rejects.toMatchObject({ code: 403 })
    expect(updateContract).not.toHaveBeenCalled()
    await update({ answersNeedApproval: false }, 'mod')
    expect(updateContract).toHaveBeenCalledTimes(1)
  })
})

describe('the notifications about a pending answer', () => {
  const pendingAnswer: PendingAnswer = {
    id: 5,
    contractId: 'c1',
    userId: 'u1',
    text: 'Cherry',
    createdTime: NOW,
    maxCost: 25,
    autoApproveTime: NOW + HOUR_MS,
    status: 'pending',
  }

  it('tell the creator one is waiting, and when it will be approved without them', async () => {
    await createPendingAnswerNotification(contract, user('u1'), pendingAnswer)
    const expected: Partial<Notification> = {
      id: 'pending-answer-5',
      userId: 'creator',
      reason: 'all_answers_on_my_markets',
      sourceId: '5',
      sourceType: 'answer',
      sourceUpdateType: 'created',
      sourceContractId: 'c1',
      sourceUserName: 'Name of u1',
      sourceUserUsername: 'u1',
      sourceUserAvatarUrl: 'u1.png',
      sourceText: 'Cherry',
      sourceContractTitle: 'Which fruit?',
      sourceContractCreatorUsername: 'casey',
      sourceContractSlug: 'which-fruit',
      data: {
        pendingAnswer: { status: 'pending', autoApproveTime: NOW + HOUR_MS },
      },
    }
    expect(notifications()).toEqual([expect.objectContaining(expected)])
    // The phone gets it too, where the creator has asked for that.
    const [[creator, pushed, title, body]] = mocked(createPushNotifications)
      .mock.calls[0][0]
    expect([creator.id, pushed.id, title, body]).toEqual([
      'creator',
      'pending-answer-5',
      'Name of u1 submitted an answer for your approval',
      'Cherry',
    ])
  })

  it("respect the creator's choice not to hear about answers, and who they've blocked", async () => {
    mocked(getPrivateUser).mockResolvedValueOnce(
      privateUser('creator', { all_answers_on_my_markets: [] })
    )
    await createPendingAnswerNotification(contract, user('u1'), pendingAnswer)
    mocked(getPrivateUser).mockResolvedValueOnce({
      ...privateUser('creator'),
      blockedUserIds: ['u1'],
    } as PrivateUser)
    await createPendingAnswerNotification(contract, user('u1'), pendingAnswer)
    expect(notifications()).toHaveLength(0)
  })

  it("tell the submitter what became of it, unless they've turned that off", async () => {
    await createPendingAnswerReviewedNotification(
      contract,
      pendingAnswer,
      user('mod'),
      { status: 'approved', cost: 25 }
    )
    await createPendingAnswerReviewedNotification(
      contract,
      pendingAnswer,
      undefined,
      { status: 'failed', failureReason: 'Trading is closed' }
    )
    expect(notifications()).toEqual([
      expect.objectContaining({
        id: 'pending-answer-5-approved',
        userId: 'u1',
        reason: 'answer_approvals',
        sourceUpdateType: 'updated',
        sourceUserName: 'Name of mod',
        sourceText: 'Cherry',
        data: { pendingAnswer: { status: 'approved', cost: 25 } },
      }),
      expect.objectContaining({
        id: 'pending-answer-5-failed',
        userId: 'u1',
        sourceUserName: 'Casey',
        sourceUserUsername: 'casey',
        sourceUserAvatarUrl: 'casey.png',
        data: {
          pendingAnswer: {
            status: 'failed',
            failureReason: 'Trading is closed',
          },
        },
      }),
    ])

    mocked(insertNotificationToSupabase).mockClear()
    mocked(getPrivateUser).mockResolvedValueOnce(
      privateUser('u1', { answer_approvals: [] })
    )
    await createPendingAnswerReviewedNotification(
      contract,
      pendingAnswer,
      user('creator'),
      { status: 'denied' }
    )
    mocked(getPrivateUser).mockResolvedValueOnce(
      privateUser('u1', { opt_out_all: ['browser'] })
    )
    await createPendingAnswerReviewedNotification(
      contract,
      pendingAnswer,
      user('creator'),
      { status: 'denied' }
    )
    expect(notifications()).toHaveLength(0)
  })
})
