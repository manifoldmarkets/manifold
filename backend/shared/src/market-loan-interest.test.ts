// The loan box on a market shows what repaying the loan costs.
const metrics = [
  { contractId: 'market', answerId: 'a', loan: 100, marginLoan: 1000 },
  { contractId: 'market', answerId: 'b', loan: 0, marginLoan: 500 },
  // No margin loan any more, so nothing more is owed.
  { contractId: 'market', answerId: 'c', loan: 50, marginLoan: 0 },
  { contractId: 'other', answerId: null, loan: 0, marginLoan: 700 },
].map((m) => ({ ...m, userId: 'trader', payout: 5000 }))

jest.mock('shared/supabase/init', () => ({
  ...jest.requireActual('shared/supabase/init'),
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/supabase/entitlements', () => ({
  getActiveSupporterEntitlements: async () => [],
}))
jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  getUser: async () => ({ id: 'trader', balance: 1_000_000 }),
  getContract: async () => ({
    id: 'market',
    mechanism: 'cpmm-multi-1',
    visibility: 'public',
    isRanked: true,
    uniqueBettorCount: 1000,
    createdTime: 0,
  }),
  log: jest.fn(),
}))
jest.mock('./update-user-portfolio-histories-core', () => ({
  getUnresolvedContractMetricsContractsAnswers: async () => ({
    metrics,
    contracts: [{ id: 'market' }, { id: 'other' }],
    answers: [],
  }),
  getUnresolvedStatsForToken: () => ({ value: 100_000 }),
}))

import { getMarketLoanMax } from 'api/get-market-loan-max'
import { repayLoan } from 'api/repay-loan'
import { LOAN_DAILY_INTEREST_RATE } from 'common/loans'
import { DAY_MS } from 'common/util/time'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTransactionWithRetries } from 'shared/transact-with-retries'

const now = Date.parse('2026-07-04T12:00:00Z')
let tracking: object[]

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(now)
  const row = (
    contract_id: string,
    answer_id: string | null,
    days: number
  ) => ({
    contract_id,
    answer_id,
    // Built up before the loan last changed.
    loan_day_integral: 2000,
    last_loan_update_time: now - days * DAY_MS,
  })
  tracking = [
    row('market', 'a', 30),
    row('market', 'b', 10),
    row('market', 'c', 10),
    row('other', null, 90),
  ]
  const pg = {
    // user_contract_loans
    manyOrNone: async (_: string, [, contractIds]: [string, string[]]) =>
      tracking.filter((t: any) => contractIds.includes(t.contract_id)),
    oneOrNone: async () => null,
    one: async () => ({ balance: 1_000_000 }),
  } as any
  jest.mocked(createSupabaseDirectClient).mockReturnValue(pg)
  jest
    .mocked(runTransactionWithRetries)
    .mockImplementation((callback: any) => callback(pg))
})
afterEach(() => jest.restoreAllMocks())

const auth = { uid: 'trader' } as any
const getLoans = async (answerId?: string) =>
  (await getMarketLoanMax(
    { contractId: 'market', answerId },
    auth,
    undefined as any
  )) as any
// repay-loan refuses more than what is owed, and says how much that is.
const mostToRepay = async (answerId?: string) => {
  const repayment = repayLoan(
    { amount: 100_000, contractId: 'market', answerId } as any,
    auth,
    undefined as any
  )
  const error: any = await repayment.then(
    () => undefined,
    (e) => e
  )
  return Number(error?.message.match(/up to ([\d.]+) on this market/)?.[1])
}

it.each([
  ['the market', undefined],
  ['answer a', 'a'],
  ['answer b', 'b'],
  ['answer c', 'c'],
])('adds up to what is owed on %s', async (_, id) => {
  const { currentLoan, currentMarginInterest } = await getLoans(id)
  expect(currentLoan + currentMarginInterest).toBeCloseTo(
    await mostToRepay(id),
    2
  )
})

it('charges interest on the margin loan only', async () => {
  const { currentFreeLoan, currentMarginLoan, currentMarginInterest } =
    await getLoans('a')
  expect(currentFreeLoan).toBe(100)
  expect(currentMarginLoan).toBe(1000)
  expect(currentMarginInterest).toBeCloseTo(
    (2000 + 1000 * 30) * LOAN_DAILY_INTEREST_RATE
  )
})

it('leaves the limits as they were', async () => {
  const withInterest = await getLoans()
  tracking = []
  expect(await getLoans()).toEqual({
    ...withInterest,
    currentMarginInterest: 0,
  })
})
