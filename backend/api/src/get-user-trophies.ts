import { APIHandler } from 'api/helpers/endpoint'
import {
  getStarterTrophyAccess,
  getPaidMilestonePrizes,
  getRewardedMilestones,
  getShowcasePins,
  readTrophyClaims,
} from 'api/helpers/trophies'
import {
  RANKED_TROPHY_DEFINITIONS,
  type TrophyRank,
  type TrophyRankPeak,
  getPublicRewarded,
  getPublicStarterStats,
} from 'common/trophies'
import type { League } from 'common/leagues'
import {
  createSupabaseDirectClient,
  READ_ONLY_REPEATABLE_MODE,
} from 'shared/supabase/init'
import { getStarterStats } from 'shared/starter-trophy-stats'
import { getEffectiveCurrentSeason } from 'shared/supabase/leagues'

export const getUserTrophies: APIHandler<'get-user-trophies'> = async (
  { userId },
  auth
) => {
  const pg = createSupabaseDirectClient()
  // A snapshot that sees a pin saved after rollover must also see the new
  // season and the membership that made the pin eligible.
  return pg.tx({ mode: READ_ONLY_REPEATABLE_MODE }, async (tx) => {
    const season = await getEffectiveCurrentSeason(tx)
    const { stored, claims } = await readTrophyClaims(tx, userId)
    const pins = await getShowcasePins(tx, userId)
    const league = await tx.oneOrNone<Pick<League, 'season' | 'division'>>(
      `select season, division from leagues where user_id = $1 and season = $2`,
      [userId, season]
    )
    const access = await getStarterTrophyAccess(tx, userId)
    const stats = access?.starterReady
      ? await getStarterStats(tx, userId)
      : null
    // The endpoint is public. Whether push is on, and whether the account
    // has paid for a membership, are for its owner: anyone else sees only
    // what its own claims already show. An older account holds Getting
    // Started without claiming it, which shows neither.
    const starter =
      stats && auth?.uid !== userId
        ? getPublicStarterStats(stats, stored)
        : stats
    // Every account's milestones pay a prize once. Others don't see a
    // receipt that would show push or a paid membership without a claim.
    const allRewarded = await getRewardedMilestones(tx, userId)
    const rewarded =
      auth?.uid !== userId
        ? getPublicRewarded(allRewarded, stored)
        : allRewarded
    // Only the owner sees prizes, so only the owner gets what each one paid.
    const paidPrizes =
      auth?.uid === userId ? await getPaidMilestonePrizes(tx, userId) : []
    const rankedIds = RANKED_TROPHY_DEFINITIONS.map((def) => def.id)
    const ranks = await tx.manyOrNone<TrophyRank>(
      `select trophy_id as "trophyId", rank, value from trophy_ranks
       where user_id = $1 and trophy_id in ($2:csv)`,
      [userId, rankedIds]
    )
    const rankPeaks = await tx.manyOrNone<TrophyRankPeak>(
      `select trophy_id as "trophyId", best_rank as "bestRank" from user_trophy_rank_peaks
       where user_id = $1 and trophy_id in ($2:csv)`,
      [userId, rankedIds]
    )
    const { computed_time, stored_peak } = await tx.one<{
      computed_time: string | null
      stored_peak: number | null
    }>(
      `select
         (select computed_time from trophy_rank_state where id) as computed_time,
         (select floor(peak_net_worth) from user_net_worth_peaks where user_id = $1) as stored_peak`,
      [userId]
    )
    return {
      claims,
      pins,
      league,
      season,
      starter,
      rewarded,
      paidPrizes,
      ranks,
      rankPeaks,
      ranksComputedTime: computed_time
        ? new Date(computed_time).valueOf()
        : null,
      storedPeakNetWorth: stored_peak,
    }
  })
}
