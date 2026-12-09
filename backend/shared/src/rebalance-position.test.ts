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
import {
  broadcastNewBets,
  broadcastUpdatedMetrics,
} from 'shared/websockets/helpers'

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
  // null: the token has no row in system_trading_status.
  tradingEnabled?: boolean | null
  resolvedAnswerIds?: string[]
  // Answers with a resolution time and no resolution.
  stampedAnswerIds?: string[]
  // An error for the first attempt's commit, as Postgres would give it.
  firstCommitFails?: Error
}

// What one attempt does that gets as far as committing.
const ATTEMPT = ['lock', 'read', 'bans', 'write', 'commit']
// The balance, the position and the bets, each announced once.
const ANNOUNCED = ['announce balance', 'announce position', 'announce bets']
// How far a refused attempt got: the market's row read under the lock, or
// the account's rows after it.
const REACHED = { market: ['lock'], account: ['lock', 'read', 'bans'] }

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
    stampedAnswerIds = [],
    firstCommitFails,
  } = scenario
  jest
    .mocked(getContract)
    .mockResolvedValue({ ...marketData(before), token } as never)

  const order: string[] = []
  jest
    .mocked(broadcastUserUpdates)
    .mockImplementation(() => void order.push('announce balance'))
  jest
    .mocked(broadcastUpdatedMetrics)
    .mockImplementation(() => void order.push('announce position'))
  jest
    .mocked(broadcastNewBets)
    .mockImplementation(() => void order.push('announce bets'))
  let attempt = 0
  let commits = 0
  const tx = {
    // The shared loader of a user's active bans, given this transaction.
    manyOrNone: jest.fn(async (query: string, values: unknown[]) => {
      if (!/from user_bans/i.test(query) || values[0] !== uid)
        throw new Error(`Unexpected query: ${query}`)
      order.push('bans')
      return bans
    }),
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
            resolution_time: stampedAnswerIds.includes(id)
              ? '2026-11-01T00:00:00.000Z'
              : null,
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
          tradingEnabled === null ? [] : [{ status: tradingEnabled }],
        ]
      }
      order.push('write')
      return [[{ id: uid, balance: 110 }], [], [], []]
    }),
  }
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    // As Postgres can: everything in the transaction succeeds, and the commit
    // is what fails.
    tx: async (_opts: unknown, fn: (t: typeof tx) => Promise<unknown>) => {
      const result = await fn(tx)
      order.push('commit')
      if (firstCommitFails && commits++ === 0) throw firstCommitFails
      return result
    },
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

// Refused on the rows read under the lock (so not by the checks before the
// queue, which see the market as it was), with nothing written and nothing
// announced.
const expectRefused = async (
  scenario: Scenario,
  status: number,
  message: RegExp,
  reached: string[] = REACHED.market
) => {
  const { rebalance, order } = setUp(scenario)
  await expect(rebalance()).rejects.toEqual(refusal(status, message))
  expect(order).toEqual(reached)
}

beforeEach(() => jest.clearAllMocks())

describe('rebalance on an eligible market', () => {
  it.each(['cpmm-multi-1', 'cpmm-multi-2'])(
    'locks the market, reads the position and the account, then writes (%s)',
    async (mechanism) => {
      const { rebalance, order } = setUp({
        before: { mechanism },
        locked: [{ mechanism }],
      })
      await expect(rebalance()).resolves.toMatchObject({
        cashRedeemed: 10,
        minShares: 10,
        betCount: 3,
      })
      expect(order).toEqual([...ATTEMPT, ...ANNOUNCED])
    }
  )

  // A rebalance trades with nobody, and has been allowed on a closed market
  // since #4160 ("Works on closed markets until they resolve").
  it('still works on a market that has closed but not resolved', async () => {
    const closed = { closeTime: Date.now() - 60 * 1000 }
    const { rebalance, order } = setUp({ before: closed, locked: [closed] })
    await expect(rebalance()).resolves.toMatchObject({ cashRedeemed: 10 })
    expect(order).toEqual([...ATTEMPT, ...ANNOUNCED])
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
      /blocked yourself from betting/,
      REACHED.account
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

  // The stored row is JSON: a flag that is not true itself does not count.
  it('refuses a market whose sum-to-one flag is not the value true', () =>
    expectRefused(
      { locked: [{ shouldAnswersSumToOne: 'false' }] },
      400,
      /sum-to-one/
    ))

  // Only the mechanism differs from the market the request was queued for:
  // the row still says its answers sum to one, and still has them.
  it('refuses a market that is no longer a multiple choice one', () =>
    expectRefused({ locked: [{ mechanism: 'cpmm-1' }] }, 400, /sum-to-one/))

  it('answers 404 when the row is gone, not a crash', () =>
    expectRefused({ locked: [null] }, 404, /Contract not found/))

  it('refuses a market with an answer already resolved', () =>
    expectRefused(
      { resolvedAnswerIds: ['a1'] },
      403,
      /answer of this market is resolved/,
      REACHED.account
    ))

  it('refuses a market with an answer that has a resolution time and no resolution', () =>
    expectRefused(
      { stampedAnswerIds: ['a1'] },
      403,
      /answer of this market is resolved/,
      REACHED.account
    ))
})

describe('rebalance when the first attempt fails to commit', () => {
  const serialization = () =>
    Object.assign(new Error('could not serialize'), { code: '40001' })

  it('checks again on the second attempt, and announces nothing of the first', async () => {
    const { rebalance, order } = setUp({
      locked: [{}, { isResolved: true }],
      firstCommitFails: serialization(),
    })
    await expect(rebalance()).rejects.toEqual(refusal(403, /resolved/))
    expect(order).toEqual([...ATTEMPT, 'lock'])
  })

  it('announces once, after the attempt that commits', async () => {
    const { rebalance, order } = setUp({ firstCommitFails: serialization() })
    await expect(rebalance()).resolves.toMatchObject({ cashRedeemed: 10 })
    expect(order).toEqual([...ATTEMPT, ...ATTEMPT, ...ANNOUNCED])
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
      /banned from trading. Reason: wash trading/,
      REACHED.account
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
    expectRefused(
      { account: { userDeleted: true } },
      403,
      /banned or deleted/,
      REACHED.account
    ))

  it('refuses an account on the banned traders list', async () => {
    // Nothing to check on an environment with nobody on the list.
    const [banned] = BANNED_TRADING_USER_IDS
    if (!banned) return
    await expectRefused(
      { uid: banned },
      403,
      /banned or deleted/,
      REACHED.account
    )
  })

  it('refuses while trading in the market’s token is switched off', () =>
    expectRefused(
      { token: 'CASH', tradingEnabled: false },
      403,
      /Trading with CASH is currently disabled/,
      REACHED.account
    ))

  it('refuses, the same way, a token with no trading status at all', () =>
    expectRefused(
      { token: 'CASH', tradingEnabled: null },
      403,
      /Trading with CASH is currently disabled/,
      REACHED.account
    ))
})
