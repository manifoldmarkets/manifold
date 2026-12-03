import { APIError, AuthedUser } from 'api/helpers/endpoint'
import {
  TrophyClaim,
  TrophyMilestoneRef,
  TrophyPaidPrize,
  getAutomaticClaims,
  getNoPrizeMilestones,
  isRankPrizeRewardId,
  mergeTrophyClaims,
  starterTrophiesLaunched,
} from 'common/trophies'
import { getRecordedPrize } from 'common/trophy-prizes'
import { SupabaseDirectClient } from 'shared/supabase/init'

// The page sends the profile it is changing. A session that switched accounts
// after the page loaded must not change the other account's trophies.
export function assertOwnProfile(userId: string, auth: AuthedUser) {
  if (userId !== auth.uid) {
    throw new APIError(
      403,
      'You are signed in as a different account. Reload the page.'
    )
  }
}

type TrophyClaimRow = {
  trophy_id: string
  milestone_id: string
  claimed_time: Date
}

export const convertTrophyClaim = (row: TrophyClaimRow): TrophyClaim => ({
  trophyId: row.trophy_id,
  milestoneId: row.milestone_id,
  claimedTime: new Date(row.claimed_time).valueOf(),
})

// The stored claims and the automatic ones (getAutomaticClaims).
export async function getTrophyClaims(
  pg: SupabaseDirectClient,
  userId: string
): Promise<TrophyClaim[]> {
  return (await readTrophyClaims(pg, userId)).claims
}

// Stored claims are the account's own doing. Automatic ones are the Account
// Age milestones an older account reached before launch: no evidence of a
// private stat, and paid nothing.
export async function readTrophyClaims(
  pg: SupabaseDirectClient,
  userId: string
): Promise<{
  stored: TrophyClaim[]
  automatic: TrophyClaim[]
  claims: TrophyClaim[]
}> {
  const rows = await pg.manyOrNone<TrophyClaimRow>(
    `select trophy_id, milestone_id, claimed_time
     from user_trophy_milestones
     where user_id = $1
     order by claimed_time, trophy_id, milestone_id`,
    [userId]
  )
  const user = await pg.oneOrNone<{ created_time: Date }>(
    `select created_time from users where id = $1`,
    [userId]
  )
  const stored = rows.map(convertTrophyClaim)
  const automatic = user
    ? getAutomaticClaims(new Date(user.created_time).valueOf())
    : []
  return { stored, automatic, claims: mergeTrophyClaims(stored, automatic) }
}

export const holdsMilestone = (
  claims: TrophyMilestoneRef[],
  trophyId: string,
  milestoneId: string
) =>
  claims.some((c) => c.trophyId === trophyId && c.milestoneId === milestoneId)

export async function getShowcasePins(
  pg: SupabaseDirectClient,
  userId: string
): Promise<string[] | null> {
  const row = await pg.oneOrNone<{ pins: string[] }>(
    `select pins from user_showcase where user_id = $1`,
    [userId]
  )
  return row ? row.pins : null
}

// Milestones whose prize has been paid. The table also holds rank title
// prizes, which aren't milestones.
export async function getRewardedMilestones(
  pg: SupabaseDirectClient,
  userId: string
): Promise<TrophyMilestoneRef[]> {
  const rows = await pg.manyOrNone<{ trophy_id: string; milestone_id: string }>(
    `select trophy_id, milestone_id from user_trophy_rewards where user_id = $1`,
    [userId]
  )
  return rows
    .filter((r) => !isRankPrizeRewardId(r.milestone_id))
    .map((r) => ({ trophyId: r.trophy_id, milestoneId: r.milestone_id }))
}

// What each paid milestone gave, for its owner's cards. Rows from before
// prizes were recorded (starter mana on dev) have no amounts and are left out.
export async function getPaidMilestonePrizes(
  pg: SupabaseDirectClient,
  userId: string
): Promise<TrophyPaidPrize[]> {
  const rows = await pg.manyOrNone<{
    trophy_id: string
    milestone_id: string
    mana: string
    freezes: number | null
    membership_tier: string | null
    membership_days: number | null
    membership_status: string
    membership_outcome: string | null
    membership_granted_ms: string | null
  }>(
    `select trophy_id, milestone_id, mana, freezes, membership_tier,
       membership_days, membership_status, membership_outcome,
       membership_granted_ms
     from user_trophy_rewards
     where user_id = $1 and mana is not null`,
    [userId]
  )
  return rows
    .filter((r) => !isRankPrizeRewardId(r.milestone_id))
    .map((r) => ({
      trophyId: r.trophy_id,
      milestoneId: r.milestone_id,
      prize: getRecordedPrize({
        mana: r.mana,
        freezes: r.freezes,
        membershipTier: r.membership_tier,
        membershipDays: r.membership_days,
        membershipStatus: r.membership_status,
        membershipOutcome: r.membership_outcome,
        membershipGrantedMs: r.membership_granted_ms,
      }),
    }))
}

// The marker commits with the historical claims and zero-prize rows, so a
// request that sees it can safely offer all the remaining starter prizes.
export async function getStarterTrophyAccess(
  pg: SupabaseDirectClient,
  userId: string
) {
  const user = await pg.oneOrNone<{ created_time: Date; processed: boolean }>(
    `select u.created_time,
       exists (select 1 from trophy_starter_backfill b where b.user_id = u.id) as processed
     from users u where u.id = $1`,
    [userId]
  )
  if (!user) return null
  const isStarterAccount = starterTrophiesLaunched(
    new Date(user.created_time).valueOf()
  )
  return {
    isStarterAccount,
    noPrize: getNoPrizeMilestones(new Date(user.created_time).valueOf()),
    starterReady:
      starterTrophiesLaunched() && (isStarterAccount || user.processed),
  }
}
