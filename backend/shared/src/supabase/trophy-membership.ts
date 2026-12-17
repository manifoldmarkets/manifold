import { getBanTypesForAction, isUserBanned } from 'common/ban-utils'
import { BANNED_TRADING_USER_IDS } from 'common/envs/constants'
import {
  getActivePaidSupporterEntitlement,
  GrantSupporterRow,
  PendingMembershipReward,
  paidMembershipTier,
} from 'common/membership-grants'
import {
  compareMembershipPrizes,
  MEMBER_REWARD_SOURCE_ID,
} from 'common/membership-prize'
import { SupporterTier, TIER_ORDER } from 'common/supporter-config'
import { getTrophyPrizeStanding, resolveTrophyPrizeTier } from 'common/trophies'
import { User, UserBan } from 'common/user'
import { DAY_MS } from 'common/util/time'
import { SupabaseDirectClient, SupabaseTransaction } from './init'

// Accounts banned from trading before user_bans existed. They have no ban
// row, so every payout path checks the list as well: no prizes, as for bots.
export const isLegacyBannedTrader = (userId: string) =>
  BANNED_TRADING_USER_IDS.includes(userId)

type BonusEligibility = NonNullable<User['bonusEligibility']>
const BONUS_ELIGIBILITY_VALUES: BonusEligibility[] = [
  'verified',
  'grandfathered',
  'eligible',
  'ineligible',
  'requires_verification',
]

export const parseBonusEligibility = (value: string | null) =>
  BONUS_ELIGIBILITY_VALUES.find((v) => v === value)

type PendingRow = {
  has_grant: boolean
  trophy_id: string
  milestone_id: string
  membership_tier: SupporterTier
  membership_days: number
}

// Both the owner preview and settlement use the same eligibility, Member
// tier and stable priority. Only settlement locks the rows and writes outcomes.
export async function readPendingMembershipPrizes(
  tx: SupabaseTransaction,
  userId: string,
  paid: GrantSupporterRow | null,
  now: number,
  lock = false
) {
  const pending = await tx.manyOrNone<PendingRow>(
    `select r.trophy_id, r.milestone_id, r.membership_tier, r.membership_days,
       exists (select 1 from membership_grants g where g.user_id = r.user_id
         and g.source = 'trophy' and g.source_id = r.trophy_id || '/' || r.milestone_id) as has_grant
     from user_trophy_rewards r where r.user_id = $1 and r.membership_status = 'pending'
     order by r.created_time, r.trophy_id, r.milestone_id ${
       lock ? 'for update of r' : ''
     }`,
    [userId]
  )
  const ungranted = pending.filter((r) => !r.has_grant)
  const verdict = ungranted.length
    ? await canStillGrantMembership(tx, userId)
    : 'grant'
  const refused: { trophyId: string; rewardId: string }[] = []
  const grants: PendingMembershipReward[] = []
  let held = false
  const member = getActivePaidSupporterEntitlement(paid ? [paid] : [], now)
  for (const row of ungranted) {
    const { trophy_id: trophyId, milestone_id: rewardId } = row
    if (verdict === 'refuse') {
      refused.push({ trophyId, rewardId })
      continue
    }
    const sourceId = `${trophyId}/${rewardId}`
    const isMember = sourceId === MEMBER_REWARD_SOURCE_ID
    if (verdict === 'hold' || (isMember && !member)) {
      held = true
      continue
    }
    const tier = isMember
      ? paidMembershipTier(member, now)
      : row.membership_tier
    const days = row.membership_days
    if (
      !tier ||
      !TIER_ORDER.includes(tier) ||
      !Number.isSafeInteger(days * DAY_MS) ||
      days <= 0
    )
      throw new Error('Invalid pending trophy membership prize')
    grants.push({ tier, days, sourceId })
  }
  return {
    grants: grants.sort(compareMembershipPrizes),
    held,
    refused,
    hasPendingRewards: ungranted.length > 0,
  }
}

/**
 * Check claim eligibility again inside the grant transaction. A flag or a
 * bonus block holds the days until it clears. Other refusals are final.
 */
async function canStillGrantMembership(
  pg: SupabaseDirectClient,
  userId: string
): Promise<'grant' | 'hold' | 'refuse'> {
  if (isLegacyBannedTrader(userId)) return 'refuse'
  const user = await pg.oneOrNone<{
    bonus_eligibility: string | null
    is_bot: boolean
    user_deleted: boolean
  }>(
    `select data->>'bonusEligibility' as bonus_eligibility,
       coalesce(is_bot, false) as is_bot,
       coalesce((data->>'userDeleted')::boolean, false) as user_deleted
     from users where id = $1`,
    [userId]
  )
  if (!user || user.is_bot || user.user_deleted) return 'refuse'

  const bans = await pg.manyOrNone<UserBan>(
    `select * from user_bans where user_id = $1 and ended_at is null
       and (end_time is null or end_time > now())`,
    [userId]
  )
  const banned = getBanTypesForAction('claimTrophy').some((type) =>
    isUserBanned(bans, type)
  )
  if (banned) return 'refuse'

  // A subscription must never lift a flag or bonus block for free days.
  const bonusEligibility = parseBonusEligibility(user.bonus_eligibility)
  const standing = getTrophyPrizeStanding(
    resolveTrophyPrizeTier({ entitlements: undefined, bonusEligibility })
  )
  return standing.membership ? 'grant' : 'hold'
}
