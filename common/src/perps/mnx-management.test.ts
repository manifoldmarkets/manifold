import { API } from '../api/schema'
import { PerpContract } from '../contract'
import { HOUR_MS, YEAR_MS } from '../util/time'
import { getPerpConfig, perpConfigFields } from './management'
import {
  buildMnxRulePatch,
  isMnxBatchInProgress,
  MNX_BATCH_STALE_MS,
  MnxBatch,
  MnxBatchStorage,
  parseMnxFundingPlan,
  readMnxBatches,
  removeMnxBatch,
  runMnxBatch,
  saveMnxBatch,
} from './mnx-management'
import { MNX_DEFAULT_FEES } from './mnx'

const contract = { fundingPeriodMs: HOUR_MS } as PerpContract

it('validates both funding bases, including the reviewed basis', () => {
  expect(getPerpConfig(contract).fundingBasis).toBe('margin')
  for (const fundingBasis of ['margin', 'notional']) {
    expect(perpConfigFields.parse({ fundingBasis })).toEqual({ fundingBasis })
    expect(
      API['update-perp-config'].props.safeParse({
        contractId: 'c',
        maxFundingRate: 0.01,
        expectedConfig: { fundingBasis },
      }).success
    ).toBe(true)
  }
  expect(perpConfigFields.safeParse({ fundingBasis: 'size' }).success).toBe(
    false
  )
})

it('requires an annual cap only when the basis would change', () => {
  const notional = { ...contract, fundingBasis: 'notional' as const }
  expect(() =>
    buildMnxRulePatch({ fundingBasis: 'notional' }, contract)
  ).toThrow('annual funding cap')
  expect(() =>
    buildMnxRulePatch({ fundingBasis: 'margin', annualFunding: ' ' }, notional)
  ).toThrow('annual funding cap')
  expect(buildMnxRulePatch({ fundingBasis: 'margin' }, contract)).toEqual({
    fundingBasis: 'margin',
  })
  expect(
    buildMnxRulePatch({ fundingBasis: '', maxLeverage: '5' }, notional)
  ).toEqual({ maxLeverage: 5 })
})

const hourly = {
  ...contract,
  id: 'a',
  slug: 'btc',
  maxFundingRate: 0.002,
  maxLeverage: 3,
}
const daily = {
  ...hourly,
  id: 'b',
  slug: 'daily',
  perpConfigRevision: 4,
  fundingPeriodMs: 24 * HOUR_MS,
}
it('imports one reviewed rule per slug with its own cap and cadence', () => {
  const plan = parseMnxFundingPlan(
    ' # markets\r\n btc  notional 50 10\n\n daily\tmargin 150.5%',
    [hourly, daily],
    'manager'
  )
  expect(plan.errors).toEqual([])
  expect(plan.items).toEqual([
    {
      kind: 'rules',
      title: 'btc',
      status: 'pending',
      params: {
        contractId: 'a',
        expectedManagerId: 'manager',
        expectedConfig: getPerpConfig(hourly),
        expectedConfigRevision: 0,
        fundingBasis: 'notional',
        maxFundingRate: (0.5 * HOUR_MS) / YEAR_MS,
        maxLeverage: 10,
      },
    },
    {
      kind: 'rules',
      title: 'daily',
      status: 'pending',
      params: {
        contractId: 'b',
        expectedManagerId: 'manager',
        expectedConfig: getPerpConfig(daily),
        expectedConfigRevision: 4,
        fundingBasis: 'margin',
        maxFundingRate: (1.505 * (24 * HOUR_MS)) / YEAR_MS,
      },
    },
  ])
})

it.each([
  ['unknown margin 10', 'Unknown slug'],
  ['btc margin 20', 'Duplicate slug'],
  ['daily other 10', 'basis'],
  ['daily margin', 'annual funding cap'],
  ['daily notional NaN', 'number'],
  ['daily margin Infinity', 'number'],
  ['daily margin 0x20', 'plain decimal'],
  ['daily margin 1e2', 'plain decimal'],
  ['daily margin +20%', 'plain decimal'],
  ['daily margin 10%%', 'plain decimal'],
  ['daily margin .5', 'plain decimal'],
  ['daily margin 10 2%', 'plain decimal'],
  ['daily margin 10 -2', 'plain decimal'],
  ['daily margin 10 2e1', 'plain decimal'],
  ['daily margin 0', 'maxFundingRate'],
  ['daily notional 20 101', 'maxLeverage'],
  ['daily notional 20 1', 'maxLeverage'],
  ['daily margin 20 5 extra', 'Unexpected'],
])(
  'rejects the entire plan for %s and reports original line numbers',
  (bad, error) => {
    const result = parseMnxFundingPlan(
      `# heading\nbtc notional 50\n\n${bad}\nmissing margin 10`,
      [hourly, daily],
      'manager'
    )
    expect(result.items).toBeUndefined()
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toContain('Line 4')
    expect(result.errors[0]).toContain(error)
    expect(result.errors[1]).toContain('Line 5')
  }
)

it('rejects empty plans and resolved markets', () => {
  expect(
    parseMnxFundingPlan('# comment\n', [], 'manager').items
  ).toBeUndefined()
  expect(
    parseMnxFundingPlan(
      'btc margin 10',
      [{ ...hourly, isResolved: true }],
      'manager'
    ).items
  ).toBeUndefined()
})

it('converts an annual funding percentage separately for each market period', () => {
  expect(buildMnxRulePatch({ annualFunding: '100' }, contract)).toEqual({
    maxFundingRate: HOUR_MS / YEAR_MS,
  })
  expect(
    buildMnxRulePatch(
      { annualFunding: '100' },
      { ...contract, fundingPeriodMs: 24 * HOUR_MS }
    )
  ).toEqual({ maxFundingRate: (24 * HOUR_MS) / YEAR_MS })
})

it('leaves blank fields unchanged but preserves explicit zero fees', () => {
  expect(
    buildMnxRulePatch({ takerFeeBps: '0', maxLeverage: ' ' }, contract)
  ).toEqual({ takerFeeBps: 0 })
  expect(() => buildMnxRulePatch({}, contract)).toThrow('at least one')
  expect(buildMnxRulePatch({ oracleAgeSeconds: '4500' }, contract)).toEqual({
    maxOraclePriceAgeMs: 4_500_000,
  })
})

it('rounds a fractional mark age to whole milliseconds', () => {
  // 1.005 * 1000 is 1004.9999999999999 in floating point.
  expect(buildMnxRulePatch({ oracleAgeSeconds: '1.005' }, contract)).toEqual({
    maxOraclePriceAgeMs: 1005,
  })
})

it.each([
  { maxLeverage: '1' },
  { maxLeverage: '101' },
  { annualFunding: '0' },
  { takerFeeApiBps: '301' },
  { takerFeeImpact: 'Infinity' },
  { takerFeeBps: '0x10' },
  { oracleAgeSeconds: '1e2' },
  { maxLeverage: '+3' },
  { fundingSensitivity: '0' },
])('rejects invalid rules %j before making a preview', (form) => {
  expect(() => buildMnxRulePatch(form, contract)).toThrow()
})

it('allows each rule independently and rejects an empty update or client-only fields', () => {
  const shape = API['update-perp-config'].props
  for (const patch of [
    { ...MNX_DEFAULT_FEES },
    { maxLeverage: 3 },
    { fundingSensitivity: 1 },
    { maxFundingRate: 0.001 },
    { maxOraclePriceAgeMs: 4500000 },
  ])
    expect(shape.safeParse({ contractId: 'c', ...patch }).success).toBe(true)
  expect(shape.safeParse({ contractId: 'c' }).success).toBe(false)
  expect(
    shape.safeParse({ contractId: 'c', maxLeverage: 3, creatorId: 'attacker' })
      .success
  ).toBe(false)
})

const batch = (id = 'batch1'): MnxBatch => ({
  version: 3,
  id,
  actorId: 'mnx',
  createdAt: 1,
  items: ['a', 'b', 'c'].map((contractId) => ({
    kind: 'liquidity',
    title: contractId,
    status: 'pending',
    params: {
      contractId,
      side: 'both',
      amount: 10,
      fundingAccount: 'mnx',
      idempotencyKey: 'abcdefghjk',
    },
  })),
})

it('stops at a lost response, then skips successes and retries with the SAME payment key', async () => {
  const saved: MnxBatch[] = []
  const save = (b: MnxBatch) => {
    saved.push(b)
  }
  const send = jest
    .fn()
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error('Lost response'))
  const first = await runMnxBatch(batch(), save, send, () => true)
  expect(first.items.map((i) => i.status)).toEqual(['done', 'error', 'pending'])
  expect(saved[0].items.map((i) => i.status)).toEqual([
    'pending',
    'pending',
    'pending',
  ])
  const retry = jest.fn().mockResolvedValue({})
  const last = await runMnxBatch(
    JSON.parse(JSON.stringify(first)),
    save,
    retry,
    () => true
  )
  expect(retry.mock.calls.map(([item]) => item.params.contractId)).toEqual([
    'b',
    'c',
  ])
  expect(retry.mock.calls[0][0].params.idempotencyKey).toBe(
    send.mock.calls[1][0].params.idempotencyKey
  )
  expect(last.items.every((i) => i.status === 'done')).toBe(true)
})

it('sends no payment if saving the retry keys fails or the account unmounts', async () => {
  const send = jest.fn()
  await expect(
    runMnxBatch(
      batch(),
      () => {
        throw new Error('Storage full')
      },
      send,
      () => true
    )
  ).rejects.toThrow('Storage full')
  await runMnxBatch(batch(), jest.fn(), send, () => false)
  expect(send).not.toHaveBeenCalled()
})

it('keeps legacy personal-account requests for reconciliation without sending or changing their payer', async () => {
  const legacy = batch()
  for (const item of legacy.items)
    if (item.kind === 'liquidity') delete item.params.fundingAccount
  legacy.items[0].status = 'done'
  const send = jest.fn()
  const result = await runMnxBatch(legacy, jest.fn(), send, () => true)
  expect(send).not.toHaveBeenCalled()
  expect(result.items.map((item) => item.status)).toEqual([
    'done',
    'error',
    'pending',
  ])
  expect(result.items[1].error).toContain('Check its payment results')
  expect(result.items.map((item) => item.params)).toEqual(
    legacy.items.map((item) => item.params)
  )
})

it('refuses to replay a creator-funded request that does not pin its payer', async () => {
  const unpinned = batch()
  for (const item of unpinned.items)
    if (item.kind === 'liquidity') item.params.fundingAccount = 'creator'
  const send = jest.fn()
  const result = await runMnxBatch(unpinned, jest.fn(), send, () => true)
  expect(send).not.toHaveBeenCalled()
  expect(result.items[0].error).toContain('did not pin its payer')
})

it('retries creator-funded requests from the admin console with the same payer and key', async () => {
  const creatorBatch = batch()
  for (const item of creatorBatch.items)
    if (item.kind === 'liquidity')
      item.params = {
        ...item.params,
        fundingAccount: 'creator',
        expectedFunderId: 'house',
      }
  const reviewed = JSON.parse(JSON.stringify(creatorBatch.items)).map(
    (item: MnxBatch['items'][number]) => item.params
  )
  const send = jest
    .fn()
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error('Lost response'))
  const first = await runMnxBatch(creatorBatch, jest.fn(), send, () => true)
  expect(first.items.map((i) => i.status)).toEqual(['done', 'error', 'pending'])
  const retry = jest.fn().mockResolvedValue({})
  // Reloaded from storage, as a retry after a page reload would be.
  const last = await runMnxBatch(
    JSON.parse(JSON.stringify(first)),
    jest.fn(),
    retry,
    () => true
  )
  expect(last.items.every((i) => i.status === 'done')).toBe(true)
  expect(
    [...send.mock.calls, ...retry.mock.calls].map(([item]) => item.params)
  ).toEqual([reviewed[0], reviewed[1], reviewed[1], reviewed[2]])
})

it('accepts MNX and creator funding but rejects arbitrary funding accounts in the subsidy API', () => {
  const props = API['add-perp-subsidy'].props
  const params = { contractId: 'c', side: 'both', amount: 50 }
  expect(props.safeParse(params).success).toBe(true)
  expect(props.safeParse({ ...params, fundingAccount: 'mnx' }).success).toBe(
    true
  )
  expect(
    props.safeParse({ ...params, fundingAccount: 'creator' }).success
  ).toBe(true)
  expect(
    props.safeParse({ ...params, fundingAccount: 'another-user' }).success
  ).toBe(false)
})

it('marks the batch in progress for other tabs while sending and clears it when the run ends', async () => {
  const saved: MnxBatch[] = []
  const send = jest
    .fn()
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error('Lost response'))
  const last = await runMnxBatch(
    batch(),
    (b) => {
      saved.push(b)
    },
    send,
    () => true
  )
  const during = saved.slice(0, -1)
  expect(during.length).toBeGreaterThan(0)
  expect(during.every((b) => isMnxBatchInProgress(b, b.runningAt!))).toBe(true)
  expect(last.runningAt).toBeUndefined()
  expect(saved[saved.length - 1]).toEqual(last)
  // A tab that crashed mid-run stops blocking the others once its mark is stale.
  const crashed = { ...last, runningAt: 1_000_000 }
  expect(
    isMnxBatchInProgress(crashed, 1_000_000 + MNX_BATCH_STALE_MS - 1)
  ).toBe(true)
  expect(isMnxBatchInProgress(crashed, 1_000_000 + MNX_BATCH_STALE_MS)).toBe(
    false
  )
})

const fakeStorage = (): MnxBatchStorage => {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

it('saves every batch under its own entry, so finishing one never discards another', () => {
  const storage = fakeStorage()
  saveMnxBatch(storage, 'DEV', { ...batch('newer'), createdAt: 2 })
  saveMnxBatch(storage, 'DEV', batch('older'))
  saveMnxBatch(storage, 'PROD', batch('other-env'))
  saveMnxBatch(storage, 'DEV', { ...batch('other-account'), actorId: 'admin' })
  expect(readMnxBatches(storage, 'DEV', 'mnx').map((b) => b.id)).toEqual([
    'older',
    'newer',
  ])
  removeMnxBatch(storage, 'DEV', batch('newer'))
  expect(readMnxBatches(storage, 'DEV', 'mnx').map((b) => b.id)).toEqual([
    'older',
  ])
  expect(readMnxBatches(storage, 'PROD', 'mnx').map((b) => b.id)).toEqual([
    'other-env',
  ])
  expect(readMnxBatches(storage, 'DEV', 'admin').map((b) => b.id)).toEqual([
    'other-account',
  ])
})

it('requires a fresh preview for a v2 batch and preserves its receipts', () => {
  const storage = fakeStorage()
  const key = 'mnx-batch-v2:DEV:mnx:batch1'
  const saved = JSON.stringify({ ...batch(), version: 2 })
  storage.setItem(key, saved)
  expect(() => readMnxBatches(storage, 'DEV', 'mnx')).toThrow('fresh preview')
  expect(storage.getItem(key)).toEqual(saved)
})

it('refuses to start over a saved batch it cannot read', () => {
  const storage = fakeStorage()
  saveMnxBatch(storage, 'DEV', batch())
  storage.setItem('mnx-batch-v2:DEV:mnx:legacy', '{"version":1,"items":[]}')
  expect(() => readMnxBatches(storage, 'DEV', 'mnx')).toThrow(
    'could not be read'
  )
})
