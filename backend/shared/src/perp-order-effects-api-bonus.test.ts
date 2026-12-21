const quietLog = () =>
  Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  })
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({ getUser: jest.fn(), log: quietLog() }))
jest.mock('shared/txn/run-txn', () => ({
  runTxnOutsideBetQueue: jest.fn(async () => ({})),
}))
jest.mock('shared/supabase/users', () => ({ broadcastUserUpdates: jest.fn() }))
jest.mock('shared/notifications/perps', () => ({
  createPerpOrderFailedNotification: jest.fn(),
}))

import { internalPerpOrderEffects } from 'api/internal-perp-order-effects'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { getUser } from 'shared/utils'

const SECRET = 'secret'

// A trader's first filled order on a public perp, and the database's answers
// to the handler's reads.
const useOrder = (isApi: boolean) => {
  const order = {
    id: 'order1',
    user_id: 'trader',
    contract_id: 'perp1',
    status: 'filled',
    request: {},
    is_api: isApi,
    result: { kind: 'trade', isNewUniqueBettor: true },
    error: null,
    completed_time: new Date().toISOString(),
  }
  const contract = {
    id: 'perp1',
    mechanism: 'perp',
    creatorId: 'creator',
    visibility: 'public',
    poolLong: 5000,
    poolShort: 5000,
  }
  const read = jest.fn(async (query: string) =>
    query.includes('from perp_orders')
      ? order
      : query.includes('from contracts')
      ? { data: contract }
      : null
  )
  const tx = { oneOrNone: read, none: jest.fn(async () => null) }
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    tx: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    oneOrNone: jest.fn(async () => null),
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  jest
    .mocked(getUser)
    .mockImplementation(
      async (id: string) =>
        ({ id, username: id } as unknown as Awaited<ReturnType<typeof getUser>>)
    )
  return { tx }
}

const run = () =>
  (
    internalPerpOrderEffects as unknown as (body: {
      apiSecret: string
      orderIds: string[]
    }) => Promise<{ processed: number }>
  )({ apiSecret: SECRET, orderIds: ['order1'] })

// A trader's first perp order pays the market's creator a bonus, unless it
// came through the API, as for a bet.
describe("a perp creator's bonus for a new trader", () => {
  const saved = process.env.API_SECRET
  beforeAll(() => (process.env.API_SECRET = SECRET))
  afterAll(() => {
    if (saved === undefined) delete process.env.API_SECRET
    else process.env.API_SECRET = saved
  })
  beforeEach(() => jest.clearAllMocks())

  it('is paid for an order placed on the site', async () => {
    useOrder(false)
    expect(await run()).toEqual({ processed: 1 })
    expect(jest.mocked(runTxnOutsideBetQueue)).toHaveBeenCalledTimes(1)
    expect(jest.mocked(runTxnOutsideBetQueue).mock.calls[0][1]).toMatchObject({
      category: 'UNIQUE_BETTOR_BONUS',
      toId: 'creator',
    })
  })

  it('is not paid for an order placed through the API', async () => {
    const { tx } = useOrder(true)
    expect(await run()).toEqual({ processed: 1 })
    expect(jest.mocked(runTxnOutsideBetQueue)).not.toHaveBeenCalled()
    // The order is still marked handled.
    expect(
      tx.none.mock.calls.some((call) =>
        String((call as unknown[])[0]).includes('participation_applied_at')
      )
    ).toBe(true)
  })
})
