import { PerpContract } from 'common/contract'
import { PerpPosition } from 'common/perps/position'
import { OracleFeedHealth } from 'common/perps/oracle-health'
import { DAY_MS, HOUR_MS, MINUTE_MS } from 'common/util/time'
import { SupabaseTransaction } from '../supabase/init'
import { runTransactionWithRetries } from '../transact-with-retries'
import {
  runFunding,
  runOracleUpdate,
  openOrAddPosition,
  applyOracleUpdate,
} from './engine'
import { getPerpOracleFreshness } from 'common/perps/oracle'
import { liquidationPrice } from 'common/perps/amm'
import { runTxnOutsideBetQueue } from '../txn/run-txn'
import * as queries from './queries'
import * as metrics from '../helpers/user-contract-metrics'

jest.mock('../txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('../transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('../utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))

const now = 1_800_000_000_000
const health: OracleFeedHealth = {
  checkedAt: now,
  status: 'available',
  expiresAt: now + 5 * MINUTE_MS,
}

const database = (
  overrides: Partial<PerpContract> = {},
  positions: PerpPosition[] = []
) => {
  const contract = {
    id: 'h100',
    slug: 'h100',
    mechanism: 'perp',
    isResolved: false,
    oracleFeedId: 'mnx-h100-mark',
    oraclePrice: 3,
    oraclePriceTime: now - HOUR_MS,
    oracleFeedHealth: health,
    maxOraclePriceAgeMs: DAY_MS,
    createdTime: now,
    fundingPeriodMs: HOUR_MS,
    fundingSensitivity: 1,
    maxFundingRate: 0.0001,
    poolLong: 25000,
    poolShort: 25000,
    ...overrides,
  }
  const one = jest.fn(async (sql: string) => {
    if (!sql.includes('from txns')) return {}
    const paid = jest
      .mocked(runTxnOutsideBetQueue)
      .mock.calls.reduce((sum, [, txn]) => sum + txn.amount, 0)
    return { balance: 50000 - paid }
  })
  const fundingRead = jest.fn(async () => null)
  const oneOrNone = jest.fn(async (sql: string) => {
    if (sql.includes('from perp_orders')) return null
    if (sql.includes('contract_perp_funding_events')) return fundingRead()
    if (sql.includes('system_trading_status')) return { status: true }
    if (sql.includes('from users'))
      return { id: 'user', balance: 10000, data: {} }
    return { data: contract, token: 'MANA' }
  })
  const writes = jest.fn()
  const tx = {
    one,
    oneOrNone,
    any: jest.fn(async (sql: string) =>
      sql.includes('from contract_perp_events')
        ? []
        : positions.map((p) => ({
            contract_id: p.contractId,
            user_id: p.userId,
            direction: p.direction,
            size: p.size,
            cost_basis: p.costBasis,
            original_cost_basis: p.originalCostBasis,
            taker_fee_cost_basis: p.takerFeeCostBasis ?? 0,
            entry_price: p.entryPrice,
            leverage: p.leverage,
            liquidation_price: p.liquidationPrice,
            opened_time: new Date(p.openedTime),
            updated_time: new Date(p.updatedTime),
          }))
    ),
    manyOrNone: jest.fn(async () => []),
    multi: writes,
    none: writes,
  }
  jest
    .mocked(runTransactionWithRetries)
    .mockImplementation(async (run) =>
      run(tx as unknown as SupabaseTransaction)
    )
  return { contract, one, oneOrNone, fundingRead, writes }
}

beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now))
afterEach(() => {
  jest.restoreAllMocks()
  jest.clearAllMocks()
})

it.each([
  ['frozen', { ...health, status: 'unavailable' as const, reason: 'Frozen' }],
  ['stopped collector', { ...health, checkedAt: now - 6 * MINUTE_MS }],
  ['expired source', { ...health, expiresAt: now - 1 }],
])(
  'skips funding before any funding queries or writes: %s',
  async (_name, oracleFeedHealth) => {
    const db = database({ oracleFeedHealth })
    // An old scheduler timestamp cannot make a stopped collector appear fresh.
    expect(await runFunding('h100', now - 10 * MINUTE_MS)).toBeNull()
    expect(db.one.mock.calls[0][0]).toContain('pg_advisory_xact_lock')
    expect(db.oneOrNone).toHaveBeenCalledTimes(1)
    expect(db.fundingRead).not.toHaveBeenCalled()
    expect(db.writes).not.toHaveBeenCalled()
  }
)

it.each([
  ['healthy H100', {}],
  [
    'existing provider',
    { oracleFeedId: 'btc-usd', oracleFeedHealth: undefined },
  ],
])(
  'continues to the ordinary funding cadence gate for %s',
  async (_name, overrides) => {
    const db = database(overrides)
    expect(await runFunding('h100', now)).toBeNull() // first period is not due
    expect(db.fundingRead).toHaveBeenCalledTimes(1)
    expect(db.writes).not.toHaveBeenCalled()
  }
)

it('resumes the funding cadence after health recovers at the same price timestamp', async () => {
  const db = database({
    oracleFeedHealth: { ...health, status: 'unavailable' },
  })
  expect(await runFunding('h100', now)).toBeNull()
  expect(db.fundingRead).not.toHaveBeenCalled()
  db.contract.oracleFeedHealth = health
  expect(await runFunding('h100', now)).toBeNull()
  expect(db.fundingRead).toHaveBeenCalledTimes(1)
})

it('executes one funding period after recovery, without back-charging missed periods', async () => {
  const db = database({
    createdTime: now - 10 * HOUR_MS,
    oracleFeedHealth: { ...health, status: 'unavailable' },
  })
  expect(await runFunding('h100', now)).toBeNull()
  db.contract.oracleFeedHealth = health
  const result = await runFunding('h100', now)
  expect(result?.fundingEvent.ts).toBe(now)
  expect(db.writes).toHaveBeenCalledTimes(1)
  expect(db.writes.mock.calls[0][0]).toContain('contract_perp_funding_events')
})

it('commits healthy price and health in one engine write, leaving the previous mark executable until commit', async () => {
  const db = database({
    oraclePriceTime: now - 2000,
    oracleFeedHealth: { ...health, checkedAt: now - 2000 },
  })
  expect(getPerpOracleFreshness(db.contract, now).status).toBe('fresh')
  const result = await runOracleUpdate('h100', 3.1, now, now, undefined, health)
  const mutations = db.one.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => sql.includes('update contracts'))
  expect(mutations).toHaveLength(1)
  expect(mutations[0]).toContain('oraclePrice')
  expect(mutations[0]).toContain('oracleFeedHealth')
  expect(result?.oracleFeedHealth).toEqual(health)
})

const liquidatable: PerpPosition = {
  contractId: 'h100',
  userId: 'user',
  direction: 'long',
  size: 10000,
  costBasis: 1000,
  originalCostBasis: 1000,
  takerFeeCostBasis: 0,
  entryPrice: 4,
  leverage: 10,
  liquidationPrice: 3.6,
  openedTime: now - HOUR_MS,
  updatedTime: now - HOUR_MS,
}

it('recovers at an unchanged price without replaying a liquidatable position', async () => {
  const db = database(
    {
      oraclePriceTime: now,
      oracleSourceTime: now,
      oracleFeedHealth: { checkedAt: now - 2000, status: 'unavailable' },
    },
    [liquidatable]
  )
  // Prove the fixture would detect accidentally entering the liquidation path.
  expect(
    applyOracleUpdate(
      db.contract as PerpContract,
      {
        pool: { L: 25000, S: 25000 },
        positions: [liquidatable],
      },
      3,
      now,
      now
    ).liquidated
  ).toHaveLength(1)
  const result = await runOracleUpdate('h100', 3, now, now, undefined, health)
  expect(result?.liquidated).toEqual([])
  expect(result?.oracleFeedHealth).toEqual(health)
  const updates = db.one.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => sql.includes('update contracts'))
  expect(updates).toHaveLength(1)
  expect(updates[0]).toContain('oracleFeedHealth')
  expect(updates[0]).not.toMatch(/oraclePrice|poolLong|poolShort/)
  expect(db.writes).not.toHaveBeenCalled()
})

it('carries health through a liquidating multi-statement transaction', async () => {
  const db = database(
    {
      oraclePrice: 4,
      oraclePriceTime: now - 2000,
      oracleFeedHealth: { ...health, checkedAt: now - 2000 },
    },
    [liquidatable]
  )
  const result = await runOracleUpdate('h100', 3, now, now, undefined, health)
  expect(result?.liquidated).toHaveLength(1)
  expect(result?.oracleFeedHealth).toEqual(health)
  expect(db.writes).toHaveBeenCalledTimes(1)
  expect(db.writes.mock.calls[0][0]).toContain('oracleFeedHealth')
  expect(db.writes.mock.calls[0][0]).toContain('oraclePrice')
})

it('preserves health on a solvency halt without committing corrupt positions', async () => {
  const db = database(
    {
      oraclePriceTime: now - 2000,
      oracleFeedHealth: { ...health, checkedAt: now - 2000 },
    },
    [{ ...liquidatable, size: NaN }]
  )
  const result = await runOracleUpdate('h100', 3, now, now, undefined, health)
  expect(result?.solvencyHalt).toBeDefined()
  expect(result?.oracleFeedHealth).toEqual(health)
  const updates = db.one.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => sql.includes('update contracts'))
  expect(updates).toHaveLength(1)
  expect(updates[0]).toContain('oracleFeedHealth')
  expect(updates[0]).toContain('solvencyHaltTime')
  expect(db.writes).not.toHaveBeenCalled()
})

it('rejects an hourly price apply without fresh provider health under the lock', async () => {
  const db = database({ oracleFeedHealth: { ...health, expiresAt: now - 1 } }, [
    liquidatable,
  ])
  expect(await runOracleUpdate('h100', 3, now, now)).toBeNull()
  expect(db.one).toHaveBeenCalledTimes(1)
  expect(db.writes).not.toHaveBeenCalled()
})

it('does not let a delayed available observation clear a newer freeze', async () => {
  const db = database({
    oracleFeedHealth: { checkedAt: now + 1, status: 'unavailable' },
  })
  expect(
    await runOracleUpdate('h100', 3.1, now, now, undefined, health)
  ).toBeNull()
  expect(db.one).toHaveBeenCalledTimes(1) // lock only
})

it('the trading engine refuses a frozen provider before balance or position writes', async () => {
  const db = database({
    oracleFeedHealth: { ...health, status: 'unavailable', reason: 'Frozen' },
  })
  await expect(
    openOrAddPosition('h100', 'user', 'long', 100, 2, 'abcdefghij')
  ).rejects.toThrow(/oracle.*unavailable/i)
  expect(db.writes).not.toHaveBeenCalled()
})

const fundingRow = (
  userId: string,
  direction: PerpPosition['direction'],
  size: number,
  costBasis: number,
  entryPrice: number
): PerpPosition => ({
  ...liquidatable,
  userId,
  direction,
  size,
  costBasis,
  originalCostBasis: costBasis,
  takerFeeCostBasis: 0.5,
  entryPrice,
  leverage: size / costBasis,
  liquidationPrice: liquidationPrice(direction, entryPrice, size / costBasis),
})

const fundingMarket = {
  createdTime: now - HOUR_MS,
  oraclePrice: 120,
  maxFundingRate: 0.02,
  // The persisted aggregates deliberately point in the wrong direction.
  openInterestLong: 1,
  openInterestShort: 1000,
  openUnitsLong: 1,
  openUnitsShort: 1000,
}

it('prices notional funding from locked units and persists charges, liquidation and a single net close payout', async () => {
  const positions = [
    fundingRow('close', 'long', 1000, 10, 100),
    fundingRow('loss', 'long', 1250, 55, 125),
    fundingRow('stay', 'long', 1200, 100, 120),
    fundingRow('receiver', 'short', 1800, 1800, 120),
  ]
  const db = database({ ...fundingMarket, fundingBasis: 'notional' }, positions)
  const insert = jest.spyOn(queries, 'insertPerpEventsQuery')
  const patch = jest.spyOn(queries, 'mergeContractDataQuery')
  const deletes = jest.spyOn(queries, 'deletePositionsQuery')
  const upserts = jest.spyOn(queries, 'upsertPositionsQuery')
  const rebuilt = jest.spyOn(metrics, 'bulkUpdateContractMetricsQuery')
  const result = await runFunding('h100', now)
  // Thirty long units against fifteen short units give 1%. Entry interest
  // would give a different rate even if the cached totals were up to date.
  expect(result?.fundingEvent).toMatchObject({
    fundingRate: 0.01,
    poolLongBefore: 25000,
    poolShortBefore: 25000,
    poolLongAfter: 24973,
    // All 29 collected reach the pool. It pays 200 of price profit and
    // owes 18 more to the receiver, leaving 11 more in surplus.
    poolShortAfter: 25000 + 29 - 200,
    numLiquidations: 1,
    adlFactorLong: 1,
    adlFactorShort: 1,
  })
  expect(result?.fundingCloses).toEqual([
    { position: positions[0], charge: 12, payout: 198 },
  ])
  expect(result?.fundingLiquidations).toMatchObject([
    { userId: 'loss', costBasis: 50, size: 1250 },
  ])
  const [events] = insert.mock.calls[0]
  expect(events).toHaveLength(5)
  expect(events.filter((e) => e.userId === 'close')).toMatchObject([
    {
      eventType: 'close',
      sizeDelta: -1000,
      costBasisDelta: -10,
      originalCostBasisDelta: -10,
      leverage: 0,
      data: {
        reason: 'funding',
        fundingCharge: 12,
        payout: 198,
        pnl: 187.5,
        pricePnl: 200,
        entryPrice: 100,
        closePrice: 120,
        originalCostBasis: 10,
        takerFeeCostBasis: 0.5,
        fraction: 1,
        remainingSize: 0,
      },
    },
  ])
  expect(events.filter((e) => e.userId === 'loss')).toMatchObject([
    {
      eventType: 'funding',
      sizeDelta: 0,
      costBasisDelta: -5,
      originalCostBasisDelta: 0,
      leverage: 25,
      data: { basis: 'notional', fundingRate: 0.01, notional: 1200, charge: 5 },
    },
    {
      eventType: 'liquidation',
      sizeDelta: -1250,
      costBasisDelta: -50,
      originalCostBasisDelta: -55,
      leverage: 0,
      data: {
        reason: 'funding',
        payout: 0,
        pnl: -55.5,
        entryPrice: 125,
        liquidationPrice: 120,
      },
    },
  ])
  expect(events.find((e) => e.userId === 'stay')).toMatchObject({
    eventType: 'funding',
    sizeDelta: 0,
    costBasisDelta: -12,
    originalCostBasisDelta: 0,
    leverage: 1200 / 88,
    data: { basis: 'notional', fundingRate: 0.01, notional: 1200, charge: 12 },
  })
  expect(events.find((e) => e.userId === 'receiver')).toMatchObject({
    eventType: 'funding',
    sizeDelta: 0,
    costBasisDelta: 18,
    originalCostBasisDelta: 0,
    leverage: 1800 / 1818,
    data: { basis: 'notional', fundingRate: 0.01, notional: 1800, credit: 18 },
  })
  const [, receiver] = upserts.mock.calls[0][0]
  const surplusBefore = 25000 - 1800 - 200
  expect(result?.fundingEvent.poolShortAfter).toBe(
    receiver.costBasis + surplusBefore + 11
  )
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
  expect(runTxnOutsideBetQueue).toHaveBeenCalledWith(
    expect.anything(),
    {
      category: 'PERP_CLOSE_PAYOUT',
      fromId: 'h100',
      fromType: 'CONTRACT',
      toId: 'close',
      toType: 'USER',
      amount: 198,
      token: 'M$',
      data: {
        direction: 'long',
        reason: 'funding',
        pnl: 187.5,
        entryPrice: 100,
        closePrice: 120,
      },
    },
    true
  )
  expect(
    db.one.mock.calls.filter(([sql]) => sql.includes('from txns'))
  ).toHaveLength(2)
  expect(patch.mock.calls[0][1]).toEqual({
    poolLong: 24973,
    poolShort: 24829,
    lastFundingTime: now,
    // The funding liquidation and close removed positions.
    lastUpdatedTime: now,
    fundingRate: 0.01,
    openInterestLong: 1200,
    openInterestShort: 1800,
    openUnitsLong: 10,
    openUnitsShort: 15,
  })
  expect(deletes.mock.calls[0][1].map((p) => p.userId).sort()).toEqual([
    'close',
    'loss',
  ])
  expect(upserts.mock.calls[0][0]).toMatchObject([
    { userId: 'stay', size: 1200, costBasis: 88 },
    { userId: 'receiver', size: 1800, costBasis: 1818 },
  ])
  expect(rebuilt.mock.calls[0][0]).toMatchObject([
    { userId: 'close', lastBetTime: 0, hasShares: false, totalAmountSold: 198 },
    { userId: 'loss', lastBetTime: 0, hasShares: false, totalAmountSold: 0 },
    { userId: 'stay', lastBetTime: 0, hasShares: true, payout: 88 },
    { userId: 'receiver', lastBetTime: 0, hasShares: true, payout: 1818 },
  ])
  expect(db.writes).toHaveBeenCalledTimes(1)
})

it.each([undefined, 'margin'] as const)(
  'keeps margin scaling and the original event shape with basis %s',
  async (fundingBasis) => {
    database({ ...fundingMarket, fundingBasis }, [
      fundingRow('long', 'long', 1200, 100, 120),
      fundingRow('short', 'short', 600, 100, 150),
    ])
    const insert = jest.spyOn(queries, 'insertPerpEventsQuery')
    const patch = jest.spyOn(queries, 'mergeContractDataQuery')
    const result = await runFunding('h100', now)
    expect(result?.fundingEvent).toMatchObject({
      fundingRate: 0.01,
      poolLongAfter: 24750,
      poolShortAfter: 25250,
      numLiquidations: 0,
    })
    expect(insert.mock.calls[0][0]).toMatchObject([
      { sizeDelta: -12, costBasisDelta: -1, originalCostBasisDelta: 0 },
      { sizeDelta: 6, costBasisDelta: 1, originalCostBasisDelta: 0 },
    ])
    expect(insert.mock.calls[0][0].map((e) => e.data)).toEqual([
      { fundingRate: 0.01 },
      { fundingRate: 0.01 },
    ])
    expect(patch.mock.calls[0][1]).toMatchObject({
      openInterestLong: 1188,
      openInterestShort: 606,
      openUnitsLong: 9.9,
      openUnitsShort: 4.04,
    })
    expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
  }
)

it('records an empty-side notional funding summary without moving balances or positions', async () => {
  const db = database({ ...fundingMarket, fundingBasis: 'notional' }, [
    fundingRow('only', 'short', 600, 100, 120),
  ])
  const insert = jest.spyOn(queries, 'insertPerpEventsQuery')
  const patch = jest.spyOn(queries, 'mergeContractDataQuery')
  const result = await runFunding('h100', now)
  expect(result?.fundingEvent).toMatchObject({
    fundingRate: 0,
    poolLongAfter: 25000,
    poolShortAfter: 25000,
  })
  expect(insert.mock.calls[0][0]).toEqual([])
  expect(patch.mock.calls[0][1]).toMatchObject({
    lastFundingTime: now,
    openUnitsLong: 0,
    openUnitsShort: 5,
  })
  expect(db.writes.mock.calls[0][0]).toContain('contract_perp_funding_events')
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})
