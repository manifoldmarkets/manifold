import { PerpContract } from 'common/contract'
import { ENV, ENV_CONFIG } from 'common/envs/constants'
import { MNX_CREATOR_IDS } from 'common/perps/creator-accounts'
import { getPerpConfig } from 'common/perps/management'
import { fetchMnxSnapshot, requireMnxReady } from 'shared/mnx'
import {
  createSupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { getContract } from 'shared/utils'
import { addPerpPoolSubsidy } from './engine'
import { getPerpLaunchCreatorId } from './launch-manifest'
import { setPerpConfig } from './manage-config'
import { addManagedPerpSubsidy } from './manage-subsidy'
import { requirePerpManager } from './management-auth'

jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
  getContract: jest.fn(),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/mnx', () => ({
  fetchMnxSnapshot: jest.fn(),
  requireMnxReady: jest.fn(),
}))
jest.mock('shared/oracle-feeds', () => ({
  getOracleFeed: () => ({}),
  getMinTradingMarkAgeMs: () => 120_000,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('./queries', () => ({
  ...jest.requireActual('./queries'),
  advisoryLockQuery: (id: string) => `lock:${id}`,
  selectContractForUpdateQuery: (id: string) => `contract:${id}`,
  selectPositionsForUpdateQuery: (id: string) => `positions:${id}`,
  mergeContractDataQuery: (_id: string, patch: unknown) => ({ patch }),
}))

const mnx = 'mnx-test'
const house = getPerpLaunchCreatorId(ENV)
// The older tests sign in as adminIds[0] (the house account itself in PROD)
// and read adminBalance. This admin is neither, and has its own balance, so
// the house paying is distinguishable from the signed-in manager paying.
const admin = ENV_CONFIG.adminIds.find(
  (id) => id !== house && id !== ENV_CONFIG.adminIds[0]
)!
const ids = { ...MNX_CREATOR_IDS }
let contract: PerpContract
let balance: number
let adminBalance: number
let otherAdminBalance: number
type AccountData = {
  userDeleted?: boolean
  isBannedFromPosting?: boolean
} | null
let mnxAccountData: AccountData
let houseAccountData: AccountData
let ledger: number
let receipts: { fromId: string; amount: number; side: string; key: string }[]
let locked: boolean
const tx = {
  one: jest.fn(),
  oneOrNone: jest.fn(),
  any: jest.fn(),
  none: jest.fn(),
} as unknown as SupabaseTransaction

beforeEach(() => {
  jest.clearAllMocks()
  MNX_CREATOR_IDS[ENV] = mnx
  balance = 1000
  adminBalance = 1000
  otherAdminBalance = 1000
  mnxAccountData = {}
  houseAccountData = {}
  ledger = 200
  receipts = []
  locked = false
  contract = {
    id: 'c1',
    creatorId: mnx,
    mechanism: 'perp',
    token: 'MANA',
    oracleFeedId: 'mnx-openai-mark',
    slug: 'mnx-openai',
    poolLong: 100,
    poolShort: 100,
    maxLeverage: 3,
    maxFundingRate: 0.001,
    fundingSensitivity: 1,
    maxOraclePriceAgeMs: 300000,
    takerFeeBps: 10,
    takerFeeApiBps: 30,
    takerFeeImpact: 10,
  } as PerpContract
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      tx as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(getContract).mockImplementation(async () => contract)
  jest
    .mocked(runTransactionWithRetries)
    .mockImplementation(async (fn) => fn(tx))
  // Rule edits never consult MNX, so every test runs with the provider down.
  jest.mocked(fetchMnxSnapshot).mockRejectedValue(new Error('provider offline'))
  jest.mocked(requireMnxReady).mockImplementation(() => {
    throw new Error('MNX has no validated live observation or launch margin')
  })
  jest.mocked(tx.any).mockResolvedValue([])
  jest.mocked(tx.one).mockImplementation(async (query: any) => {
    if (typeof query === 'string' && query.startsWith('lock:')) {
      locked = true
      return {}
    }
    if (query.patch) {
      expect(locked).toBe(true)
      contract = { ...contract, ...query.patch }
      return {}
    }
    if (query.includes('as balance')) return { balance: ledger }
    throw new Error(`Unexpected query ${query}`)
  })
  jest
    .mocked(tx.oneOrNone)
    .mockImplementation(async (query: any, values: any, convert?: any) => {
      if (
        query.startsWith('contract:') ||
        query.startsWith('select * from contracts')
      ) {
        expect(locked).toBe(true)
        const row = { data: contract, token: contract.token }
        return convert ? convert(row) : row
      }
      if (query.includes('from users')) {
        const data =
          values[0] === mnx
            ? mnxAccountData
            : values[0] === house
            ? houseAccountData
            : {}
        if (data === null) return null
        const row = {
          id: values[0],
          username: values[0] === mnx ? 'RenamedMNX' : 'Admin',
          balance:
            values[0] === mnx
              ? balance
              : values[0] === admin
              ? otherAdminBalance
              : adminBalance,
          data,
        }
        return convert ? convert(row) : row
      }
      if (query.includes('from txns'))
        return (
          receipts.find((r) => r.fromId === values[0] && r.key === values[2]) ??
          null
        )
      throw new Error(`Unexpected query ${query}`)
    })
  jest.mocked(runTxnOutsideBetQueue).mockImplementation(async (_tx, txn) => {
    expect(locked).toBe(true)
    if (txn.fromId === mnx) balance -= txn.amount
    else if (txn.fromId === admin) otherAdminBalance -= txn.amount
    else adminBalance -= txn.amount
    ledger += txn.amount
    receipts.push({
      fromId: txn.fromId,
      amount: txn.amount,
      side: txn.data!.side,
      key: txn.data!.idempotencyKey,
    })
    return {} as Awaited<ReturnType<typeof runTxnOutsideBetQueue>>
  })
})
afterEach(() => Object.assign(MNX_CREATOR_IDS, ids))

const authorize = async (pg: SupabaseTransaction, c: PerpContract) => {
  await requirePerpManager(pg, mnx, c)
}
const options = { idempotencyKey: 'abcdefghjk', authorize }

const mnxSubsidyRequest = {
  contractId: 'c1',
  side: 'both' as const,
  amount: 50,
  fundingAccount: 'mnx' as const,
  idempotencyKey: 'abcdefghjk',
}

it.each([mnx, ENV_CONFIG.adminIds[0]])(
  'debits only MNX when %s applies a dashboard contribution, including on retry',
  async (managerId) => {
    adminBalance = 0
    const body = { ...mnxSubsidyRequest, expectedManagerId: managerId }
    await expect(addManagedPerpSubsidy(body, managerId)).resolves.toMatchObject(
      {
        funderId: mnx,
        poolLong: 150,
        poolShort: 150,
      }
    )
    await expect(addManagedPerpSubsidy(body, managerId)).resolves.toMatchObject(
      {
        replayed: true,
      }
    )
    expect(balance).toBe(900)
    expect(adminBalance).toBe(0)
    expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
    expect(runTxnOutsideBetQueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ fromId: mnx, amount: 100 })
    )
  }
)

it('does not fall back to the admin balance when MNX cannot cover the combined cost', async () => {
  balance = 75
  await expect(
    addManagedPerpSubsidy(mnxSubsidyRequest, ENV_CONFIG.adminIds[0])
  ).rejects.toThrow('Insufficient balance')
  expect(adminBalance).toBe(1000)
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it.each([
  { creatorId: 'different-owner' },
  { oracleFeedId: 'btc-usd' },
  { oracleFeedId: 'mnx-not-registered' },
])('refuses admin spending of MNX funds on a market with %j', async (patch) => {
  contract = { ...contract, ...patch }
  await expect(
    addManagedPerpSubsidy(mnxSubsidyRequest, ENV_CONFIG.adminIds[0])
  ).rejects.toThrow('MNX-owned MNX markets')
  expect(locked).toBe(true)
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it.each([null, { userDeleted: true }, { isBannedFromPosting: true }])(
  'refuses an unavailable MNX funding account: %j',
  async (data) => {
    mnxAccountData = data
    await expect(
      addManagedPerpSubsidy(mnxSubsidyRequest, ENV_CONFIG.adminIds[0])
    ).rejects.toThrow('active, unbanned')
    expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
  }
)

it('requires a configured MNX account and an authorized, unchanged manager', async () => {
  await expect(
    addManagedPerpSubsidy(mnxSubsidyRequest, 'unrelated-user')
  ).rejects.toThrow('Only admins')
  await expect(
    addManagedPerpSubsidy(
      { ...mnxSubsidyRequest, expectedManagerId: mnx },
      ENV_CONFIG.adminIds[0]
    )
  ).rejects.toThrow('signed-in account changed')
  MNX_CREATOR_IDS[ENV] = undefined
  await expect(
    addManagedPerpSubsidy(mnxSubsidyRequest, ENV_CONFIG.adminIds[0])
  ).rejects.toThrow('not configured')
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it('preserves personal funding for existing non-dashboard subsidy callers', async () => {
  contract.creatorId = 'house'
  contract.oracleFeedId = 'btc-usd'
  await addManagedPerpSubsidy(
    { ...mnxSubsidyRequest, fundingAccount: undefined },
    ENV_CONFIG.adminIds[0]
  )
  expect(balance).toBe(1000)
  expect(adminBalance).toBe(900)
})

const creatorSubsidyRequest = {
  ...mnxSubsidyRequest,
  fundingAccount: 'creator' as const,
}
const pinned = (expectedFunderId: string) => ({
  ...creatorSubsidyRequest,
  expectedFunderId,
})

it('debits the house creator, not the admin, for a house market, including on retry', async () => {
  contract = { ...contract, creatorId: house, oracleFeedId: 'btc-usd' }
  await expect(
    addManagedPerpSubsidy(pinned(house), admin)
  ).resolves.toMatchObject({ funderId: house, poolLong: 150, poolShort: 150 })
  await expect(
    addManagedPerpSubsidy(pinned(house), admin)
  ).resolves.toMatchObject({ replayed: true })
  expect(receipts).toEqual([
    { fromId: house, amount: 100, side: 'both', key: 'abcdefghjk' },
  ])
  // adminBalance is the house's here (see `admin` above).
  expect(adminBalance).toBe(900)
  expect(otherAdminBalance).toBe(1000)
  expect(balance).toBe(1000)
})

it('refuses a creator-funded retry once a different account would pay', async () => {
  contract = { ...contract, creatorId: house, oracleFeedId: 'btc-usd' }
  const reviewed = pinned(house)
  await addManagedPerpSubsidy(reviewed, admin)
  // Ownership moves to MNX before the operator retries the lost response.
  contract = { ...contract, creatorId: mnx, oracleFeedId: 'mnx-openai-mark' }
  await expect(addManagedPerpSubsidy(reviewed, admin)).rejects.toThrow(
    'paying for this market changed'
  )
  expect(receipts.map((r) => r.fromId)).toEqual([house])
  expect(balance).toBe(1000)
})

it('spends MNX funds as the creator only on MNX-owned MNX markets', async () => {
  await expect(
    addManagedPerpSubsidy(pinned(mnx), admin)
  ).resolves.toMatchObject({ funderId: mnx })
  expect(balance).toBe(900)
  contract = { ...contract, oracleFeedId: 'btc-usd' }
  await expect(
    addManagedPerpSubsidy(
      { ...pinned(mnx), idempotencyKey: 'bcdefghjkm' },
      admin
    )
  ).rejects.toThrow('MNX-owned MNX markets')
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
})

it.each([
  [
    'an account that is not a perp creator',
    'personal-admin',
    {},
    'perp creator account',
  ],
  [
    'a deleted house account',
    house,
    { userDeleted: true },
    'active and unbanned',
  ],
  [
    'a banned house account',
    house,
    { isBannedFromPosting: true },
    'active and unbanned',
  ],
] as const)(
  'refuses creator funding from %s',
  async (_, creatorId, data, message) => {
    contract = { ...contract, creatorId, oracleFeedId: 'btc-usd' }
    houseAccountData = data
    await expect(
      addManagedPerpSubsidy(pinned(creatorId), admin)
    ).rejects.toThrow(message)
    expect(locked).toBe(true)
    expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
  }
)

it('never lets the MNX account spend house funds as the creator', async () => {
  contract = { ...contract, creatorId: house, oracleFeedId: 'btc-usd' }
  await expect(addManagedPerpSubsidy(pinned(house), mnx)).rejects.toThrow(
    'Only admins'
  )
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it('refuses creator funding that does not name the payer it reviewed', async () => {
  contract = { ...contract, creatorId: house, oracleFeedId: 'btc-usd' }
  await expect(
    addManagedPerpSubsidy(creatorSubsidyRequest, admin)
  ).rejects.toThrow('expected payer')
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it('funds both sides in one transaction and debits the combined cost exactly once', async () => {
  expect(
    await addPerpPoolSubsidy('c1', mnx, 'both', 50, options)
  ).toMatchObject({ poolLong: 150, poolShort: 150 })
  expect(balance).toBe(900)
  expect(ledger).toBe(300)
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
  await addPerpPoolSubsidy('c1', mnx, 'both', 50, options)
  expect(balance).toBe(900)
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
})

it.each(['long', 'short'] as const)(
  'still supports a %s-only contribution',
  async (side) => {
    await addPerpPoolSubsidy('c1', mnx, side, 50, options)
    expect(contract.poolLong).toBe(side === 'long' ? 150 : 100)
    expect(contract.poolShort).toBe(side === 'short' ? 150 : 100)
    expect(balance).toBe(950)
  }
)

it('checks the combined balance and ownership under the contract lock before paying', async () => {
  balance = 75
  await expect(
    addPerpPoolSubsidy('c1', mnx, 'both', 50, options)
  ).rejects.toThrow('Insufficient balance')
  balance = 1000
  contract.creatorId = 'different-owner'
  await expect(
    addPerpPoolSubsidy('c1', mnx, 'both', 50, options)
  ).rejects.toThrow('Only admins')
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it('rejects a reused key with a different amount or side', async () => {
  await addPerpPoolSubsidy('c1', mnx, 'both', 50, options)
  await expect(
    addPerpPoolSubsidy('c1', mnx, 'both', 60, options)
  ).rejects.toThrow('different amount or side')
  await expect(
    addPerpPoolSubsidy('c1', mnx, 'long', 100, options)
  ).rejects.toThrow('different amount or side')
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
})

it('recovers a committed payment after settlement, while refusing new payments to resolved markets', async () => {
  await addPerpPoolSubsidy('c1', mnx, 'both', 50, options)
  contract.isResolved = true
  balance = 0
  await expect(
    addPerpPoolSubsidy('c1', mnx, 'both', 50, options)
  ).resolves.toMatchObject({ poolLong: 150 })
  await expect(
    addPerpPoolSubsidy('c1', mnx, 'both', 50, {
      ...options,
      idempotencyKey: 'abcdefghjm',
    })
  ).rejects.toThrow('resolved')
  expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
})

it('fails closed on escrow mismatch and does not debit the manager', async () => {
  ledger = 0
  await expect(
    addPerpPoolSubsidy('c1', mnx, 'long', 50, options)
  ).rejects.toThrow('escrow invariant')
  expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
})

it('updates the partner rules with an audit record inside the same transaction', async () => {
  const expectedConfig = getPerpConfig(contract)
  const result = await setPerpConfig(
    {
      contractId: 'c1',
      takerFeeApiBps: 20,
      fundingSensitivity: 2,
      expectedConfig,
      expectedConfigRevision: 0,
    },
    mnx
  )
  expect(result.takerFeeApiBps).toBe(20)
  expect(result.fundingSensitivity).toBe(2)
  expect(result.perpConfigRevision).toBe(1)
  expect(tx.none).toHaveBeenCalledWith(
    expect.stringContaining('insert into contract_edits'),
    expect.arrayContaining(['c1', mnx])
  )
  // Lost response: the exact desired config is already present.
  await setPerpConfig(
    {
      contractId: 'c1',
      takerFeeApiBps: 20,
      fundingSensitivity: 2,
      expectedConfig,
      expectedConfigRevision: 0,
    },
    mnx
  )
  expect(tx.none).toHaveBeenCalledTimes(1)
  expect(contract.perpConfigRevision).toBe(1)
})

it('rejects a lost-response retry after another operator reverts the edit', async () => {
  const request = {
    contractId: 'c1',
    maxLeverage: 5,
    expectedConfig: getPerpConfig(contract),
    expectedConfigRevision: 0,
  }
  await setPerpConfig(request, mnx)
  await setPerpConfig(
    { contractId: 'c1', maxLeverage: 3, expectedConfigRevision: 1 },
    ENV_CONFIG.adminIds[0]
  )
  expect(getPerpConfig(contract)).toEqual(request.expectedConfig)
  await expect(setPerpConfig(request, mnx)).rejects.toMatchObject({
    code: 409,
    message: expect.stringContaining('Market rules changed since this preview'),
  })
  expect(contract).toMatchObject({ maxLeverage: 3, perpConfigRevision: 2 })
  expect(tx.none).toHaveBeenCalledTimes(2)
})

it('only applies the first of two different edits previewed at the same revision', async () => {
  const preview = { contractId: 'c1', expectedConfigRevision: 0 }
  const before = contract
  await setPerpConfig({ ...preview, maxLeverage: 5 }, mnx)
  // Both operators saw the same unlocked row. Only the locked read sees
  // the first write when the second operator gets the lock.
  jest.mocked(getContract).mockResolvedValueOnce(before)
  locked = false
  await expect(
    setPerpConfig({ ...preview, fundingSensitivity: 2 }, ENV_CONFIG.adminIds[0])
  ).rejects.toMatchObject({ code: 409 })
  expect(contract).toMatchObject({
    maxLeverage: 5,
    fundingSensitivity: 1,
    perpConfigRevision: 1,
  })
  expect(tx.none).toHaveBeenCalledTimes(1)
})

it('requires a cap in the same write for either funding switch', async () => {
  for (const fundingBasis of ['notional', 'margin'] as const) {
    contract.fundingBasis = fundingBasis === 'margin' ? 'notional' : undefined
    await expect(
      setPerpConfig({ contractId: 'c1', fundingBasis }, mnx)
    ).rejects.toMatchObject({
      code: 400,
      message: expect.stringContaining('funding cap'),
    })
  }
  expect(tx.none).not.toHaveBeenCalled()
  expect(tx.any).not.toHaveBeenCalled()
})

it('stamps an explicit margin default without marking a switch', async () => {
  const request = { contractId: 'c1', fundingBasis: 'margin' as const }
  await setPerpConfig(request, mnx)
  await setPerpConfig(request, mnx)
  expect(contract.fundingBasis).toBe('margin')
  expect(contract.fundingBasisTime).toBeUndefined()
  expect(contract.fundingBasisChanges).toBeUndefined()
  expect(contract.perpConfigRevision).toBe(1)
  expect(tx.none).toHaveBeenCalledTimes(1)
})

it('backfills units under lock once and rejects a stale basis on a cap edit', async () => {
  const expectedConfig = getPerpConfig(contract)
  const request = {
    contractId: 'c1',
    fundingBasis: 'notional' as const,
    maxFundingRate: 0.0001,
    expectedConfig,
  }
  jest.mocked(tx.any).mockImplementationOnce(async () => {
    expect(locked).toBe(true)
    return [
      { direction: 'long', size: 100, entry_price: 25 },
      { direction: 'short', size: 120, entry_price: 10 },
    ]
  })
  const result = await setPerpConfig(request, mnx)
  expect(tx.any).toHaveBeenCalledWith('positions:c1')
  expect(result).toMatchObject({
    fundingBasis: 'notional',
    maxFundingRate: 0.0001,
    fundingBasisTime: expect.any(Number),
    openUnitsLong: 4,
    openUnitsShort: 12,
  })
  await setPerpConfig(request, mnx)
  expect(tx.any).toHaveBeenCalledTimes(1)
  expect(contract.fundingBasisChanges).toEqual([
    { time: result.fundingBasisTime, basis: 'notional' },
  ])
  await expect(
    setPerpConfig(
      {
        contractId: 'c1',
        maxFundingRate: 0.002,
        expectedConfig: { fundingBasis: 'margin' },
      },
      mnx
    )
  ).rejects.toMatchObject({ code: 409 })
  expect(tx.none).toHaveBeenCalledTimes(1)
  const reverted = await setPerpConfig(
    { contractId: 'c1', fundingBasis: 'margin', maxFundingRate: 0.002 },
    mnx
  )
  expect(reverted.fundingBasisChanges).toEqual([
    { time: result.fundingBasisTime, basis: 'notional' },
    { time: reverted.fundingBasisTime, basis: 'margin' },
  ])
})

it('refuses a stale preview without overwriting another operator', async () => {
  const expectedConfig = getPerpConfig(contract)
  contract.takerFeeBps = 15
  await expect(
    setPerpConfig({ contractId: 'c1', takerFeeApiBps: 20, expectedConfig }, mnx)
  ).rejects.toThrow('changed since this preview')
  expect(tx.none).not.toHaveBeenCalled()
})

it('refuses freshness settings below the cadence floor', async () => {
  await expect(
    setPerpConfig({ contractId: 'c1', maxOraclePriceAgeMs: 1000 }, mnx)
  ).rejects.toThrow('at least 120')
  expect(tx.none).not.toHaveBeenCalled()
})

it.each([mnx, ENV_CONFIG.adminIds[0]])(
  'lets %s raise MNX leverage above what MNX offers, without consulting MNX',
  async (managerId) => {
    await expect(
      setPerpConfig(
        {
          contractId: 'c1',
          maxLeverage: 10,
          expectedConfig: getPerpConfig(contract),
          expectedManagerId: managerId,
        },
        managerId
      )
    ).resolves.toMatchObject({ maxLeverage: 10 })
    expect(contract.maxLeverage).toBe(10)
    expect(tx.none).toHaveBeenCalledWith(
      expect.stringContaining('insert into contract_edits'),
      expect.arrayContaining(['c1', managerId, ['maxLeverage']])
    )
    expect(fetchMnxSnapshot).not.toHaveBeenCalled()
    expect(requireMnxReady).not.toHaveBeenCalled()
  }
)

it('can reduce leverage during an MNX outage and keeps admin access to other perps', async () => {
  await expect(
    setPerpConfig({ contractId: 'c1', maxLeverage: 2 }, mnx)
  ).resolves.toMatchObject({ maxLeverage: 2 })
  expect(fetchMnxSnapshot).not.toHaveBeenCalled()
  contract.oracleFeedId = 'btc-usd'
  contract.creatorId = 'house'
  await expect(
    setPerpConfig(
      { contractId: 'c1', takerFeeApiBps: 20 },
      ENV_CONFIG.adminIds[0]
    )
  ).resolves.toMatchObject({ takerFeeApiBps: 20 })
  await expect(
    setPerpConfig({ contractId: 'c1', takerFeeApiBps: 30 }, mnx)
  ).rejects.toThrow('Only admins')
})

it('refuses account switches and resolved-market rule edits', async () => {
  await expect(
    setPerpConfig(
      { contractId: 'c1', maxLeverage: 2, expectedManagerId: 'other' },
      mnx
    )
  ).rejects.toThrow('signed-in account changed')
  contract.isResolved = true
  await expect(
    setPerpConfig({ contractId: 'c1', maxLeverage: 2 }, mnx)
  ).rejects.toThrow('resolved')
  expect(tx.none).not.toHaveBeenCalled()
})

it('stamps an explicit default onto an unset or out-of-range field instead of skipping it as a replay', async () => {
  // Out of range, so the engine fails closed on every trade while the value
  // resolves to the default of 10: exactly what an operator sends to repair it.
  contract.takerFeeBps = 150
  delete contract.takerFeeImpact
  await expect(
    setPerpConfig({ contractId: 'c1', takerFeeBps: 10, takerFeeImpact: 0 }, mnx)
  ).resolves.toMatchObject({ takerFeeBps: 10, takerFeeImpact: 0 })
  expect(contract.takerFeeBps).toBe(10)
  expect(contract.takerFeeImpact).toBe(0)
  expect(tx.none).toHaveBeenCalledTimes(1)
  // Now the same request really is a replay.
  await setPerpConfig(
    { contractId: 'c1', takerFeeBps: 10, takerFeeImpact: 0 },
    mnx
  )
  expect(tx.none).toHaveBeenCalledTimes(1)
})
