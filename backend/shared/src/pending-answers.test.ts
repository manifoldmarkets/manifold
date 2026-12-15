import { PGlite } from '@electric-sql/pglite'
import { Request } from 'express'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createAnswerCPMM } from 'api/create-answer-cpmm'
import { editanswercpmm } from 'api/edit-answer'
import { AuthedUser } from 'api/helpers/endpoint'
import {
  approvePendingAnswer,
  cancelPendingAnswer,
  getPendingAnswers,
  suggestAnswer,
} from 'api/pending-answers'
import { updateMarket } from 'api/update-market'
import { PENDING_ANSWER_HOLD_MS } from 'common/pending-answer'
import { refundPendingAnswers } from 'scheduler/jobs/refund-pending-answers'
import { createPushNotifications } from 'shared/create-push-notifications'
import * as pendingAnswers from 'shared/pending-answers'
import {
  createSupabaseDirectClient,
  pgp,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { insertNotificationToSupabase } from 'shared/supabase/notifications'
import {
  broadcastPendingAnswersChanged,
  broadcastUpdatedUser,
} from 'shared/websockets/helpers'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))
jest.mock('shared/monitoring/log', () => ({
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/monitoring/metrics', () => ({ metrics: {} }))
jest.mock('shared/helpers/openai-utils', () => ({}))
jest.mock('shared/helpers/prompt-ai', () => ({}))
jest.mock('shared/analytics', () => ({}))
jest.mock('shared/audit-events', () => ({}))
jest.mock('shared/record-contract-edit', () => ({
  recordContractEdit: jest.fn(),
}))
jest.mock('shared/create-notification', () => ({
  createNewAnswerOnContractNotification: jest.fn(),
}))
jest.mock('shared/create-push-notifications', () => ({
  createPushNotifications: jest.fn(),
}))
jest.mock('shared/supabase/notifications', () => ({
  insertNotificationToSupabase: jest.fn(),
}))
jest.mock('shared/helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: (fn: () => unknown) => fn() },
}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewAnswer: jest.fn(),
  broadcastOrders: jest.fn(),
  broadcastPendingAnswersChanged: jest.fn(),
  broadcastUpdatedContract: jest.fn(),
  broadcastUpdatedAnswers: jest.fn(),
  broadcastUpdatedMetrics: jest.fn(),
  broadcastUpdatedUser: jest.fn(),
}))
jest.mock('shared/helpers/user-contract-metrics', () => ({}))
jest.mock('shared/supabase/bets', () => ({}))
jest.mock('api/helpers/bets', () => ({}))
jest.mock('api/redeem-shares', () => ({}))
jest.mock('api/follow-contract', () => ({ followContractInternal: jest.fn() }))
jest.mock('api/helpers/endpoint', () => ({
  ...jest.requireActual<typeof import('api/helpers/endpoint')>(
    'api/helpers/endpoint'
  ),
  authEndpoint: (fn: unknown) => fn,
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual<typeof import('common/envs/constants')>(
    'common/envs/constants'
  ),
  isAdminId: (id: string) => id === 'admin',
  isModId: (id: string) => id === 'mod',
}))

jest.setTimeout(60000)
let db: PGlite
type Row = Record<string, unknown>

// Use pg-promise formatting and real PostgreSQL transactions, including
// rollbacks. Only the transport and services outside the database are fakes.
const clientFor = (dbClient: Pick<PGlite, 'query' | 'exec'>) => {
  const rows = async (sql: string, params?: unknown) =>
    (await dbClient.query<Row>(pgp.as.format(sql, params))).rows
  const oneOrNone = async (
    sql: string,
    params?: unknown,
    map?: (row: Row) => unknown
  ) => {
    const result = await rows(sql, params)
    if (result.length > 1) throw new Error('Expected at most one row')
    if (!result.length) return null
    return map ? map(result[0]) : result[0]
  }
  return {
    oneOrNone,
    one: async (sql: string, params?: unknown) => {
      const row = await oneOrNone(sql, params)
      if (!row) throw new Error('Expected a row')
      return row
    },
    manyOrNone: rows,
    map: async (sql: string, params: unknown, map: (row: Row) => unknown) =>
      (await rows(sql, params)).map(map),
    multi: async (sql: string, params: unknown) =>
      (await dbClient.exec(pgp.as.format(sql, params))).map((r) => r.rows),
  }
}
type Work = (tx: SupabaseTransaction) => Promise<unknown>
const transaction = (first: Work | object, second?: Work) =>
  db.transaction(async (tx) => {
    const run = typeof first === 'function' ? first : second
    if (!run) throw new Error('Expected transaction callback')
    return run(clientFor(tx) as unknown as SupabaseTransaction)
  })
const query = async (sql: string) => (await db.query<Row>(sql)).rows
const req = {} as Request
const auth = (uid: string, kind: 'jwt' | 'key' = 'jwt') =>
  ({ uid, creds: { kind, data: kind === 'key' ? 'key' : {} } } as AuthedUser)
const suggest = (text = 'Cherry', expectedCost = 25, uid = 'u') =>
  suggestAnswer({ contractId: 'c', text, expectedCost }, auth(uid), req)
const approve = (reviewer = auth('creator'), pendingAnswerId = 1) =>
  approvePendingAnswer({ pendingAnswerId }, reviewer, req)
const cancel = (actor: AuthedUser, pendingAnswerId = 1) =>
  cancelPendingAnswer({ pendingAnswerId }, actor, req)
const list = (viewer: AuthedUser) =>
  getPendingAnswers({ contractId: 'c' }, viewer, req)

beforeAll(async () => {
  db = new PGlite({ parsers: { 1700: parseFloat, 20: Number } })
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    ...clientFor(db),
    tx: transaction,
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  await db.exec(`
    create table contracts (
      id text primary key, data jsonb not null, creator_id text, close_time timestamptz,
      deleted boolean default false, resolution text, resolution_time timestamptz,
      importance_score numeric, home_page_score_adjustment numeric,
      home_page_score_adjustment_expires_at timestamptz, freshness_score numeric,
      conversion_score numeric, view_count bigint, boosted boolean,
      daily_score numeric, token text default 'MANA'
    );
    create table users (
      id text primary key, data jsonb default '{}', balance numeric, total_deposits numeric,
      name text, username text, created_time timestamptz default now()
    );
    create table private_users (id text primary key, data jsonb);
    create table user_bans (user_id text, ban_type text, ended_at timestamptz, end_time timestamptz);
    create table system_trading_status (token text, status boolean);
    create table answers (
      id text primary key, index int, contract_id text, user_id text, text text, color text,
      pool_yes numeric, pool_no numeric, p numeric, prob numeric, total_liquidity numeric,
      subsidy_pool numeric, created_time timestamptz, is_other boolean default false,
      resolution text, resolution_time timestamptz, resolution_probability numeric, resolver_id text,
      prob_change_day numeric, prob_change_week numeric, prob_change_month numeric,
      image_url text, short_text text, midpoint numeric, volume numeric
    );
    create table contract_bets (contract_id text, is_filled boolean, is_cancelled boolean);
    create table user_contract_metrics (contract_id text);
    create table contract_liquidity (contract_id text, liquidity_id text, data jsonb);
    create table txns (
      id text primary key default gen_random_uuid()::text, created_time timestamptz default now(),
      amount numeric, token text, category text, from_id text, to_id text,
      from_type text, to_type text, data jsonb
    );
  `)
  await db.exec(
    readFileSync(
      join(
        __dirname,
        '../../supabase/migrations/2026121501_pending_answers.sql'
      ),
      'utf8'
    )
  )
})
afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec(`
    truncate pending_answers, contracts, users, private_users, user_bans, answers,
      system_trading_status, txns, contract_liquidity restart identity;
    insert into users (id, name, username, balance, total_deposits)
      select id, id, id, 500, 500 from unnest(array['u','creator','mod','admin','other']) id;
    insert into private_users select id, jsonb_build_object(
      'id', id, 'blockedUserIds', '[]'::jsonb, 'blockedByUserIds', '[]'::jsonb,
      'notificationPreferences', '{"answer_approvals":["browser"],"opt_out_all":[],"all_answers_on_my_markets":[]}'::jsonb
    ) from users;
    insert into system_trading_status values ('MANA', true);
    insert into contracts (id, creator_id, data) values ('c', 'creator', '{
      "id":"c","creatorId":"creator","creatorName":"Creator","creatorUsername":"creator",
      "slug":"fruit","question":"Which fruit?","mechanism":"cpmm-multi-2",
      "outcomeType":"MULTIPLE_CHOICE","answers":[],"totalLiquidity":100,
      "addAnswersMode":"ANYONE","answersNeedApproval":true,"shouldAnswersSumToOne":false
    }');
    insert into answers (id, index, contract_id, text, prob, pool_yes, pool_no)
      values ('a',0,'c','Apple',0.5,50,50), ('b',1,'c','Banana',0.5,50,50);
  `)
})

const expectMoney = async (
  balance: number,
  held: number,
  pools: number,
  refunds = 0,
  holds = 1
) => {
  const [row] = await query(`
    select balance, total_deposits,
      (select coalesce(sum(amount),0) from pending_answers where status = 'pending') as held,
      (select sum(prob * pool_yes + (1-prob) * pool_no) from answers) as pools,
      (select count(*) from txns where category = 'ANSWER_HOLD') as holds,
      (select count(*) from txns where category = 'ANSWER_REFUND') as refunds
    from users where id = 'u'
  `)
  expect(row).toEqual({
    balance,
    total_deposits: balance,
    held,
    pools,
    holds,
    refunds,
  })
  expect(Number(row.balance) + Number(row.held) + Number(row.pools)).toBe(600)
}

it('conserves mana from submission through independent approval and forbids author rewrites', async () => {
  const submission = await suggest()
  if (!('result' in submission)) throw new Error('Expected suggestion')
  const { pendingAnswer } = submission.result
  expect(pendingAnswer.expiresTime - pendingAnswer.createdTime).toBe(
    PENDING_ANSWER_HOLD_MS
  )
  await expectMoney(475, 25, 100)
  expect(
    await query('select amount, from_id, to_id, token, data from txns')
  ).toEqual([
    { amount: 25, from_id: 'u', to_id: 'c', token: 'M$', data: { data: {} } },
  ])
  expect(insertNotificationToSupabase).not.toHaveBeenCalled()
  await submission.continue()
  expect(insertNotificationToSupabase).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'pending-answer-1',
      reason: 'answer_approvals',
      userId: 'creator',
    }),
    expect.anything()
  )
  expect(createPushNotifications).not.toHaveBeenCalled()
  const response = await approve()
  if (!('result' in response)) throw new Error('Expected approval')
  const answerId = response.result.newAnswerId
  await response.continue()
  await expectMoney(475, 0, 125)
  expect(await query('select data from contract_liquidity')).toEqual([
    {
      data: expect.objectContaining({
        amount: 25,
        fundedByAnswerHold: true,
        answerId,
        userId: 'u',
      }),
    },
  ])
  expect(
    await query('select text, user_id from answers where index = 2')
  ).toEqual([{ text: 'Cherry', user_id: 'u' }])
  expect(
    await query("select data->'totalLiquidity' as total from contracts")
  ).toEqual([{ total: 125 }])
  expect(broadcastUpdatedUser).toHaveBeenCalledTimes(1)
  await expect(approve()).rejects.toMatchObject({ code: 409 })
  await expect(cancel(auth('u'))).rejects.toMatchObject({ code: 409 })
  await expectMoney(475, 0, 125)
  const edit = editanswercpmm as unknown as (
    req: Request,
    user: AuthedUser
  ) => Promise<unknown>
  const change = (fields: object) =>
    edit(
      { body: { contractId: 'c', answerId, ...fields } } as Request,
      auth('u')
    )
  await expect(change({ text: 'Different' })).rejects.toMatchObject({
    code: 403,
  })
  await change({ color: '#abcdef' })
})

it('sends a mobile-only approval request without inserting it in the inbox', async () => {
  await db.exec(`update private_users set data = data || '{
    "pushToken":"token","notificationPreferences":{"answer_approvals":["mobile"],"opt_out_all":[]}
  }' where id = 'creator'`)
  const submission = await suggest()
  if (!('result' in submission)) throw new Error('Expected suggestion')
  await submission.continue()
  expect(insertNotificationToSupabase).not.toHaveBeenCalled()
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
})

it('credits a banned submitter exactly once, even during a trading halt', async () => {
  await suggest()
  await db.exec(
    `insert into user_bans values ('u', 'posting'); update system_trading_status set status = false;`
  )
  await expect(approve()).rejects.toMatchObject({ code: 403 })
  await expectMoney(475, 25, 100)
  await cancel(auth('u'))
  await expectMoney(500, 0, 100, 1)
  const retry = await transaction((tx: SupabaseTransaction) =>
    pendingAnswers.refundPendingAnswer(
      tx,
      { contractId: 'c', pendingAnswerId: 1 },
      () => ({ status: 'withdrawn', actorId: 'u' })
    )
  )
  expect(retry).toBeNull()
  expect(
    await query(`select p.status, t.amount, t.from_id, t.to_id from pending_answers p
    join txns t on t.id = p.refund_txn_id`)
  ).toEqual([{ status: 'withdrawn', amount: 25, from_id: 'c', to_id: 'u' }])
  await expectMoney(500, 0, 100, 1)
  expect(insertNotificationToSupabase).not.toHaveBeenCalled()
})

it('requires the locked price and an explicit suggestion when review is on', async () => {
  const direct = () =>
    createAnswerCPMM({ contractId: 'c', text: 'Cherry' }, auth('u'), req)
  await expect(direct()).rejects.toMatchObject({ code: 409 })
  await expect(suggest('Cherry', 100)).rejects.toMatchObject({
    code: 409,
    message: expect.stringContaining('M25'),
  })
  await expect(suggest('Cherry', 25, 'creator')).rejects.toMatchObject({
    code: 409,
  })
  await updateMarket(
    { contractId: 'c', answersNeedApproval: false },
    auth('creator'),
    req
  )
  expect(
    await query("select data->'answersNeedApproval' as review from contracts")
  ).toEqual([{ review: false }])
  await expect(suggest()).rejects.toMatchObject({ code: 409 })
  expect(await query('select id from txns')).toEqual([])
  expect(broadcastUpdatedUser).not.toHaveBeenCalled()
  await direct()
  expect(await query("select balance from users where id = 'u'")).toEqual([
    { balance: 475 },
  ])
})

it('refuses unsupported review settings, including a linked market without Other', async () => {
  const enable = (addAnswersMode?: 'ONLY_CREATOR' | 'ANYONE') =>
    updateMarket(
      { contractId: 'c', addAnswersMode, answersNeedApproval: true },
      auth('creator'),
      req
    )
  await expect(enable('ONLY_CREATOR')).rejects.toMatchObject({ code: 400 })
  await db.exec(
    `update contracts set data = data || '{"addAnswersMode":"DISABLED"}'`
  )
  await expect(enable()).rejects.toMatchObject({ code: 400 })
  await db.exec(
    `update contracts set data = data || '{"shouldAnswersSumToOne":true}'`
  )
  await expect(enable('ANYONE')).rejects.toMatchObject({ code: 400 })
  await db.exec(
    `update contracts set data = data || '{"addAnswersMode":"ANYONE"}'`
  )
  await expect(suggest()).rejects.toMatchObject({
    code: 403,
    message: expect.stringContaining('Other'),
  })
  await db.exec("update answers set is_other = true where id = 'b'")
  await enable('ANYONE')
  await db.exec("update contracts set token = 'CASH'")
  await expect(enable()).rejects.toMatchObject({
    code: 400,
    message: 'Only mana markets can review answers',
  })
})

it('refuses a creator block, bans, a trading halt and insufficient funds without charging', async () => {
  await db.exec(
    `update private_users set data = data || '{"blockedUserIds":["u"]}' where id = 'creator'`
  )
  await expect(suggest()).rejects.toMatchObject({ code: 403 })
  await db.exec(`update private_users set data = data || '{"blockedUserIds":[]}' where id = 'creator';
    insert into user_bans values ('u','trading')`)
  await expect(suggest()).rejects.toMatchObject({ code: 403 })
  await db.exec(
    'delete from user_bans; update system_trading_status set status = false'
  )
  await expect(suggest()).rejects.toMatchObject({ code: 403 })
  await db.exec(
    "update system_trading_status set status = true; update users set balance = 0 where id = 'u'"
  )
  await expect(suggest()).rejects.toMatchObject({ code: 403 })
  expect(await query('select * from txns')).toHaveLength(0)
})

it('rejects a normalized duplicate and sixth pending submission without extra holds', async () => {
  await suggest()
  await expect(suggest('  cHeRry ')).rejects.toMatchObject({
    code: 409,
    message: expect.stringContaining('already submitted'),
  })
  for (const text of ['D', 'E', 'F', 'G']) await suggest(text)
  await expect(suggest('H')).rejects.toMatchObject({ code: 403 })
  expect(await query('select * from txns')).toHaveLength(5)
  await cancel(auth('u'))
  await suggest('Cherry')
  expect(await list(auth('u'))).toHaveLength(5)
})

it('allows withdrawals but rejects an eleventh submission in 24 hours without charging', async () => {
  for (let id = 1; id <= 10; id++) {
    await suggest()
    await cancel(auth('u'), id)
  }
  await expect(suggest()).rejects.toMatchObject({
    code: 429,
    message:
      'You have submitted too many answers to this market today. Try again tomorrow.',
  })
  await expectMoney(500, 0, 100, 10, 10)
})

it('hides pending, finished and missing submissions alike from unrelated users', async () => {
  await suggest()
  await suggest('Pear')
  await cancel(auth('u'), 2)
  const other = auth('other')
  const notFound = { code: 404, message: 'Pending answer not found' }
  const expectHidden = async () => {
    for (const id of [1, 2, 3]) {
      await expect(approve(other, id)).rejects.toMatchObject(notFound)
      await expect(cancel(other, id)).rejects.toMatchObject(notFound)
    }
  }
  await expectHidden()
  await db.exec("insert into user_bans values ('other','marketControl')")
  await expectHidden()
})

it('limits listings and decisions to reviewers, withholding staff powers from keys', async () => {
  await suggest()
  await suggest('Pear', 25, 'other')
  await expect(list(auth('u'))).resolves.toMatchObject([{ text: 'Cherry' }])
  for (const viewer of [auth('creator'), auth('mod'), auth('admin')])
    expect(await list(viewer)).toHaveLength(2)
  for (const viewer of [
    auth('admin', 'key'),
    auth('mod', 'key'),
    auth('other'),
  ]) {
    expect(await list(viewer)).not.toContainEqual(
      expect.objectContaining({ text: 'Cherry' })
    )
    await expect(approve(viewer)).rejects.toMatchObject({ code: 404 })
    await expect(cancel(viewer)).rejects.toMatchObject({ code: 404 })
  }
  await db.exec("insert into user_bans values ('creator','marketControl')")
  await expect(cancel(auth('creator'))).rejects.toMatchObject({ code: 403 })
  await expect(approve()).rejects.toMatchObject({ code: 403 })
  const denied = await cancel(auth('mod'))
  if (!('result' in denied)) throw new Error('Expected a decline')
  await denied.continue()
  expect(insertNotificationToSupabase).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'pending-answer-1-denied',
      userId: 'u',
      reason: 'answer_approvals',
      data: { pendingAnswer: { status: 'denied', amount: 25 } },
    }),
    expect.anything()
  )
  expect(await query("select balance from users where id = 'u'")).toEqual([
    { balance: 500 },
  ])
})

it('treats a moderator cancelling their own submission as a withdrawal', async () => {
  await suggest('Pear', 25, 'mod')
  await cancel(auth('mod'))
  expect(await query('select status from pending_answers')).toEqual([
    { status: 'withdrawn' },
  ])
  expect(insertNotificationToSupabase).not.toHaveBeenCalled()
})

it('rolls back approval if the market closes after the initial open check', async () => {
  await suggest()
  const checkOpen = pendingAnswers.checkAnswerMarketOpen
  const check = jest
    .spyOn(pendingAnswers, 'checkAnswerMarketOpen')
    .mockImplementationOnce(async (tx, contractId) => {
      await checkOpen(tx, contractId)
      await tx.one(
        'update contracts set close_time = clock_timestamp() where id = $1 returning id',
        [contractId]
      )
    })
  try {
    await expect(approve()).rejects.toMatchObject({ code: 409 })
    await expectMoney(475, 25, 100)
    expect(await query('select id from answers')).toHaveLength(2)
    expect(await query('select * from contract_liquidity')).toEqual([])
    expect(
      await query("select data->'totalLiquidity' as total from contracts")
    ).toEqual([{ total: 100 }])
    expect(broadcastPendingAnswersChanged).toHaveBeenCalledTimes(1)
  } finally {
    check.mockRestore()
  }
})

it('rolls back a submission if the market closes after the open check', async () => {
  // Close the market from inside the transaction, after the hold txn.
  await db.exec(`
    create function close_on_hold() returns trigger language plpgsql as $$
    begin
      update contracts set close_time = clock_timestamp() where id = new.to_id;
      return new;
    end$$;
    create trigger close_on_hold after insert on txns
      for each row when (new.category = 'ANSWER_HOLD') execute function close_on_hold();
  `)
  try {
    await expect(suggest()).rejects.toMatchObject({
      code: 403,
      message: 'Trading is closed',
    })
    await expectMoney(500, 0, 100, 0, 0)
    expect(await query('select id from pending_answers')).toEqual([])
  } finally {
    await db.exec(
      'drop trigger close_on_hold on txns; drop function close_on_hold()'
    )
  }
})

it('funds a cheaper current tier with the full M100 hold and no available balance', async () => {
  await db.exec(`update users set balance = 100, total_deposits = 100 where id = 'u';
    update contracts set data = data || '{"totalLiquidity":1000}'`)
  await suggest('Cherry', 100)
  await expect(suggest('CHERRY', 100)).rejects.toMatchObject({ code: 409 })
  await db.exec(`update contracts set data = data || '{"totalLiquidity":100}'`)
  await approve()
  expect(
    await query("select balance, total_deposits from users where id = 'u'")
  ).toEqual([{ balance: 0, total_deposits: 0 }])
  expect(
    await query('select pool_yes, pool_no from answers where index = 2')
  ).toEqual([{ pool_yes: 100, pool_no: 100 }])
  expect(
    await query("select data->'amount' as amount from contract_liquidity")
  ).toEqual([{ amount: 100 }])
})

it('does not refund an open market that closed and reopened before the sweep', async () => {
  await suggest()
  await db.exec('update contracts set close_time = now()')
  await expect(approve()).rejects.toMatchObject({ code: 403 })
  await db.exec('update contracts set close_time = null')
  await refundPendingAnswers()
  await expectMoney(475, 25, 100)
  await approve()
  await expectMoney(475, 0, 125)
})

it('holds through a trading halt and approves after review is turned off', async () => {
  await suggest()
  await db.exec('update system_trading_status set status = false')
  await expect(approve()).rejects.toMatchObject({ code: 403 })
  await expectMoney(475, 25, 100)
  await db.exec(`update system_trading_status set status = true;
    update contracts set data = data || '{"answersNeedApproval":false,"totalLiquidity":1000}';
    update users set balance = 0 where id = 'u'`)
  await approve()
  expect(await query("select balance from users where id = 'u'")).toEqual([
    { balance: 0 },
  ])
  expect(
    await query('select pool_yes, pool_no from answers where index = 2')
  ).toEqual([{ pool_yes: 25, pool_no: 25 }])
})

it.each([
  ['update contracts set close_time = now()', 'cancelled', 'market_closed'],
  ['update contracts set deleted = true', 'cancelled', 'market_deleted'],
  [
    'update contracts set resolution_time = now()',
    'cancelled',
    'market_resolved',
  ],
  ["update contracts set resolution = 'YES'", 'cancelled', 'market_resolved'],
  [
    `update pending_answers set created_time = now() - interval '30 days', expires_time = now() - interval '23 days'`,
    'expired',
    'expired',
  ],
])(
  'sweeps overdue holds exactly once after %s',
  async (sql, status, refund_reason) => {
    await suggest()
    await db.exec(sql)
    await expect(approve()).rejects.toMatchObject({
      code: status === 'expired' ? 409 : 403,
    })
    await db.exec('update system_trading_status set status = false')
    await refundPendingAnswers()
    await refundPendingAnswers()
    await expectMoney(500, 0, 100, 1)
    expect(
      await query('select status, refund_reason from pending_answers')
    ).toEqual([{ status, refund_reason }])
    expect(insertNotificationToSupabase).toHaveBeenCalledTimes(1)
    expect(insertNotificationToSupabase).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u',
        data: {
          pendingAnswer: { status, refundReason: refund_reason, amount: 25 },
        },
      }),
      expect.anything()
    )
    expect(broadcastUpdatedUser).toHaveBeenCalledTimes(1)
  }
)

it('skips a failed refund, rolls back its credit, then retries it on the next sweep', async () => {
  await suggest()
  await suggest('Pear', 25, 'other')
  await db.exec(`update contracts set close_time = now();
    alter table txns add constraint fail_one check (category <> 'ANSWER_REFUND' or to_id <> 'u')`)
  try {
    await refundPendingAnswers()
    expect(
      await query('select status from pending_answers order by id')
    ).toEqual([{ status: 'pending' }, { status: 'cancelled' }])
    expect(await query("select balance from users where id = 'u'")).toEqual([
      { balance: 475 },
    ])
  } finally {
    await db.exec('alter table txns drop constraint fail_one')
  }
  await refundPendingAnswers()
  expect(await query("select balance from users where id = 'u'")).toEqual([
    { balance: 500 },
  ])
})
