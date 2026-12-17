import {
  formatMembershipDay,
  formatMembershipDays,
  getActivePaidSupporterEntitlement,
  getPaidSupporterEntitlement,
  GrantSupporterRow,
  MembershipBenefit,
  MembershipGrantView,
  paidMembershipTier,
  planMembershipBenefit,
} from './membership-grants'
import { SUPPORTER_TIERS, SupporterTier } from './supporter-config'
import type { PrizeStanding, TrophyMembershipPrize } from './trophy-prizes'
import { DAY_MS } from './util/time'

export type MembershipPrizeAccount = {
  entitlements?: GrantSupporterRow[]
  grants?: Pick<
    MembershipGrantView,
    | 'active'
    | 'banked'
    | 'paid'
    | 'startsDisabled'
    | 'hasPendingRewards'
    | 'pendingRewards'
  >
  grantsLoading?: boolean
  grantsError?: boolean
  standing: Pick<PrizeStanding, 'membership'>
  isBot?: boolean
}

export type MembershipPrizePreview =
  | Exclude<MembershipBenefit, { kind: 'extension' }>
  | (Omit<Extract<MembershipBenefit, { kind: 'extension' }>, 'expiresTime'> & {
      // A replaced or expired paid row has no current renewal date.
      expiresTime?: number
    })
  | { kind: 'subscribe'; durationMs: number }
  | { kind: 'none' }

export const MEMBER_REWARD_SOURCE_ID = 'starter-membership/member'

// Trophy settlement inserts the best tier first, longest first for ties.
// Existing receipts of that tier precede newly inserted prizes.
export const compareMembershipPrizes = (
  a: { tier: SupporterTier; days: number },
  b: { tier: SupporterTier; days: number }
) =>
  SUPPORTER_TIERS[b.tier].order - SUPPORTER_TIERS[a.tier].order ||
  b.days - a.days

/** One result per part, in the caller's order. All calculations use the same
 * instant and the grant writer's per-receipt conversion and start rules. */
export function previewMembershipPrize(
  parts: TrophyMembershipPrize[],
  account: MembershipPrizeAccount,
  now: number
): MembershipPrizePreview[] {
  const { entitlements, grants, standing, isBot } = account
  if (
    isBot ||
    !standing.membership ||
    account.grantsLoading ||
    account.grantsError
  )
    return parts.map(() => ({ kind: 'none' }))
  let paid = getPaidSupporterEntitlement(entitlements, now)
  const legacy = grants?.paid
  const memberTier = paidMembershipTier(
    getActivePaidSupporterEntitlement(entitlements, now),
    now
  )
  const results: MembershipPrizePreview[] = []
  const prizes = parts.flatMap(({ tier, days }, index) => {
    const resolved = tier === 'paid-tier' ? memberTier : tier
    const durationMs = days * DAY_MS
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0)
      throw new Error('Invalid membership prize duration')
    if (!resolved) {
      results[index] = { kind: 'subscribe', durationMs }
      return []
    }
    if (grants?.startsDisabled || legacy) {
      results[index] = { kind: 'saved', tier: resolved, durationMs }
      return []
    }
    return [{ tier: resolved, days, index }]
  })
  if (!prizes.length) return results

  // Member stays collectible until a receipt exists. Collect retries that
  // pending part, so simulate it just once, as part of this claim.
  const retryingMember = parts.some((part) => part.tier === 'paid-tier')
  const pending = (grants?.pendingRewards ?? []).flatMap(
    ({ sourceId, tier, days }) => {
      // The paid plan may have lapsed or changed since the owner view loaded.
      if (sourceId === MEMBER_REWARD_SOURCE_ID) {
        if (retryingMember || !memberTier) return []
        return [{ tier: memberTier, days, index: -1 }]
      }
      return [{ tier, days, index: -1 }]
    }
  )

  let running = grants
    ? !!grants.active && grants.active.endsTime > now
    : !!entitlements?.some(
        (row) =>
          row.metadata?.membershipGrantId != null &&
          row.enabled &&
          (row.expiresTime ?? 0) > now
      )
  // Existing receipts precede new grants of equal tier. The settlement
  // inserts the new grants in priority order, then advances the bank once.
  const queue = [
    ...(grants?.banked ?? []).map(({ tier, days }) => ({
      tier,
      days,
      index: -1,
    })),
    ...[...pending, ...prizes].sort(compareMembershipPrizes),
  ]
  // Stable tier sort preserves the bank's age order and the settlement order.
  queue.sort(
    (a, b) => SUPPORTER_TIERS[b.tier].order - SUPPORTER_TIERS[a.tier].order
  )
  for (const { tier, days, index } of queue) {
    const benefit = planMembershipBenefit(
      tier,
      Math.round(days * DAY_MS),
      paid,
      now,
      !running
    )
    if (index >= 0) results[index] = benefit
    if (benefit.kind === 'extension' && paid)
      paid = { ...paid, expiresTime: benefit.expiresTime }
    if (benefit.kind === 'free' || benefit.kind === 'upgrade') running = true
  }
  // All lines of a multi-part claim must show the same final billing date.
  const expiresTime = paid?.expiresTime
  return results.map((part) =>
    part.kind === 'extension' && expiresTime !== undefined
      ? {
          ...part,
          expiresTime,
          renewalDue: part.autoRenew && expiresTime <= now,
        }
      : part
  )
}

export function membershipBenefitKey(part: MembershipPrizePreview) {
  return [
    part.kind,
    'tier' in part && part.tier,
    'paidTier' in part && part.paidTier,
    'startsNow' in part && part.startsNow,
  ].join('/')
}

// Sum after conversion. Callers group by membershipBenefitKey first.
export function addMembershipBenefits(
  a: MembershipPrizePreview,
  b: MembershipPrizePreview
): MembershipPrizePreview {
  if (a.kind === 'none' || b.kind === 'none') return a
  const durationMs = a.durationMs + b.durationMs
  if (a.kind !== 'extension' || b.kind !== 'extension')
    return { ...a, durationMs }
  const latest = (a.expiresTime ?? 0) >= (b.expiresTime ?? 0) ? a : b
  return { ...latest, durationMs, appliedMs: a.appliedMs + b.appliedMs }
}

// One chip part per benefit. Free days and upgrades of one tier run back to
// back, so the part that starts now and the queued ones read as one total.
export function summarizeMembershipPreviews(parts: MembershipPrizePreview[]) {
  const groups = new Map<string, MembershipPrizePreview>()
  for (const part of parts) {
    if (part.kind === 'none') continue
    const key = membershipBenefitKey(
      part.kind === 'free' || part.kind === 'upgrade'
        ? { ...part, startsNow: false }
        : part
    )
    const previous = groups.get(key)
    if (!previous) {
      groups.set(key, part)
      continue
    }
    const total = addMembershipBenefits(previous, part)
    groups.set(
      key,
      (total.kind === 'free' || total.kind === 'upgrade') &&
        (part.kind === 'free' || part.kind === 'upgrade')
        ? { ...total, startsNow: total.startsNow || part.startsNow }
        : total
    )
  }
  return Array.from(groups.values())
}

export function membershipPrizeText(part: MembershipPrizePreview) {
  if (part.kind === 'none') return { line: '', hover: '', claimed: '' }
  const compact = (ms: number) => formatMembershipDays(ms, '', true)
  const duration = formatMembershipDays(part.durationMs)
  const short = compact(part.durationMs)
  // Days of the paid tier, for an account with no paid plan right now. They
  // are added once one is active (claim retry or the settle job).
  if (part.kind === 'subscribe') {
    return {
      line: `+${short} on any plan you buy`,
      hover: `Buy any membership and we add ${duration} to it.`,
      claimed: `We'll add ${duration} to your next membership.`,
    }
  }
  const name = SUPPORTER_TIERS[part.tier].name
  if (part.kind === 'saved') {
    const message = `${duration} of ${name} saved for later.`
    return { line: `${short} ${name} saved`, hover: message, claimed: message }
  }
  if (part.kind === 'extension') {
    const target = SUPPORTER_TIERS[part.paidTier].name
    const extra = formatMembershipDays(part.appliedMs)
    if (part.expiresTime === undefined) {
      const message = `+${extra} to your ${target}.`
      return {
        line: `+${compact(part.appliedMs)} to your ${target}`,
        hover: message,
        claimed: message,
      }
    }
    const verb = part.autoRenew ? 'renews' : 'ends'
    const converted = part.tier !== part.paidTier
    const end = part.renewalDue
      ? 'It is still due to renew.'
      : `It now ${verb} ${formatMembershipDay(part.expiresTime)}.`
    const prefix = converted
      ? `Worth the same as ${formatMembershipDays(
          part.durationMs,
          name
        )}, so your`
      : 'Your'
    return {
      line: `+${compact(part.appliedMs)} to your ${target}`,
      hover: part.renewalDue
        ? `Adds ${extra} to your ${target}. ${end}`
        : `${prefix} ${target} ${verb} ${extra} later.`,
      claimed: `+${extra} to your ${target}. ${end}`,
    }
  }
  const later = part.startsNow ? '' : ' after your current free days'
  if (part.kind === 'upgrade') {
    const paid = SUPPORTER_TIERS[part.paidTier].name
    const message = `You're on ${name} instead of ${paid} for ${duration}${later}.`
    return {
      line: `${short} ${name} upgrade`,
      hover: message,
      claimed: part.startsNow
        ? message
        : `${duration} of ${name} saved for an upgrade${later}.`,
    }
  }
  return {
    line: `${short} ${name}`,
    hover: `${duration} of ${name}, free${later}.`,
    claimed: `${duration} of free ${name}${
      part.startsNow ? ' started' : later
    }.`,
  }
}
