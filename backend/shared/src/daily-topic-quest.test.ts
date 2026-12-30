import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'

import { Bet } from 'common/bet'
import { Contract } from 'common/contract'
import { topicRotation } from 'common/daily-topic'
import { getPacificDayPeriod, QUEST_DETAILS } from 'common/quest'
import { User } from 'common/user'
import { awardQuestBonus } from './complete-quest-internal'
import {
  completeDailyTopicQuest,
  getDailyTopicStatus,
  isOpenTopicMarket,
  selectDailyTopic,
} from './daily-topic-quest'
import { createSupabaseDirectClient } from './supabase/init'
import { runTxnOutsideBetQueue } from './txn/run-txn'
import { getUser } from './utils'

jest.mock('common/quest', () => ({
  ...jest.requireActual('common/quest'),
  DAILY_TOPIC_QUEST_ENABLED: true,
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  log: { error: jest.fn() },
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/entitlements', () => ({
  getActiveSupporterEntitlements: async () => [],
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/create-notification', () => ({
  createQuestPayoutNotification: jest.fn(async () => undefined),
}))

const pgp = pgPromise()
let db: PGlite
const client = (conn: Pick<PGlite, 'query'>) => {
  const rows = async (sql: string, params?: unknown) =>
    (await conn.query(pgp.as.format(sql, params))).rows
  const first = async (sql: string, params?: unknown) =>
    (await rows(sql, params))[0] ?? null
  return {
    oneOrNone: first,
    one: first,
    none: rows,
    map: async (sql: string, params: unknown, fn: (row: unknown) => unknown) =>
      (await rows(sql, params)).map(fn),
    tx: (fn: (tx: unknown) => Promise<unknown>) =>
      db.transaction((tx) => fn(client(tx))),
  }
}
const user = { id: 'human', bonusEligibility: 'verified' } as User
const market = {
  id: '1',
  visibility: 'public',
  token: 'MANA',
  mechanism: 'cpmm-1',
} as Contract
const day = getPacificDayPeriod()
const nextDay = day.periodEnd
const buy = {
  id: 'buy',
  contractId: '1',
  userId: user.id,
  amount: 10,
  shares: 17,
  createdTime: day.periodStart + 1,
} as Bet

beforeAll(async () => {
  db = new PGlite()
  await db.exec(
    readFileSync(
      resolve(
        __dirname,
        '../../supabase/migrations/2026121601_daily_topic_quest.sql'
      ),
      'utf8'
    )
  )
  await db.exec(`
    create table users (id text primary key);
    insert into users values ('human');
    create table groups (id text primary key, slug text unique);
    create table contracts (id text primary key, visibility text default 'public',
      token text default 'MANA', mechanism text default 'cpmm-multi-2',
      deleted boolean default false, resolution text, close_time timestamptz,
      unique_bettor_count int default 1);
    create table group_contracts (group_id text,contract_id text,primary key(group_id,contract_id));
    create table txns (to_id text,category text,created_time timestamptz default now(),data jsonb);
    create function millis_to_ts(bigint) returns timestamptz as
      'select to_timestamp($1 / 1000.0)' language sql;
    insert into contracts (id) select generate_series(1,15)::text;
    update contracts set deleted=true where id='11';
    update contracts set visibility='unlisted' where id='12';
    update contracts set close_time=now() where id='13';
    update contracts set resolution='NO' where id='14';
    update contracts set unique_bettor_count=0 where id='15';
  `)
  const [_, thin, active] = topicRotation(day.periodStart)
  await db.query("insert into groups values ('thin',$1),('active',$2)", [
    thin.slug,
    active.slug,
  ])
  await db.exec(`
    insert into group_contracts select 'thin',id from contracts where id <> '10';
    insert into group_contracts select 'active',id from contracts where id <> '11';
  `)
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client(db) as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
}, 30000)
afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  jest.clearAllMocks()
  jest.mocked(getUser).mockResolvedValue(user)
  jest
    .mocked(runTxnOutsideBetQueue)
    .mockResolvedValue({ id: 'credit' } as Awaited<
      ReturnType<typeof runTxnOutsideBetQueue>
    >)
  await db.exec('truncate daily_topic_claims')
})

it('skips missing and thin groups, pins the winner and freezes empty days', async () => {
  const pg = createSupabaseDirectClient()
  expect((await selectDailyTopic(pg, day.periodStart)).group_id).toBe('active')
  await db.exec("update contracts set unique_bettor_count=0 where id='10'")
  expect((await selectDailyTopic(pg, day.periodStart)).group_id).toBe('active')
  expect(
    (await selectDailyTopic(pg, day.periodStart - 86400000)).slug
  ).toBeNull()
  await db.exec("update contracts set unique_bettor_count=1 where id='10'")
  expect(
    (await selectDailyTopic(pg, day.periodStart - 86400000)).slug
  ).toBeNull()
})

it('requires a direct tag and a public, open mana market at execution', async () => {
  const untagged = { ...market, id: '11' }
  await completeDailyTopicQuest(untagged, user, [{ ...buy, contractId: '11' }])
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
  expect(
    isOpenTopicMarket(
      { ...market, closeTime: buy.createdTime },
      buy.createdTime
    )
  ).toBe(false)
  expect(
    isOpenTopicMarket(
      { ...market, closeTime: buy.createdTime + 1 },
      buy.createdTime
    )
  ).toBe(true)
  expect(isOpenTopicMarket({ ...market, deleted: true }, buy.createdTime)).toBe(
    false
  )
  expect(
    isOpenTopicMarket({ ...market, isResolved: true }, buy.createdTime)
  ).toBe(false)
  expect(
    isOpenTopicMarket({ ...market, visibility: 'unlisted' }, buy.createdTime)
  ).toBe(false)
})

it('credits one flat reward for concurrent executions and retries, then pays again after Pacific midnight', async () => {
  const trade = () => completeDailyTopicQuest(market, user, [buy])
  await Promise.all([trade(), trade()])
  await trade()
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
  expect(runTxnOutsideBetQueue).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      toId: user.id,
      amount: QUEST_DETAILS.DAILY_TOPIC.rewardAmount,
      category: 'QUEST_REWARD',
      data: expect.objectContaining({
        questType: 'DAILY_TOPIC',
        periodStart: day.periodStart,
      }),
    })
  )
  expect(await getDailyTopicStatus(user.id)).toMatchObject({ complete: true })
  await completeDailyTopicQuest(market, user, [
    { ...buy, createdTime: nextDay },
  ])
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(2)
})

it('rolls back the claim on failed credit and can retry the same purchase', async () => {
  jest
    .mocked(runTxnOutsideBetQueue)
    .mockRejectedValueOnce(new Error('failed credit'))
  await completeDailyTopicQuest(market, user, [buy])
  expect(await getDailyTopicStatus(user.id)).toMatchObject({ complete: false })
  await completeDailyTopicQuest(market, user, [buy])
  expect(await getDailyTopicStatus(user.id)).toMatchObject({ complete: true })
})

it('checks account standing again under the payout lock', async () => {
  for (const changes of [
    { isBot: true },
    { userDeleted: true },
    { bonusEligibility: 'requires_verification' },
    { bonusEligibility: 'ineligible' },
  ] as const) {
    jest.mocked(getUser).mockResolvedValue({ ...user, ...changes })
    await completeDailyTopicQuest(market, user, [buy])
    expect(await getDailyTopicStatus(user.id)).toBeNull()
  }
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it('ignores unfilled orders and other users’ fills even for an eligible taker', async () => {
  await completeDailyTopicQuest(market, user, [
    { ...buy, amount: 0, shares: 0 },
    { ...buy, userId: 'resting-maker' },
  ])
  await completeDailyTopicQuest(market, user, [{ ...buy, isApi: true }])
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
  expect(await getDailyTopicStatus(user.id)).toMatchObject({ complete: false })
})

it('does not read or pay a disabled quest even before its migration', async () => {
  const quests = jest.requireMock<{ DAILY_TOPIC_QUEST_ENABLED: boolean }>(
    'common/quest'
  )
  quests.DAILY_TOPIC_QUEST_ENABLED = false
  jest.mocked(createSupabaseDirectClient).mockClear()
  try {
    expect(await getDailyTopicStatus(user.id)).toBeNull()
    await completeDailyTopicQuest(market, user, [buy])
    expect(await awardQuestBonus(user, 'DAILY_TOPIC', day)).toBeNull()
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  } finally {
    quests.DAILY_TOPIC_QUEST_ENABLED = true
  }
})
