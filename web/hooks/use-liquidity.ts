import { LiquidityProvision } from 'common/liquidity-provision'
import { useEffect, useState } from 'react'
import { getLiquidityDocs } from 'web/lib/supabase/liquidity'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useIsPageVisible } from './use-page-visible'

// The market's liquidity rows, fetched again on a new subsidy and whenever
// `revision` changes. Pass something that changes with the market's pools
// and pending liquidity: the drizzle rewrites the rows (their pending and LP
// shares) as it puts pending liquidity in, and announces only the pools.
export const useLiquidity = (
  contractId: string,
  revision?: string,
  enabled = true
) => {
  const [liquidities, setLiquidities] = useState<
    LiquidityProvision[] | undefined
  >(undefined)

  const isPageVisible = useIsPageVisible()

  useEffect(() => {
    if (isPageVisible && enabled) {
      getLiquidityDocs(contractId).then(setLiquidities)
    }
  }, [contractId, isPageVisible, revision, enabled])

  useApiSubscription({
    topics: [`contract/${contractId}/new-subsidy`],
    onBroadcast: () => {
      getLiquidityDocs(contractId).then((liqs) => {
        if (liqs) setLiquidities(liqs)
      })
    },
    enabled,
  })

  return liquidities
}
