const quietLog = () =>
  Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  })
jest.mock('shared/monitoring/log', () => ({ log: quietLog() }))
jest.mock('shared/utils', () => ({
  log: quietLog(),
  contractColumnsToSelect: '*',
  getContract: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  SERIAL_MODE: {},
  pgp: {},
}))
jest.mock('shared/helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: (fn: () => unknown) => fn() },
}))
jest.mock('shared/helpers/user-contract-loans', () => ({
  getLoanTrackingRows: jest.fn(async () => []),
  upsertLoanTrackingQuery: jest.fn(() => 'select 1'),
}))
jest.mock('shared/helpers/user-contract-metrics', () => ({
  bulkUpdateContractMetricsQuery: jest.fn(() => 'select 1'),
  bulkUpdateUserMetricsWithNewBetsOnly: jest.fn(async () => []),
}))
jest.mock('shared/supabase/bets', () => ({
  bulkInsertBetsQuery: jest.fn(() => 'select 1'),
}))
jest.mock('shared/supabase/users', () => ({
  broadcastUserUpdates: jest.fn(),
  bulkIncrementBalancesQuery: jest.fn(() => 'select 1'),
}))
jest.mock('shared/supabase/utils', () => ({ getInsertQuery: jest.fn() }))
jest.mock('shared/txn/run-txn', () => ({ txnToRow: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewBets: jest.fn(),
  broadcastUpdatedMetrics: jest.fn(),
}))
jest.mock('api/redeem-shares', () => ({ redeemShares: jest.fn() }))
jest.mock('api/place-bet', () => ({}))

import { rebalancePosition } from 'api/rebalance-position'
import { BANNED_TRADING_USER_IDS } from 'common/envs/constants'
import { noFees } from 'common/fees'
import { bulkInsertBetsQuery } from 'shared/supabase/bets'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUserUpdates } from 'shared/supabase/users'
import { getContract } from 'shared/utils'
import { broadcastNewBets } from 'shared/websockets/helpers'

const TRADER = 'trader'
const MARKET = 'market'

// A sum-to-one market of three answers, open for another hour.
const marketData = (over: Record<string, unknown> = {}) => ({
  id: MARKET,
  slug: MARKET,
  creatorId: 'creator',
  mechanism: 'cpmm-multi-2',
  outcomeType: 'MULTIPLE_CHOICE',
  shouldAnswersSumToOne: true,
  visibility: 'public',
  collectedFees: noFees,
  isResolved: false,
  closeTime: Date.now() + 60 * 60 * 1000,
  answers: [],
  ...over,
})

type Scenario = {
  // The market as the handler reads it before the queue.
  before?: Record<string, unknown>
  // The market's row as each attempt reads it under the lock, one per
  // attempt (the last serves any further attempt). null: no such row.
  locked?: (Record<string, unknown> | null)[]
  token?: string
  uid?: string
  account?: Record<string, unknown>
  bans?: Record<string, unknown>[]
  tradingEnabled?: boolean
  resolvedAnswerIds?: string[]
  // An error for the first attempt's write, as Postgres would give it.
  firstWriteFails?: Error
}

// The rows the handler reads, and a record of what it then does.
const setUp = (scenario: Scenario = {}) => {
  const {
    before = {},
    locked = [{}],
    token = 'MANA',
    uid = TRADER,
    account = {},
    bans = [],
    tradingEnabled = true,
    resolvedAnswerIds = [],
    firstWriteFails,
  } = scenario
  jest
    .mocked(getContract)
    .mockResolvedValue({ ...marketData(before), token } as never)

  const order: string[] = []
  let attempt = 0
  const tx = {
    multi: jest.fn(async (query: string) => {
      if (/from contracts where id = \$1 for update/.test(query)) {
        order.push('lock')
        const row = locked[Math.min(attempt, locked.length - 1)]
        attempt++
        return [row ? [{ data: marketData(row), token }] : []]
      }
      if (/from user_contract_metrics/.test(query)) {
        order.push('read')
        return [
          // 10 YES in every answer: a complete set to redeem.
          ['a0', 'a1', 'a2'].map((answerId) => ({
            data: {
              userId: uid,
              contractId: MARKET,
              answerId,
              totalShares: { YES: 10, NO: 0 },
            },
            loan: 0,
            margin_loan: 0,
          })),
          ['a0', 'a1', 'a2'].map((id, index) => ({
            id,
            index,
            contract_id: MARKET,
            prob: 1 / 3,
            resolution: resolvedAnswerIds.includes(id) ? 'YES' : null,
          })),
          [
            {
              id: uid,
              username: uid,
              name: uid,
              balance: 100,
              cash_balance: 0,
              data: account,
            },
          ],
          bans,
          [{ status: tradingEnabled }],
        ]
      }
      order.push('write')
      if (firstWriteFails && attempt === 1) throw firstWriteFails
      return [[{ id: uid, balance: 110 }], [], [], []]
    }),
  }
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    tx: async (_opts: unknown, fn: (t: typeof tx) => Promise<unknown>) =>
      fn(tx),
  } as never)

  const rebalance = () =>
    rebalancePosition(
      { contractId: MARKET },
      { uid, creds: { kind: 'jwt', data: {} } } as never,
      {} as never
    )
  return { rebalance, order, tx }
}

const refusal = (status: number, message: RegExp) =>
  expect.objectContaining({
    code: status,
    message: expect.stringMatching(message),
  })

// Refused, with nothing written and nothing announced.
const expectRefused = async (
  scenario: Scenario,
  status: number,
  message: RegExp
) => {
  const { rebalance, order } = setUp(scenario)
  await expect(rebalance()).rejects.toEqual(refusal(status, message))
  expect(order).not.toContain('write')
  expect(broadcastNewBets).not.toHaveBeenCalled()
  expect(broadcastUserUpdates).not.toHaveBeenCalled()
}

beforeEach(() => jest.clearAllMocks())

describe('rebalance on an eligible market', () => {
  it('locks the market, reads the position and the account, then writes', async () => {
    const { rebalance, order } = setUp()
    await expect(rebalance()).resolves.toMatchObject({
      cashRedeemed: 10,
      minShares: 10,
      betCount: 3,
    })
    expect(order).toEqual(['lock', 'read', 'write'])
    expect(broadcastNewBets).toHaveBeenCalledTimes(1)
  })

  // A rebalance trades with nobody, and has been allowed on a closed market
  // since #4160 ("Works on closed markets until they resolve").
  it('still works on a market that has closed but not resolved', async () => {
    const closed = { closeTime: Date.now() - 60 * 1000 }
    const { rebalance, order } = setUp({ before: closed, locked: [closed] })
    await expect(rebalance()).resolves.toMatchObject({ cashRedeemed: 10 })
    expect(order).toEqual(['lock', 'read', 'write'])
  })

  it('gives every bet of one rebalance the same time', async () => {
    const { rebalance } = setUp()
    await rebalance()
    const bets = jest.mocked(bulkInsertBetsQuery).mock.calls[0][0]
    expect(bets).toHaveLength(3)
    expect(new Set(bets.map((b) => b.createdTime)).size).toBe(1)
  })
})

describe('rebalance checks the market again under the lock', () => {
  it('refuses a market resolved since the request was queued', () =>
    expectRefused({ locked: [{ isResolved: true }] }, 403, /resolved/))

  it('refuses a market deleted since', () =>
    expectRefused({ locked: [{ deleted: true }] }, 403, /deleted/))

  it('refuses a creator who has been blocked from betting on it since', () =>
    expectRefused(
      {
        uid: 'creator',
        locked: [{ creatorBannedFromBetting: true }],
      },
      403,
      /blocked yourself from betting/
    ))

  it('lets anyone else rebalance on a market whose creator is blocked', async () => {
    const { rebalance } = setUp({
      locked: [{ creatorBannedFromBetting: true }],
    })
    await expect(rebalance()).resolves.toMatchObject({ cashRedeemed: 10 })
  })

  it('refuses a market whose answers no longer need to sum to one', () =>
    expectRefused(
      { locked: [{ shouldAnswersSumToOne: false }] },
      400,
      /sum-to-one/
    ))

  it('answers 404 when the row is gone, not a crash', () =>
    expectRefused({ locked: [null] }, 404, /Contract not found/))

  it('refuses a market with an answer already resolved', () =>
    expectRefused(
      { resolvedAnswerIds: ['a1'] },
      403,
      /answer of this market is resolved/
    ))

  it('checks again on a second attempt, and announces nothing of the first', async () => {
    const serialization = Object.assign(new Error('could not serialize'), {
      code: '40001',
    })
    const { rebalance, order } = setUp({
      locked: [{}, { isResolved: true }],
      firstWriteFails: serialization,
    })
    await expect(rebalance()).rejects.toEqual(refusal(403, /resolved/))
    expect(order).toEqual(['lock', 'read', 'write', 'lock'])
    expect(broadcastNewBets).not.toHaveBeenCalled()
    expect(broadcastUserUpdates).not.toHaveBeenCalled()
  })
})

describe('rebalance makes the checks of the account that a sale makes', () => {
  it('refuses a trader banned from trading', () =>
    expectRefused(
      {
        bans: [
          {
            user_id: TRADER,
            ban_type: 'trading',
            reason: 'wash trading',
            ended_at: null,
            end_time: null,
          },
        ],
      },
      403,
      /banned from trading. Reason: wash trading/
    ))

  it('lets a trader rebalance whose only ban is on posting', async () => {
    const { rebalance } = setUp({
      bans: [
        {
          user_id: TRADER,
          ban_type: 'posting',
          reason: null,
          ended_at: null,
          end_time: null,
        },
      ],
    })
    await expect(rebalance()).resolves.toMatchObject({ cashRedeemed: 10 })
  })

  it('refuses a deleted account', () =>
    expectRefused({ account: { userDeleted: true } }, 403, /banned or deleted/))

  it('refuses an account on the banned traders list', async () => {
    // Nothing to check on an environment with nobody on the list.
    const [banned] = BANNED_TRADING_USER_IDS
    if (!banned) return
    await expectRefused({ uid: banned }, 403, /banned or deleted/)
  })

  it('refuses while trading in the market’s token is switched off', () =>
    expectRefused(
      { token: 'CASH', tradingEnabled: false },
      403,
      /Trading with CASH is currently disabled/
    ))
})
