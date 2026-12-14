// Paying milestone prizes (common/src/trophy-prizes.ts).
//
// A prize is recorded as one user_trophy_rewards row and paid once:
// - payTrophyPrizes runs inside the caller's transaction, with the user's row
//   locked. It inserts the rows, pays mana and freezes for the rows it
//   inserted, and leaves membership days 'pending'.
// - settleTrophyMembershipPrizes takes the user's queue slot after commit.
//   Under one serializable snapshot it checks standing, inserts a grant per
//   part and advances the entire bank. Failures leave the whole batch pending.
//   Both the next claim and the scheduler retry by the same source keys.
//
// Trophy days skip the 30-day holding cap (Tod, 29 Nov): every grant is
// granted in full. Days extend paid time or run as free membership.
// Days that a cap trimmed before this change stay as recorded.

import { sumBy } from 'lodash'

import { getBanTypesForAction, isUserBanned } from 'common/ban-utils'
import { BANNED_TRADING_USER_IDS } from 'common/envs/constants'
import {
  getActivePaidSupporterEntitlement,
  MembershipGrant,
  paidMembershipTier,
  planMembershipBenefit,
} from 'common/membership-grants'
import { compareMembershipPrizes } from 'common/membership-prize'
import { convertEntitlement } from 'common/shop/types'
import {
  EffectiveTier,
  SUPPORTER_ENTITLEMENT_IDS,
  SupporterTier,
  TIER_ORDER,
} from 'common/supporter-config'
import {
  TrophyMembershipOutcome,
  TrophyMembershipResult,
  getTrophyPrizeStanding,
  resolveTrophyPrizeTier,
} from 'common/trophies'
import {
  TrophyMembershipPrize,
  TrophyPrizeTotal,
  getRecordedPrize,
} from 'common/trophy-prizes'
import { TrophyRewardTxn } from 'common/txn'
import { User, UserBan } from 'common/user'
import { DAY_MS } from 'common/util/time'
import {
  advanceGrants,
  grantRetryOptions,
  readDbNowMs,
  runQueuedGrantTransition,
  writeCurrentExpiryNotice,
} from './membership-grants'
import { membershipGrantToken } from './membership-grant-config'
import { log } from './monitoring/log'
import {
  getActiveSupporterEntitlements,
  getSupporterRows,
  getUserEntitlements,
} from './supabase/entitlements'
import { transactWithRetries } from './transact-with-retries'
import {
  SupabaseDirectClient,
  SupabaseDirectClientTimeout,
  SupabaseTransaction,
} from './supabase/init'
import { UserUpdate } from './supabase/users'
import { runTxnOutsideBetQueue } from './txn/run-txn'

export type TrophyPrizeToPay = {
  // user_trophy_rewards.milestone_id
  rewardId: string
  // For the txn description.
  name: string
  // Mana before the account's multiplier, for the txn record.
  baseMana: number
  // What this account collects, after its standing.
  prize: TrophyPrizeTotal
}

type MembershipPart = {
  // null when a 'paid-tier' prize found no paid membership.
  tier: SupporterTier | null
  days: number
  status: 'pending' | 'skipped'
}

type RewardRow = {
  reward_id: string
  name: string
  base_mana: number
  mana: number
  freezes: number
  membership_tier: SupporterTier | null
  membership_days: number | null
  membership_status: 'none' | MembershipPart['status']
}

export type PaidTrophyPrizes = {
  mana: number
  freezes: number
  // Membership days of those prizes, as recorded: 'pending' until granted.
  membership: ({ rewardId: string } & MembershipPart)[]
  // The account's freezes after the payout, when it added any.
  streakForgiveness: number | null
  // Prizes left unpaid because they are days of a paid membership the account
  // doesn't have. They can be collected once it does.
  unpaidForPaidTier: TrophyMembershipPrize[]
}

export const NO_TROPHY_PRIZES_PAID: PaidTrophyPrizes = {
  mana: 0,
  freezes: 0,
  membership: [],
  streakForgiveness: null,
  unpaidForPaidTier: [],
}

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

/**
 * The account's effective tier and what it collects of a prize. A flagged or
 * bonus-blocked account collects nothing, whatever membership it holds, and
 * the prize waits until its standing clears (resolveTrophyPrizeTier,
 * getPrizeStanding).
 *
 * `bonusEligibility` is users.data->>'bonusEligibility'. A payout reads it
 * under the user's row lock.
 */
export async function getAccountPrizeStanding(
  tx: SupabaseDirectClient,
  userId: string,
  bonusEligibility: string | null
) {
  const eligibility = BONUS_ELIGIBILITY_VALUES.find(
    (v) => v === bonusEligibility
  )
  const entitlements = await getActiveSupporterEntitlements(tx, userId)
  const effectiveTier = resolveTrophyPrizeTier({
    entitlements,
    bonusEligibility: eligibility,
  })
  return { effectiveTier, standing: getTrophyPrizeStanding(effectiveTier) }
}

/**
 * Records and pays prizes in the caller's transaction, which must hold the
 * user's row lock. A prize whose row already exists was paid before and is
 * skipped. Membership days are left pending: call
 * settleTrophyMembershipPrizes after the transaction commits.
 */
export async function payTrophyPrizes(
  tx: SupabaseTransaction,
  input: {
    userId: string
    trophyId: string
    prizes: TrophyPrizeToPay[]
    effectiveTier: EffectiveTier
    multiplier: number
    // The most freezes the account may hold after this payout.
    freezeLimit: number
    describe: (names: string[]) => string
    // Balance updates to broadcast once the transaction has committed.
    onUserUpdates: (updates: UserUpdate[]) => void
  }
): Promise<PaidTrophyPrizes> {
  const { userId, trophyId, prizes, effectiveTier, multiplier } = input
  // Only inserted ids come back from the insert below: a repeated id would
  // be paid once for every copy.
  if (new Set(prizes.map((p) => p.rewardId)).size !== prizes.length)
    throw new Error(`Repeated trophy prize for ${trophyId}`)

  const needsPaidTier = prizes.some((p) =>
    p.prize.membership.some((m) => m.tier === 'paid-tier')
  )
  const paidTier = needsPaidTier ? await getPaidSupporterTier(tx, userId) : null

  const unpaidForPaidTier: TrophyMembershipPrize[] = []
  const retryingMember: PaidTrophyPrizes['membership'] = []
  const rows: RewardRow[] = []
  for (const { rewardId, name, baseMana, prize } of prizes) {
    const { mana, freezes } = prize
    if (!Number.isFinite(mana) || mana < 0)
      throw new Error(`Invalid trophy prize mana for ${trophyId}/${rewardId}`)
    if (!Number.isInteger(freezes) || freezes < 0)
      throw new Error(
        `Invalid trophy prize freezes for ${trophyId}/${rewardId}`
      )
    // Each milestone has at most one membership prize.
    if (prize.membership.length > 1)
      throw new Error(
        `More than one membership prize for ${trophyId}/${rewardId}`
      )
    const membership = toMembershipPart(prize.membership[0], paidTier)
    if (
      membership &&
      (!Number.isInteger(membership.days) || membership.days <= 0)
    )
      throw new Error(`Invalid trophy prize days for ${trophyId}/${rewardId}`)

    // Member is membership-only. An earlier request can have lost access
    // while waiting for the queue. Keep that unpaid part collectable, and
    // include its committed result when Collect retries it.
    if (
      prize.membership[0]?.tier === 'paid-tier' &&
      membership &&
      !mana &&
      !freezes
    ) {
      const existing = await tx.oneOrNone<{ membership_status: string }>(
        `select membership_status from user_trophy_rewards
         where user_id = $1 and trophy_id = $2 and milestone_id = $3`,
        [userId, trophyId, rewardId]
      )
      if (existing?.membership_status === 'pending')
        retryingMember.push({ rewardId, ...membership, status: 'pending' })
      else if (!existing && !paidTier)
        unpaidForPaidTier.push(prize.membership[0])
      if (existing || !paidTier) continue
    }

    // A prize that would pay nothing is not recorded, so it stays collectable.
    if (!(mana > 0) && !(freezes > 0) && membership?.status !== 'pending')
      continue
    rows.push({
      reward_id: rewardId,
      name,
      base_mana: baseMana,
      mana,
      freezes,
      membership_tier: membership?.tier ?? null,
      membership_days: membership?.days ?? null,
      membership_status: membership?.status ?? 'none',
    })
  }
  const noNewPayments = {
    ...NO_TROPHY_PRIZES_PAID,
    membership: retryingMember,
    unpaidForPaidTier,
  }
  if (!rows.length) return noNewPayments

  // The rows are never deleted, so a prize pays once even if its claim is
  // removed and made again. Only the rows inserted here are paid.
  const inserted = await tx.manyOrNone<{ milestone_id: string }>(
    `insert into user_trophy_rewards
       (user_id, trophy_id, milestone_id, mana, freezes, effective_tier,
        membership_tier, membership_days, membership_status)
     select $[userId], $[trophyId], r.reward_id, r.mana, r.freezes, $[effectiveTier],
       r.membership_tier, r.membership_days, r.membership_status
     from jsonb_to_recordset($[rows:json]::jsonb) as r(
       reward_id text, mana numeric, freezes int,
       membership_tier text, membership_days int, membership_status text)
     on conflict (user_id, trophy_id, milestone_id) do nothing
     returning milestone_id`,
    { userId, trophyId, effectiveTier, rows }
  )
  const insertedIds = new Set(inserted.map((r) => r.milestone_id))
  const paid = rows.filter((r) => insertedIds.has(r.reward_id))
  if (!paid.length) return noNewPayments

  // Fill freezes up to the limit, lowest milestone first. What doesn't fit
  // is recorded as not paid and never pays later (Tod, 29 Nov).
  if (paid.some((r) => r.freezes > 0)) {
    const { held } = await tx.one<{ held: number }>(
      `select coalesce(floor((data->>'streakForgiveness')::numeric), 0)::int as held
       from users where id = $1`,
      [userId]
    )
    let room = Math.max(input.freezeLimit - held, 0)
    const trimmed: { reward_id: string; freezes: number }[] = []
    for (const row of paid) {
      const freezes = Math.min(row.freezes, room)
      room -= freezes
      if (freezes !== row.freezes) {
        row.freezes = freezes
        trimmed.push({ reward_id: row.reward_id, freezes })
      }
    }
    if (trimmed.length)
      await tx.none(
        `update user_trophy_rewards r set freezes = t.freezes
         from jsonb_to_recordset($[trimmed:json]::jsonb) as t(reward_id text, freezes int)
         where r.user_id = $[userId] and r.trophy_id = $[trophyId] and r.milestone_id = t.reward_id`,
        { userId, trophyId, trimmed }
      )
  }

  const mana = Math.round(sumBy(paid, 'mana') * 100) / 100
  if (!Number.isFinite(mana)) throw new Error('Invalid trophy prize total')
  const freezes = sumBy(paid, 'freezes')
  if (mana > 0) {
    const withMana = paid.filter((r) => r.mana > 0)
    const rewardTxn: Omit<TrophyRewardTxn, 'id' | 'createdTime'> = {
      fromId: 'BANK',
      fromType: 'BANK',
      toId: userId,
      toType: 'USER',
      amount: mana,
      token: 'M$',
      category: 'TROPHY_REWARD',
      description: input.describe(withMana.map((r) => r.name)),
      data: {
        trophyId,
        milestoneIds: withMana.map((r) => r.reward_id),
        baseAmount: sumBy(withMana, 'base_mana'),
        effectiveTier,
        multiplier,
        freezes,
        membership: paid
          .filter((r) => r.membership_status !== 'none')
          .map((r) => ({
            milestoneId: r.reward_id,
            tier: r.membership_tier,
            days: r.membership_days ?? 0,
          })),
      },
    }
    // The user row is locked by the caller, so don't queue.
    const txn = await runTxnOutsideBetQueue(
      tx,
      rewardTxn,
      false,
      input.onUserUpdates
    )
    await tx.none(
      `update user_trophy_rewards set txn_id = $4
       where user_id = $1 and trophy_id = $2 and milestone_id = any($3::text[])`,
      [userId, trophyId, withMana.map((r) => r.reward_id), txn.id]
    )
  }

  const streakForgiveness =
    freezes > 0
      ? (
          await tx.one<{ streak_forgiveness: number }>(
            `update users set data = jsonb_set(
               coalesce(data, '{}'::jsonb), '{streakForgiveness}',
               to_jsonb(coalesce(floor((data->>'streakForgiveness')::numeric), 0)::int + $2::int))
             where id = $1
             returning (data->>'streakForgiveness')::int as streak_forgiveness`,
            [userId, freezes]
          )
        ).streak_forgiveness
      : null

  return {
    mana,
    freezes,
    membership: retryingMember.concat(
      paid.flatMap((r) =>
        r.membership_status === 'none'
          ? []
          : [
              {
                rewardId: r.reward_id,
                tier: r.membership_tier,
                days: r.membership_days ?? 0,
                status: r.membership_status,
              },
            ]
      )
    ),
    streakForgiveness,
    unpaidForPaidTier,
  }
}

function toMembershipPart(
  prize: TrophyMembershipPrize | undefined,
  paidTier: SupporterTier | null
): MembershipPart | null {
  if (!prize) return null
  const tier = prize.tier === 'paid-tier' ? paidTier : prize.tier
  return { tier, days: prize.days, status: tier ? 'pending' : 'skipped' }
}

// The Member prize requires access on the paid row itself. Free days and
// paused legacy snapshots do not qualify.
export async function getPaidSupporterTier(
  tx: SupabaseTransaction,
  userId: string
) {
  const { paid } = await getSupporterRows(tx, userId)
  const now = await readDbNowMs(tx)
  return paidMembershipTier(
    getActivePaidSupporterEntitlement(paid ? [paid] : [], now),
    now
  )
}

type PendingRow = {
  has_grant: boolean
  trophy_id: string
  milestone_id: string
  membership_tier: SupporterTier
  membership_days: number
}

export type SettledTrophyMembership = {
  userId: string
  trophyId: string
  rewardId: string
  // 'skipped': the account could no longer be paid, so no grant was made.
  outcome: GrantedOutcome | 'skipped'
}

type GrantedOutcome = Exclude<TrophyMembershipOutcome, 'pending' | 'skipped'>

/**
 * Grants the pending membership days of paid prizes: one user's, or those of
 * up to `maxUsers` accounts with a part that is due. An account that can no
 * longer be paid has its parts recorded as skipped. A part is due once it is
 * `minAgeMs` old (the sweep leaves fresh ones to the request that wrote
 * them), or at the time a failed pass put it off to. Never throws: a part
 * that fails is logged and stays pending, with the account's other parts.
 * `failed` counts the accounts left with pending parts.
 *
 * Call it outside any transaction and outside the user's bet queue slot.
 */
export async function settleTrophyMembershipPrizes(
  pg: SupabaseDirectClientTimeout,
  scope: { userId: string } | { minAgeMs: number; maxUsers: number }
): Promise<{ settled: SettledTrophyMembership[]; failed: number }> {
  const settled: SettledTrophyMembership[] = []
  let failed = 0
  let accounts: { user_id: string }[]
  try {
    accounts =
      'userId' in scope
        ? await pg.manyOrNone<{ user_id: string }>(
            `select user_id from user_trophy_rewards
           where membership_status = 'pending' and user_id = $1 limit 1`,
            [scope.userId]
          )
        : await pg.manyOrNone<{ user_id: string }>(
            `select user_id from user_trophy_rewards
           where membership_status = 'pending'
           group by user_id
           having min(coalesce(membership_next_attempt_time,
             created_time + make_interval(secs => $1))) <= now()
           order by min(created_time)
           limit $2`,
            [scope.minAgeMs / 1000, scope.maxUsers]
          )
  } catch (error) {
    log.error('Failed to read pending trophy membership prizes', { error })
    return { settled, failed: 1 }
  }

  for (const { user_id: userId } of accounts) {
    try {
      const batch = await runQueuedGrantTransition(userId, () =>
        transactWithRetries(
          pg,
          5,
          (tx) => settleAccount(tx, userId),
          grantRetryOptions
        )
      )
      settled.push(...batch.parts)
      if (batch.held) await postponePending(pg, userId)
      if (
        !batch.parts.some(
          ({ outcome }) =>
            outcome === 'started' ||
            outcome === 'banked' ||
            outcome === 'applied'
        )
      )
        continue
    } catch (error) {
      failed++
      log.error('Failed to grant trophy membership days; left pending', {
        userId,
        error,
      })
      await postponePending(pg, userId)
      continue
    }
    // The inbox transaction can fail independently of a committed payout.
    try {
      await writeCurrentExpiryNotice(pg, userId)
    } catch (error) {
      log.error('Failed to send a trophy membership notice', { userId, error })
    }
  }
  return { settled, failed }
}

async function settleAccount(tx: SupabaseTransaction, userId: string) {
  const { paid } = await getSupporterRows(tx, userId, true)
  const now = await readDbNowMs(tx)
  // Re-read after entering the queue. A competing pass may have settled
  // these rows or a later claim may have added more parts.
  const pending = await tx.manyOrNone<PendingRow>(
    `select r.trophy_id, r.milestone_id, r.membership_tier, r.membership_days,
       exists (select 1 from membership_grants g where g.user_id = r.user_id
         and g.source = 'trophy' and g.source_id = r.trophy_id || '/' || r.milestone_id) as has_grant
     from user_trophy_rewards r where r.user_id = $1 and r.membership_status = 'pending'
     order by r.created_time, r.trophy_id, r.milestone_id for update of r`,
    [userId]
  )
  const verdict = await canStillGrantMembership(tx, userId)
  const parts: SettledTrophyMembership[] = []
  const grants: { tier: SupporterTier; days: number; source_id: string }[] = []
  let held = false
  const member = getActivePaidSupporterEntitlement(paid ? [paid] : [], now)
  for (const row of pending) {
    if (row.has_grant) continue // Reconcile a receipt from the old two-commit writer below.
    const { trophy_id: trophyId, milestone_id: rewardId } = row
    if (verdict === 'refuse') {
      await tx.none(
        `update user_trophy_rewards set membership_status = 'skipped', membership_settled_time = now()
         where user_id = $1 and trophy_id = $2 and milestone_id = $3`,
        [userId, trophyId, rewardId]
      )
      parts.push({ userId, trophyId, rewardId, outcome: 'skipped' })
      continue
    }
    const isMember = trophyId === 'starter-membership' && rewardId === 'member'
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
    grants.push({ tier, days, source_id: `${trophyId}/${rewardId}` })
  }
  let change = null
  if (grants.length) {
    grants.sort(compareMembershipPrizes)
    // All inserts have the same created_time. Allocate IDs in priority order
    // so the grant planner breaks equal-tier ties by longest, then oldest.
    await tx.none(
      `insert into membership_grants
         (user_id, tier, duration_ms, granted_ms, source, source_id, status, note)
       select $1, g.tier, g.ms, g.ms, 'trophy', g.source_id, 'banked', 'Trophy prize ' || g.source_id || '.'
       from jsonb_to_recordset($2::jsonb) as g(tier text, ms bigint, source_id text, priority int)
       order by g.priority on conflict (user_id, source, source_id) do nothing`,
      [
        userId,
        JSON.stringify(
          grants.map(({ tier, days, source_id }, priority) => ({
            tier,
            ms: days * DAY_MS,
            source_id,
            priority,
          }))
        ),
      ]
    )
    change = await advanceGrants(tx, userId, now, { quietStart: true })
    if (!change.entitlements && !change.renewal?.grant)
      change.entitlements = await getUserEntitlements(tx, userId)
  }
  const granted = await tx.manyOrNone<SettledTrophyMembership>(
    `update user_trophy_rewards r set membership_status = 'granted',
       membership_tier = g.tier, membership_granted_ms = g.granted_ms,
       membership_grant_id = g.id, membership_settled_time = now(),
       membership_outcome = case
         when g.status = 'active' then 'started'
         when g.status in ('applied', 'banked') then g.status
         when g.status = 'used' and g.duration_ms = 0 then 'capped'
         else 'duplicate' end
     from membership_grants g
     where r.user_id = $1 and r.membership_status = 'pending' and g.user_id = r.user_id
       and g.source = 'trophy' and g.source_id = r.trophy_id || '/' || r.milestone_id
     returning r.user_id as "userId", r.trophy_id as "trophyId",
       r.milestone_id as "rewardId", r.membership_outcome as outcome`,
    [userId]
  )
  parts.push(...granted)
  return { result: { parts, held }, change }
}

// The sweep tries the account again in 2, 4, 8... minutes, up to 6 hours, so
// parts that keep failing can't crowd out everyone else's. A claim by the
// account retries at once.
async function postponePending(
  pg: SupabaseDirectClientTimeout,
  userId: string
) {
  try {
    await pg.none(
      `update user_trophy_rewards
       set membership_attempts = membership_attempts + 1,
         membership_next_attempt_time =
           now() + least(power(2, least(membership_attempts + 1, 9)), 360) * interval '1 minute'
       where user_id = $1 and membership_status = 'pending'`,
      [userId]
    )
  } catch (error) {
    log.error('Failed to postpone pending trophy membership prizes', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    })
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
  const bonusEligibility = BONUS_ELIGIBILITY_VALUES.find(
    (v) => v === user.bonus_eligibility
  )
  const standing = getTrophyPrizeStanding(
    resolveTrophyPrizeTier({ entitlements: undefined, bonusEligibility })
  )
  return standing.membership ? 'grant' : 'hold'
}

type PrizeReceipt = {
  trophy_id: string
  milestone_id: string
  mana: string
  freezes: number | null
  membership_tier: SupporterTier | null
  membership_days: number | null
  membership_status: 'none' | 'pending' | 'granted' | 'skipped'
  membership_outcome: GrantedOutcome | null
  membership_granted_ms: number | null
  status: MembershipGrant['status'] | null
  duration_ms: number | null
  upgraded_from: SupporterTier | null
  applied_ms: number | null
  applied_tier: SupporterTier | null
  paid: Parameters<typeof convertEntitlement>[0] | null
  now: string
  disabled: boolean
  paused: boolean
}

// Read the receipt and billing row together. Checkout can re-bank a running
// grant, apply its remainder, or replace the paid plan before the claim returns.
async function readPrizeReceipts(
  pg: SupabaseDirectClient,
  userId: string,
  claim?: { trophyId: string; rewardIds: string[] }
) {
  return pg.manyOrNone<PrizeReceipt>(
    `select r.trophy_id, r.milestone_id, r.mana, r.freezes, r.membership_tier,
       r.membership_days, r.membership_status, r.membership_outcome,
       coalesce(g.granted_ms, r.membership_granted_ms) as membership_granted_ms,
       g.status, g.duration_ms, g.upgraded_from, g.applied_ms, g.applied_tier,
       row_to_json(e) as paid, now() as now,
       exists (select 1 from system_trading_status where token = $3 and not status) as disabled,
       exists (select 1 from membership_grants a where a.user_id = $1
         and a.status = 'active' and a.paused_paid is not null) as paused
     from user_trophy_rewards r
     left join membership_grants g on g.user_id = r.user_id and (
       g.id = r.membership_grant_id or (r.membership_grant_id is null and r.membership_status = 'pending'
         and g.source = 'trophy' and g.source_id = r.trophy_id || '/' || r.milestone_id))
     left join user_entitlements e on e.user_id = r.user_id and e.entitlement_id = any($2)
       and e.metadata->>'membershipGrantId' is null
     where r.user_id = $1 and ${
       claim
         ? "r.trophy_id = $4 and r.milestone_id = any($5::text[]) and r.membership_status <> 'none'"
         : 'r.mana is not null'
     }`,
    [
      userId,
      SUPPORTER_ENTITLEMENT_IDS,
      membershipGrantToken,
      ...(claim ? [claim.trophyId, claim.rewardIds] : []),
    ]
  )
}

function committedOutcome(r: PrizeReceipt): TrophyMembershipOutcome {
  switch (r.status) {
    case 'active':
      return 'started'
    case 'applied':
    case 'banked':
      return r.status
    case 'used':
      return r.duration_ms === 0 ? 'capped' : 'duplicate'
    case 'revoked':
      return 'duplicate'
    default:
      if (
        r.membership_status === 'pending' ||
        r.membership_status === 'skipped'
      )
        return r.membership_status
      return r.membership_outcome ?? 'duplicate'
  }
}

function committedBenefit(r: PrizeReceipt): TrophyMembershipResult['benefit'] {
  const now = Date.parse(r.now)
  const paid = r.paid && convertEntitlement(r.paid)
  if (
    r.trophy_id === 'starter-membership' &&
    !r.status &&
    r.membership_status === 'pending' &&
    !getActivePaidSupporterEntitlement(paid ? [paid] : [], now)
  )
    return { kind: 'subscribe', durationMs: (r.membership_days ?? 0) * DAY_MS }
  const tier = r.membership_tier
  const durationMs = r.duration_ms
  if (!tier || !durationMs) return
  if (r.status === 'applied' && r.applied_tier && r.applied_ms) {
    const current =
      paidMembershipTier(paid, now) === r.applied_tier ? paid : null
    const expiresTime = current?.expiresTime
    const autoRenew = !!current?.autoRenew
    return {
      kind: 'extension',
      tier,
      durationMs,
      paidTier: r.applied_tier,
      appliedMs: r.applied_ms,
      expiresTime,
      autoRenew,
      renewalDue: autoRenew && expiresTime !== undefined && expiresTime <= now,
    }
  }
  if (r.status === 'active' || r.status === 'used')
    return r.upgraded_from
      ? {
          kind: 'upgrade',
          tier,
          durationMs,
          paidTier: r.upgraded_from,
          startsNow: true,
        }
      : { kind: 'free', tier, durationMs, startsNow: true }
  if (r.status === 'banked') {
    // Only the description of a future start depends on today's plan.
    const plan = planMembershipBenefit(tier, durationMs, paid, now, false)
    return r.disabled || r.paused || plan.kind === 'extension'
      ? { kind: 'saved', tier, durationMs }
      : plan
  }
  return undefined
}

export async function getTrophyMembershipResults(
  pg: SupabaseDirectClient,
  userId: string,
  trophyId: string,
  rewardIds: string[]
): Promise<Map<string, TrophyMembershipResult>> {
  if (!rewardIds.length) return new Map()
  const rows = await readPrizeReceipts(pg, userId, { trophyId, rewardIds })
  return new Map(
    rows.map((r) => {
      const outcome = committedOutcome(r)
      const grantedMs = Number(r.membership_granted_ms ?? 0)
      return [
        r.milestone_id,
        {
          tier: r.membership_tier ?? 'paid-tier',
          days: r.membership_days ?? 0,
          grantedDays: Number.isFinite(grantedMs) ? grantedMs / DAY_MS : 0,
          outcome,
          benefit: outcome === 'duplicate' ? undefined : committedBenefit(r),
        },
      ]
    })
  )
}

// Owner only. Legacy receipts without a corresponding grant keep their
// recorded totals. Never re-price a historical reward against today's plan.
export async function getPaidMilestonePrizes(
  pg: SupabaseDirectClient,
  userId: string
) {
  const rows = await readPrizeReceipts(pg, userId)
  return rows
    .filter(
      (r) =>
        !(
          r.trophy_id === 'starter-membership' &&
          r.membership_status === 'pending' &&
          !r.status
        )
    )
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
        benefit: committedBenefit(r),
      }),
    }))
}
