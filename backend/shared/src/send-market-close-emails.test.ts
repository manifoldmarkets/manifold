// The hourly market-close reminder against real SQL: which markets it loads,
// and who hears about them.
const mockDb: { pg?: unknown } = {}
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => mockDb.pg,
}))
jest.mock('shared/utils', () => ({
  isProd: () => true,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  getUserAndPrivateUserOrThrow: jest.fn(async (id: string) => {
    if (id === 'gone') throw new Error('User or private user not found.')
    return { user: { id }, privateUser: { id } }
  }),
}))
jest.mock('shared/create-notification', () => ({
  createMarketClosedNotification: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))

import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import type { Contract } from 'common/contract'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { sendMarketCloseEmails } from 'scheduler/jobs/send-market-close-emails'
import { createMarketClosedNotification } from 'shared/create-notification'
import { updateContract } from 'shared/supabase/contracts'
import { log } from 'shared/utils'

const { as } = pgPromise()
const db = new PGlite()
let loaded: string[] = []

const addMarket = (
  id: string,
  closedAgo: number,
  closeEmailsSent?: number,
  props: { creatorId?: string; resolved?: boolean; deleted?: boolean } = {}
) => {
  const { creatorId = 'ann', resolved = false, deleted = false } = props
  const closeTime = Date.now() - closedAgo
  return db.query(
    `insert into contracts values
      ($1, $2, 'BINARY', to_timestamp($3::float8 / 1000),
       case when $4 then now() end, $5, $6)`,
    [
      id,
      creatorId,
      closeTime,
      resolved,
      deleted,
      { id, creatorId, closeTime, closeEmailsSent },
    ]
  )
}

beforeAll(async () => {
  await db.exec(`
    create table contracts (
      id text, creator_id text, outcome_type text, close_time timestamptz,
      resolution_time timestamptz, deleted boolean, data jsonb
    )`)
  mockDb.pg = {
    map: async (
      sql: string,
      values: unknown[],
      convert: (row: unknown) => Contract
    ) => {
      const { rows } = await db.query(as.format(sql, values))
      const contracts = rows.map(convert)
      loaded = contracts.map((c) => c.id).sort()
      return contracts
    },
    tx: async (run: (tx: unknown) => Promise<void>) => run({}),
  }
}, 30_000)
beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec('delete from contracts')
})
afterAll(() => db.close())

// The count each reminded market is left with.
const reminded = () =>
  Object.fromEntries(
    jest
      .mocked(updateContract)
      .mock.calls.map(([, id, { closeEmailsSent }]) => [id, closeEmailsSent])
  )

it('loads only the markets that are due a reminder', async () => {
  await addMarket('just-closed', HOUR_MS)
  await addMarket('second-due', 5 * DAY_MS + HOUR_MS, 1)
  await addMarket('missed-two', 11 * DAY_MS, 0)
  // Up to date
  await addMarket('first-sent', HOUR_MS, 1)
  await addMarket('second-in-an-hour', 5 * DAY_MS - HOUR_MS, 1)
  await addMarket('years-old', 1000 * DAY_MS + HOUR_MS, 201)
  // Not waiting for anyone
  await addMarket('open', -HOUR_MS)
  await addMarket('resolved', HOUR_MS, 0, { resolved: true })
  await addMarket('deleted', HOUR_MS, 0, { deleted: true })

  await sendMarketCloseEmails()

  expect(reminded()).toEqual({
    'just-closed': 1,
    'second-due': 2,
    'missed-two': 3,
  })
  expect(loaded).toEqual(['just-closed', 'missed-two', 'second-due'])
})

it('goes on to the next market when a creator is missing', async () => {
  await addMarket('orphan', HOUR_MS, 0, { creatorId: 'gone' })
  await addMarket('fine', HOUR_MS)

  await sendMarketCloseEmails()

  expect(reminded()).toEqual({ fine: 1 })
  expect(createMarketClosedNotification).toHaveBeenCalledTimes(1)
  expect(log.error).toHaveBeenCalledTimes(1)
  expect(jest.mocked(log.error).mock.calls[0][1]).toMatchObject({
    contractId: 'orphan',
  })
})
