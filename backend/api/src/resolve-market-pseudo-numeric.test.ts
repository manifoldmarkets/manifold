// A pseudo-numeric market shows the value it resolved to, so its payout
// probability comes from that value and the market's range. Before, the
// probabilityInt sent alongside it was trusted, so the two could disagree.
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_: string, fn: unknown) => fn,
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getUser: jest.fn(),
  isProd: () => false,
  log: Object.assign(jest.fn(), { warn: jest.fn() }),
  revalidateContractStaticProps: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/resolve-market-helpers', () => ({
  resolveMarketHelper: jest.fn(),
}))
jest.mock('shared/helpers/auth', () => ({
  throwErrorIfNotAdmin: jest.fn(),
  throwErrorIfNotMod: jest.fn(),
}))
jest.mock('shared/helpers/fn-queue', () => ({ betsQueue: {} }))
jest.mock('shared/notifications/perps', () => ({}))
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('shared/record-contract-edit', () => ({}))
jest.mock('shared/create-notification', () => ({}))
jest.mock('shared/helpers/user-contract-metrics', () => ({}))
jest.mock('shared/websockets/helpers', () => ({}))

import { Contract } from 'common/contract'
import { getResolutionParams } from './resolve-market'

const market = (props: Partial<Contract> = {}) =>
  ({
    id: 'c1',
    outcomeType: 'PSEUDO_NUMERIC',
    mechanism: 'cpmm-1',
    min: 0,
    max: 200,
    isLogScale: false,
    ...props,
  } as unknown as Contract)

const resolve = (contract: Contract, props: Record<string, unknown>) =>
  getResolutionParams(contract, { contractId: 'c1', ...props } as never)

describe('pseudo-numeric MKT resolution', () => {
  it('pays out at the probability the value maps to', () => {
    expect(resolve(market(), { outcome: 'MKT', value: 50 })).toMatchObject({
      outcome: 'MKT',
      value: 50,
      probabilityInt: 25,
    })
  })

  it('ignores a probabilityInt that disagrees with the value', () => {
    // The API docs gave a 0-1 fraction here, read by the server as a percent.
    expect(
      resolve(market(), { outcome: 'MKT', value: 100, probabilityInt: 0.5 })
    ).toMatchObject({ value: 100, probabilityInt: 50 })
  })

  it('pays a value outside the range at the nearest end', () => {
    expect(
      resolve(market(), { outcome: 'MKT', value: 250, probabilityInt: 100 })
    ).toMatchObject({ value: 250, probabilityInt: 100 })
    expect(resolve(market(), { outcome: 'MKT', value: -5 })).toMatchObject({
      value: -5,
      probabilityInt: 0,
    })
  })

  it('uses the log scale when the market has one', () => {
    const params = resolve(market({ min: 0, max: 999, isLogScale: true }), {
      outcome: 'MKT',
      value: 9,
    } as never)
    expect(params.probabilityInt).toBeCloseTo(100 / 3)
  })

  it('still cancels without a value', () => {
    expect(resolve(market(), { outcome: 'CANCEL' })).toMatchObject({
      outcome: 'CANCEL',
    })
  })
})
