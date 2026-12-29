// A bet its user can't afford is refused before the market is loaded: the
// market, its answers, its open limit orders and the makers' metrics are the
// expensive part, and a bot sending such bets nonstop paid for them each time.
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
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  SERIAL_MODE: {},
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('shared/audit-events', () => ({
  trackPublicAuditBetEvent: jest.fn(),
}))
jest.mock('shared/helpers/auth', () => ({ throwErrorIfNotAdmin: jest.fn() }))
jest.mock('shared/helpers/user-contract-loans', () => ({
  getLoanTrackingRows: jest.fn(),
  upsertLoanTrackingQuery: jest.fn(),
}))
jest.mock('api/on-create-bet', () => ({ onCreateBets: jest.fn() }))
jest.mock('api/redeem-shares', () => ({ redeemShares: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedAnswers: jest.fn(),
  broadcastUpdatedContract: jest.fn(),
}))

import { placeBet } from 'api/place-bet'
import { betsQueue } from 'shared/helpers/fn-queue'
import { log } from 'shared/monitoring/log'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const UID = 'bettor'
const MARKET_LOADED = 'the market was loaded'

let balance: number | undefined
// The balance lookup is the only single-row read; the market load is the only
// multi-statement one, and stops the bet here so nothing after it runs.
const pg = {
  oneOrNone: jest.fn(async (_sql: string, _values: unknown[]) =>
    balance === undefined ? null : { balance }
  ),
  multi: jest.fn(async (_sql: string) => {
    throw new Error(MARKET_LOADED)
  }),
}

const bet = (props: { deps?: string[]; dryRun?: boolean } = {}) =>
  placeBet(
    { contractId: 'market', amount: 10, outcome: 'YES', ...props },
    { uid: UID, creds: { kind: 'key', data: 'key' } },
    {} as Parameters<typeof placeBet>[2]
  )

beforeEach(() => {
  jest.clearAllMocks()
  balance = 100
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})

const paths: [string, { deps?: string[]; dryRun?: boolean }][] = [
  ['without deps', {}],
  ['with deps', { deps: ['maker'] }],
  ['as a dry run', { dryRun: true }],
]

describe.each(paths)('a bet sent %s', (_name, props) => {
  it('is refused before the market is loaded when over the balance', async () => {
    balance = 9.99
    await expect(bet(props)).rejects.toMatchObject({
      code: 403,
      message: 'Insufficient balance.',
    })
    expect(pg.oneOrNone).toHaveBeenCalledWith(expect.any(String), [UID])
    expect(pg.multi).not.toHaveBeenCalled()
    // Names the account: the logged error doesn't.
    expect(log.info).toHaveBeenCalledWith(expect.any(String), {
      uid: UID,
      amount: 10,
    })
  })

  it.each([
    ['exactly the balance', 10],
    ['less than the balance', 10.01],
  ])('goes on to the market when it is %s', async (_case, value) => {
    balance = value
    await expect(bet(props)).rejects.toThrow(MARKET_LOADED)
  })

  it('leaves a missing user to the load that reports it', async () => {
    balance = undefined
    await expect(bet(props)).rejects.toThrow(MARKET_LOADED)
  })
})

it('sees the balance left by a sale the bet waited behind', async () => {
  balance = 0
  let finishSale = () => {}
  const sale = betsQueue.enqueueFn(async () => {
    await new Promise<void>((resolve) => (finishSale = resolve))
    balance = 50
  }, [UID, 'another-market'])
  const placed = bet({ deps: [] })
  const outcome = expect(placed).rejects.toThrow(MARKET_LOADED)

  await new Promise((resolve) => setImmediate(resolve))
  expect(pg.oneOrNone).not.toHaveBeenCalled()

  finishSale()
  await sale
  await outcome
})
