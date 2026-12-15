import { createContext, useContext, useEffect } from 'react'

import { Contract } from 'common/contract'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import { useLiveContractWithStatus } from 'web/hooks/use-contract'

export const HideHomeMarket = createContext<(id: string) => void>(
  () => undefined
)

export const hiddenTopic = (market: { groupSlugs?: string[] }) =>
  market.groupSlugs?.some((slug) => HIDE_FROM_NEW_USER_SLUGS.includes(slug))

// Tell the parent too, so repeats, carousel controls and row counts stay in sync.
export function useHomeContract(initial: Contract) {
  // A previous page can leave an older copy in the market cache.
  const { contract: live, hasLoaded } = useLiveContractWithStatus(initial)
  const contract = hasLoaded ? live : initial
  const hide = useContext(HideHomeMarket)
  const {
    id,
    closeTime,
    homePageScoreAdjustment,
    homePageScoreAdjustmentExpiresAt,
  } = contract
  const hidden =
    contract.isResolved ||
    contract.deleted ||
    contract.visibility !== 'public' ||
    hiddenTopic(contract) ||
    ((homePageScoreAdjustment ?? 0) < 0 &&
      (homePageScoreAdjustmentExpiresAt ?? 0) > Date.now()) ||
    (closeTime != null && closeTime <= Date.now())
  useEffect(() => {
    if (hidden) {
      hide(id)
      return
    }
    if (closeTime == null) return
    const delay = closeTime - Date.now()
    if (delay > 2_147_483_647) return
    const timer = window.setTimeout(() => hide(id), delay)
    return () => window.clearTimeout(timer)
  }, [id, hidden, closeTime, hide])
  return hidden ? undefined : contract
}
