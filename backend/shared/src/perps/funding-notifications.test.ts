import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import { HOUR_MS } from 'common/util/time'
import { updatePerps } from '../../../scheduler/src/jobs/update-perps'
import { insertNotificationToSupabase } from 'shared/supabase/notifications'

jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
  getPrivateUser: async (userId: string) => ({
    notificationPreferences:
      userId === 'muted'
        ? { opt_out_all: [], perp_funding_close: [] }
        : { opt_out_all: [] },
  }),
}))
jest.mock('shared/supabase/notifications', () => ({
  insertNotificationToSupabase: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    manyOrNone: async () => [
      {
        data: {
          id: 'contract',
          question: 'BTC',
          slug: 'btc',
          createdTime: Date.now() - 2 * HOUR_MS,
          oracleFeedId: 'btc-usd',
          maxOraclePriceAgeMs: HOUR_MS,
        },
      },
    ],
    oneOrNone: async () => null,
  }),
}))
jest.mock('shared/oracle-feeds', () => ({
  getOracleFeed: () => ({ staleAfterMs: HOUR_MS }),
}))
jest.mock('shared/perps/engine', () => ({
  getLatestOraclePriceForFeed: async () => ({ ts: Date.now(), price: 119 }),
  runOracleUpdate: async () => null,
  runFunding: async () => ({
    fundingEvent: { oraclePrice: 120 },
    fundingLiquidations: [
      {
        userId: 'liquidated',
        direction: 'long',
        size: 1250,
        originalCostBasis: 55,
        liquidationPrice: 120,
      },
    ],
    fundingCloses: ['closed', 'muted'].map((userId) => ({
      position: {
        userId,
        direction: 'long',
        size: 1000,
        originalCostBasis: 10,
      },
      charge: 12,
      payout: 198,
    })),
    adlAdjusted: [],
    adlSettled: [],
  }),
}))

it('notifies funding exits at the locked mark and respects funding close preferences', async () => {
  const defaults = getDefaultNotificationPreferences()
  expect(defaults.perp_funding_close).toEqual(defaults.perp_liquidation)
  await updatePerps()
  const notifications = jest
    .mocked(insertNotificationToSupabase)
    .mock.calls.map(([n]) => n)
  expect(notifications).toMatchObject([
    {
      reason: 'perp_liquidation',
      sourceContractId: 'contract',
      userId: 'liquidated',
      data: {
        cause: 'funding',
        direction: 'long',
        oraclePrice: 120,
        liquidationPrice: 120,
      },
    },
    {
      reason: 'perp_funding_close',
      sourceContractId: 'contract',
      userId: 'closed',
      data: {
        direction: 'long',
        oraclePrice: 120,
        fundingCharge: 12,
        payout: 198,
      },
    },
  ])
  // The price did not move, so the liquidation must not blame it.
  expect(notifications[0].sourceText).toMatch(/to funding payments\.$/)
  expect(notifications[0].sourceText).not.toMatch(/price hit/)
})
