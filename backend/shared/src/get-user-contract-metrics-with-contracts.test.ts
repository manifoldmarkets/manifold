jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({
  getContractPrivacyWhereSQLFilter: () => 'true',
}))
jest.mock('shared/utils', () => ({
  prefixedContractColumnsToSelect: 'c.data',
}))

import { getUserContractMetricsWithContracts } from 'api/get-user-contract-metrics-with-contracts'
import { CPMMContract } from 'common/contract'
import { getSaleResult } from 'common/sell-bet'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { getSportsLeagueLabel } from 'common/sports-league-label'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const getMetrics = getUserContractMetricsWithContracts as (
  props: Parameters<typeof getUserContractMetricsWithContracts>[0]
) => ReturnType<typeof getUserContractMetricsWithContracts>

it.each([
  ['odds:americanfootball_nfl:game', 'NFL', 'NFL'],
  ['537327', 'FIFA World Cup', 'WC26'],
])(
  'preserves the profile league label for %s',
  async (eventId, league, label) => {
    const row = {
      contract: {
        data: {
          id: 'game',
          creatorId: MANIFOLD_SPORTS_USER_IDS[0],
          question: 'Home vs Away',
          mechanism: 'cpmm-multi-1',
          outcomeType: 'MULTIPLE_CHOICE',
          sportsEventId: eventId,
          sportsLeague: league,
          answers: [],
        },
        importance_score: 0,
        token: 'MANA',
      },
      metrics: [],
    }
    const map = jest.fn(
      async (
        _query: string,
        _values: unknown,
        convert: (value: typeof row) => unknown
      ) => [convert(row)]
    )
    jest.mocked(createSupabaseDirectClient).mockReturnValue({
      map,
    } as unknown as ReturnType<typeof createSupabaseDirectClient>)

    const response = await getMetrics({ userId: 'bettor', limit: 100 })
    const { contracts } = 'result' in response ? response.result : response

    expect(contracts).toHaveLength(1)
    expect(getSportsLeagueLabel(contracts[0])).toBe(label)
  }
)

// The profile trades table hands these contracts to the sell panel, which
// prices the sale with getSaleResult. The endpoint sends only the fields the
// table shows, so the sell panel has to work from those.
describe.each(['YES', 'NO'] as const)(
  'selling %s from the profile trades table',
  (outcome) => {
    const market = {
      id: 'binary',
      slug: 'binary',
      creatorId: 'creator',
      creatorName: 'Creator',
      creatorUsername: 'creator',
      question: 'Will it happen?',
      visibility: 'public',
      closeTime: 4102444800000,
      isResolved: false,
      mechanism: 'cpmm-1',
      outcomeType: 'BINARY',
      pool: { YES: 1200, NO: 800 },
      p: 0.45,
      prob: 0.35,
      probChanges: { day: 0, week: 0, month: 0 },
      totalLiquidity: 1000,
      volume24Hours: 0,
      collectedFees: { creatorFee: 2, platformFee: 3, liquidityFee: 4 },
    } as unknown as CPMMContract

    // 0 is what the sell panel prices while its input is empty.
    it.each([0, 1, 50, 400])('prices a sale of %s shares', async (shares) => {
      const row = {
        contract: { data: market, importance_score: 0, token: 'MANA' },
        metrics: [],
      }
      const map = jest.fn(
        async (
          _query: string,
          _values: unknown,
          convert: (value: typeof row) => unknown
        ) => [convert(row)]
      )
      jest.mocked(createSupabaseDirectClient).mockReturnValue({
        map,
      } as unknown as ReturnType<typeof createSupabaseDirectClient>)

      const response = await getMetrics({ userId: 'bettor', limit: 100 })
      const { contracts } = 'result' in response ? response.result : response
      const listed = contracts[0] as CPMMContract

      const sale = getSaleResult(listed, shares, outcome, [], {})
      const onMarketPage = getSaleResult(market, shares, outcome, [], {})

      expect(Number.isFinite(sale.saleValue)).toBe(true)
      expect(sale.saleValue).toBe(onMarketPage.saleValue)
      expect(sale.initialProb).toBe(onMarketPage.initialProb)
      expect(sale.resultProb).toBe(onMarketPage.resultProb)
      expect(sale.fees).toEqual(onMarketPage.fees)
    })
  }
)
