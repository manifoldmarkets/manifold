import type { APIResponse } from 'common/api/schema'
import {
  getTrophyClaimPrize,
  TrophyClaimPrize,
  TrophyMilestonePair,
  TrophyMilestoneRef,
  TrophyPrizeAccount,
} from 'common/trophies'
import { addPrizeTotals, EMPTY_PRIZE_TOTAL } from 'common/trophy-prizes'

// A claim includes all lower tiers. Keep the first trophy's position even
// when a higher tier occurs later in the onboarding order.
export function getTrophyClaimTargets(ready: TrophyMilestonePair[]) {
  const highest = new Map<string, TrophyMilestonePair>()
  for (const pair of ready) {
    const previous = highest.get(pair.definition.id)
    if (!previous || previous.milestone.threshold < pair.milestone.threshold)
      highest.set(pair.definition.id, pair)
  }
  return [...highest.values()]
}

// Use the same highest tiers as the requests (including any unpaid lower
// tiers), but share the account's remaining freeze capacity across them.
export function previewTrophyClaims(
  targets: TrophyMilestonePair[],
  rewarded: TrophyMilestoneRef[],
  account?: TrophyPrizeAccount
) {
  if (!account) return EMPTY_PRIZE_TOTAL
  let freezeRoom = account.freezeRoom
  return addPrizeTotals(
    targets.map(({ definition, milestone }) => {
      const prize = getTrophyClaimPrize(definition, milestone, rewarded, {
        ...account,
        freezeRoom,
      })
      if (freezeRoom !== undefined) freezeRoom -= prize.freezes
      return prize
    })
  )
}

type ClaimResponse = APIResponse<'claim-trophy'>

// The server settles membership and freeze capacity on each request. Run
// them in order and use the last successful account snapshot, even if a
// later trophy fails. Only newly claimed tiers and actual payouts add up.
export async function claimTrophies(
  targets: TrophyMilestoneRef[],
  claim: (target: TrophyMilestoneRef) => Promise<ClaimResponse>
) {
  let last: (ClaimResponse & TrophyMilestoneRef) | undefined
  const newlyClaimed: ClaimResponse['newlyClaimed'] = []
  const prize: TrophyClaimPrize = { mana: 0, freezes: 0, membership: [] }
  const failures: { target: TrophyMilestoneRef; message: string }[] = []
  for (const target of targets) {
    try {
      last = { ...target, ...(await claim(target)) }
    } catch (error) {
      failures.push({
        target,
        message: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    newlyClaimed.push(...last.newlyClaimed)
    // Older API versions only reported mana.
    const mana = last.prize?.mana ?? last.rewardAmount
    const freezes = last.prize?.freezes ?? 0
    if (Number.isFinite(mana)) prize.mana += mana
    if (Number.isFinite(freezes)) prize.freezes += freezes
    prize.membership.push(...(last.prize?.membership ?? []))
  }
  return { last, newlyClaimed, prize, failures }
}
