import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { APIHandler } from 'api/helpers/endpoint'
import {
  isEligibleRelatedMarket,
  materializeEligibleRelatedMarkets,
} from 'common/related-markets'
import { convertContract } from 'common/supabase/contracts'
import { HOUR_MS } from 'common/util/time'
import { log } from 'shared/monitoring/log'
import { getContractsDirect } from 'shared/supabase/contracts'
import { RELATED_MARKETS_BY_GROUP_SQL } from 'shared/supabase/related-markets-by-group'
import { cleanContractForStaticProps } from 'api/get-related-markets'

type cacheType = {
  groupContractIds: string[]
  lastUpdated: number
}
const cachedRelatedMarkets = new Map<string, cacheType>()

export const getRelatedMarketsByGroup: APIHandler<
  'get-related-markets-by-group'
> = async (props) => {
  const { contractId, limit, offset } = props
  const key = `related-markets-by-group:v2:${contractId}:offset:${offset}:limit:${limit}`
  const pg = createSupabaseDirectClient()
  const cachedResults = cachedRelatedMarkets.get(key)
  if (cachedResults && cachedResults.lastUpdated > Date.now() - HOUR_MS) {
    return refreshedRelatedMarkets(contractId, cachedResults, pg)
  }

  const groupContracts = await pg.map(
    RELATED_MARKETS_BY_GROUP_SQL,
    [contractId, limit, offset],
    convertContract
  )
  const eligibleGroupContracts = groupContracts.filter((contract) =>
    isEligibleRelatedMarket(contract)
  )

  cachedRelatedMarkets.set(key, {
    groupContractIds: eligibleGroupContracts.map((contract) => contract.id),
    lastUpdated: Date.now(),
  })
  return {
    groupContracts: eligibleGroupContracts,
  }
}

const refreshedRelatedMarkets = async (
  contractId: string,
  cachedResults: cacheType,
  pg: SupabaseDirectClient
) => {
  log('returning cached related markets', { contractId })
  const refreshedContracts = await getContractsDirect(
    cachedResults.groupContractIds,
    pg
  )
  const eligibleContracts = materializeEligibleRelatedMarkets(
    cachedResults.groupContractIds,
    refreshedContracts
  )
  return {
    groupContracts: eligibleContracts.map(cleanContractForStaticProps),
  }
}
