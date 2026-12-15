import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { useMembershipGrants } from 'web/components/shop/supporter/membership-grants'

import { BANNED_TRADING_USER_IDS } from 'common/envs/constants'
import {
  TrophyPrizeAccount,
  getNoPrizeMilestones,
  getTrophyFreezeRoom,
  getTrophyPrizeStanding,
  starterTrophiesLaunched,
  resolveTrophyPrizeTier,
} from 'common/trophies'
import { useUser } from 'web/hooks/use-user'

/**
 * What the signed-in account collects of a trophy prize: claim-trophy applies
 * the same rules. Undefined when signed out, and for the accounts that get no
 * prizes: bots, and those on the old trading ban list.
 */
export function useTrophyPrizeSnapshot() {
  const user = useUser()
  const getsNoPrizes =
    !user || !!user.isBot || BANNED_TRADING_USER_IDS.includes(user.id)
  const createdTime = user?.createdTime
  const entitlements = user?.entitlements
  const bonusEligibility = user?.bonusEligibility
  const heldFreezes = user?.streakForgiveness ?? 0
  // The provider wraps every page. Fetch the private view only when the
  // owner's tab or a new membership unlock actually needs it.
  const [requested, setRequested] = useState(false)
  const requestGrants = useCallback(() => setRequested(true), [])
  const { view, loading, refresh, error } = useMembershipGrants(
    requested && !getsNoPrizes ? user : undefined
  )
  const account = useMemo<TrophyPrizeAccount | undefined>(() => {
    if (getsNoPrizes || createdTime === undefined) return undefined
    const tier = resolveTrophyPrizeTier({ entitlements, bonusEligibility })
    return {
      isStarterAccount: starterTrophiesLaunched(createdTime),
      noPrize: getNoPrizeMilestones(createdTime),
      standing: getTrophyPrizeStanding(tier),
      entitlements,
      grants: view,
      grantsLoading: !view || loading,
      grantsError: !!error,
      freezeRoom: getTrophyFreezeRoom(heldFreezes),
    }
  }, [
    getsNoPrizes,
    createdTime,
    entitlements,
    bonusEligibility,
    heldFreezes,
    view,
    loading,
    error,
  ])
  return useMemo(
    () => ({ account, requestGrants, refresh, error }),
    [account, requestGrants, refresh, error]
  )
}

export const TrophyPrizeContext = createContext<ReturnType<
  typeof useTrophyPrizeSnapshot
> | null>(null)

export function useTrophyPrizeAccount(isOwner: boolean) {
  const snapshot = useContext(TrophyPrizeContext)
  const request = snapshot?.requestGrants
  useEffect(() => {
    if (isOwner) request?.()
  }, [isOwner, request])
  return isOwner ? snapshot : null
}

/** Whether the account's standing lets it collect anything at all. */
export const collectsTrophyPrizes = (account: TrophyPrizeAccount | undefined) =>
  !!account &&
  (account.standing.manaMultiplier > 0 ||
    account.standing.freezes ||
    account.standing.membership)
