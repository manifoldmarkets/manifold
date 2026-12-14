import { getShopItem } from './shop/items'
import { UserEntitlement } from './shop/types'
import {
  getSupporterEntitlement,
  SUPPORTER_TIERS,
  SupporterTier,
  TIER_ORDER,
} from './supporter-config'
import { DAY_MS } from './util/time'

export const MAX_FREE_MEMBERSHIP_HELD_MS = 30 * DAY_MS
const startsPausedReason = 'Free membership days are temporarily paused.'
const readyReason = 'Ready to start.'

export type PausedPaid = {
  rail: 'mana'
  tier: SupporterTier
  // Signed time to expiry. A negative value preserves time already overdue.
  remainingMs: number
  originalExpiresTime?: string
  // Older snapshots only saved the exact expiry of a non-renewing lapsed row.
  lapsedExpiresTime?: string
  autoRenew: boolean
  enabled?: boolean
  grantedTime: number
  metadata?: Record<string, unknown>
}

export type MembershipGrant = {
  id: string
  userId: string
  tier: SupporterTier
  grantedMs: number
  durationMs: number
  source: string
  sourceId: string
  status: 'banked' | 'active' | 'used' | 'revoked' | 'applied'
  createdTime: number
  startedTime: number | null
  endsTime: number | null
  endedTime: number | null
  appliedTime: number | null
  appliedTier: SupporterTier | null
  appliedMs: number | null
  appliedFrom: number | null
  appliedTo: number | null
  pausedPaid: PausedPaid | null
  note: string | null
}

export type MembershipGrantResult = {
  grant: MembershipGrant
  // capped: the holding cap left nothing to give; kept as a used receipt.
  outcome: 'started' | 'applied' | 'banked' | 'duplicate' | 'capped'
  reason?: string
}

export type GrantSupporterRow = Pick<
  UserEntitlement,
  | 'entitlementId'
  | 'enabled'
  | 'expiresTime'
  | 'autoRenew'
  | 'grantedTime'
  | 'metadata'
> & {
  // PostgreSQL timestamps can carry more precision than a JavaScript Date.
  expiresTimeText?: string
}

function milliseconds(value: number, minimum = 0) {
  if (
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < minimum
  )
    throw new Error('Invalid membership milliseconds')
  return value
}

function endTime(grant: MembershipGrant) {
  if (grant.endsTime === null)
    throw new Error('Active membership grant has no end time')
  return milliseconds(grant.endsTime)
}

export function capGrantDuration(
  durationMs: number,
  grants: MembershipGrant[],
  now: number
) {
  milliseconds(now)
  milliseconds(durationMs, 1)
  let available = MAX_FREE_MEMBERSHIP_HELD_MS
  for (const grant of grants) {
    const held =
      grant.status === 'banked'
        ? milliseconds(grant.durationMs, 1)
        : grant.status === 'active'
        ? Math.max(0, endTime(grant) - now)
        : 0
    available = Math.max(0, available - held)
  }
  const awarded = Math.min(durationMs, available)
  return {
    durationMs: awarded,
    reductionNote:
      awarded < durationMs
        ? `Holding cap reduced ${durationMs} ms to ${awarded} ms.`
        : null,
  }
}

// A renewal awaiting its charge still owns the row, even beyond the access grace period.
export function paidMembershipTier(row: GrantSupporterRow | null, now: number) {
  if (
    !row ||
    row.metadata?.membershipGrantId != null ||
    (!row.autoRenew && !getSupporterEntitlement([row], now))
  )
    return null
  return (
    TIER_ORDER.find((tier) => SUPPORTER_TIERS[tier].id === row.entitlementId) ??
    null
  )
}

export function orderedBankedGrants(grants: MembershipGrant[]) {
  const eligible = grants.filter((g) => g.status === 'banked')
  eligible.sort(
    (a, b) =>
      SUPPORTER_TIERS[b.tier].order - SUPPORTER_TIERS[a.tier].order ||
      a.createdTime - b.createdTime ||
      a.id.length - b.id.length ||
      a.id.localeCompare(b.id)
  )
  return eligible
}

export function membershipExtensionMs(
  durationMs: number,
  tier: SupporterTier,
  paidTier: SupporterTier
) {
  milliseconds(durationMs, 1)
  const price = (t: SupporterTier) => {
    const value = SUPPORTER_TIERS[t].price
    if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value <= 0)
      throw new Error('Invalid membership price')
    return BigInt(value)
  }
  // The intermediate product can exceed MAX_SAFE_INTEGER even when the
  // quotient is safe. Positive integer division floors once, per grant.
  return milliseconds(
    Number((BigInt(durationMs) * price(tier)) / price(paidTier))
  )
}

export function planGrantStart(
  row: GrantSupporterRow | null,
  grants: MembershipGrant[],
  now: number
) {
  milliseconds(now)
  if (
    grants.some((g) => g.status === 'active') ||
    row?.metadata?.membershipGrantId != null
  )
    return null
  if (row?.expiresTime !== undefined) milliseconds(row.expiresTime)
  if (paidMembershipTier(row, now)) return null
  const grant = orderedBankedGrants(grants)[0]
  if (!grant) return null
  const newRow: GrantSupporterRow = {
    entitlementId: SUPPORTER_TIERS[grant.tier].id,
    enabled: true,
    autoRenew: false,
    grantedTime: row?.grantedTime ?? now,
    expiresTime: milliseconds(now + milliseconds(grant.durationMs, 1)),
    metadata: { membershipGrantId: grant.id },
  }
  return { grant, newRow }
}

export function originalPaidExpiry(paid: PausedPaid, startedTime: number) {
  return (
    paid.originalExpiresTime ??
    paid.lapsedExpiresTime ??
    new Date(startedTime + paid.remainingMs).toISOString()
  )
}

export function planGrantEnd(
  grant: MembershipGrant,
  now: number,
  early = false
): { newRow: GrantSupporterRow | null } | null {
  if (
    grant.status !== 'active' ||
    (milliseconds(now) < endTime(grant) && !early)
  )
    return null
  const paid = grant.pausedPaid
  const historicalExpiry =
    paid && !paid.autoRenew && paid.remainingMs <= 0
      ? originalPaidExpiry(paid, grant.startedTime!)
      : undefined
  return {
    newRow: paid
      ? {
          entitlementId: SUPPORTER_TIERS[paid.tier].id,
          enabled: paid.enabled ?? true,
          autoRenew: paid.autoRenew,
          grantedTime: paid.grantedTime,
          metadata: paid.metadata,
          expiresTime: milliseconds(
            historicalExpiry === undefined
              ? now + milliseconds(paid.remainingMs, Number.MIN_SAFE_INTEGER)
              : Date.parse(historicalExpiry)
          ),
          ...(historicalExpiry && { expiresTimeText: historicalExpiry }),
        }
      : null,
  }
}

export type GrantTransitionMode = 'advance' | 'end-active'

export class MembershipGrantMismatchError extends Error {
  constructor() {
    super('Membership grant and supporter row disagree')
  }
}

// Plan the end and next start at one instant, including legacy paid restorations.
export function planGrantTransition(
  row: GrantSupporterRow | null,
  grants: MembershipGrant[],
  now: number,
  mode: GrantTransitionMode = 'advance',
  startsDisabled = false
) {
  const active = grants.find((g) => g.status === 'active')
  if (String(row?.metadata?.membershipGrantId ?? '') !== (active?.id ?? ''))
    throw new MembershipGrantMismatchError()
  const end = active && planGrantEnd(active, now, mode === 'end-active')
  if (active && !end) return { ended: null, start: null, restored: null }
  const restored = end ? end.newRow : row
  if (mode === 'end-active' || startsDisabled)
    return { ended: active ?? null, start: null, restored }
  const start = planGrantStart(
    restored,
    grants.filter((g) => g !== active),
    now
  )
  if (start && active) start.newRow.grantedTime = row?.grantedTime ?? now
  return { ended: active ?? null, start, restored }
}

export function getMembershipGrantView(
  row: GrantSupporterRow | null,
  grants: MembershipGrant[],
  now: number,
  startsDisabled = false
) {
  const active = grants.find((g) => g.status === 'active')
  const paidTier = paidMembershipTier(row, now)
  const bankedReason = startsDisabled
    ? startsPausedReason
    : active
    ? 'Waiting for the current free days to end.'
    : paidTier && row?.expiresTime === undefined
    ? 'Your membership has no end date.'
    : paidTier
    ? 'Waiting to be added to your membership.'
    : readyReason
  const paused = active?.pausedPaid
  const endsTime = active ? endTime(active) : now
  const transition =
    active &&
    planGrantTransition(row, grants, endsTime, 'advance', startsDisabled)
  const restored = transition?.restored
  const next = transition?.start
    ? { kind: 'free' as const, tier: transition.start.grant.tier }
    : paused &&
      restored?.autoRenew &&
      restored.expiresTime !== undefined &&
      restored.expiresTime <= endsTime
    ? { kind: 'renewal' as const, tier: paused.tier }
    : paused && restored && getSupporterEntitlement([restored], endsTime)
    ? { kind: 'paid' as const, tier: paused.tier }
    : null
  return {
    startsDisabled,
    next,
    active: active
      ? {
          id: active.id,
          tier: active.tier,
          endsTime,
          source: active.source,
        }
      : null,
    paid:
      paused && active
        ? {
            tier: paused.tier,
            daysLeft: Math.max(0, Math.ceil(paused.remainingMs / DAY_MS)),
            remainingMs: paused.remainingMs,
            checkoutExpiresTime: Date.parse(
              originalPaidExpiry(paused, active.startedTime!)
            ),
            autoRenew: paused.autoRenew,
          }
        : null,
    banked: grants
      .filter((g) => g.status === 'banked')
      .map((g) => ({
        id: g.id,
        tier: g.tier,
        days: milliseconds(g.durationMs, 1) / DAY_MS,
        reason:
          !startsDisabled &&
          paidTier &&
          membershipExtensionMs(g.durationMs, g.tier, paidTier) === 0
            ? 'Too short to add to this tier.'
            : bankedReason,
      })),
  }
}

export type MembershipAddition = {
  id: string
  tier: SupporterTier
  appliedTier: SupporterTier
  appliedMs: number
  appliedTime: number
}

export type MembershipGrantView = ReturnType<typeof getMembershipGrantView> & {
  recentAdditions: MembershipAddition[]
  remainingFreeMs: number
}

export function nextMembershipMessage(
  next: NonNullable<MembershipGrantView['next']>
) {
  const name = SUPPORTER_TIERS[next.tier].name
  if (next.kind === 'free') return `Your banked free ${name} days start next.`
  if (next.kind === 'renewal')
    return `Your paid ${name} membership is then due for renewal.`
  return `Your paid ${name} membership resumes then.`
}

const shortDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  month: 'short',
  day: 'numeric',
})
export const formatMembershipDay = (time: number) => shortDate.format(time)

export function formatMembershipDays(ms: number, label = '') {
  const days = milliseconds(ms) / DAY_MS
  const count =
    days > 0 && days < 0.001
      ? 'less than 0.001'
      : days.toLocaleString('en-US', { maximumFractionDigits: 3 })
  return `${count} ${label ? label + ' ' : ''}${count === '1' ? 'day' : 'days'}`
}

export function membershipExtensionMessage(
  parts: { tier: SupporterTier; durationMs: number; appliedMs: number }[],
  paidTier: SupporterTier,
  expiresTime: number,
  autoRenew: boolean,
  now = Date.now()
) {
  const name = SUPPORTER_TIERS[paidTier].name
  const end =
    autoRenew && expiresTime <= now
      ? 'is still due to renew.'
      : `now ${autoRenew ? 'renews' : 'ends'} ${formatMembershipDay(
          expiresTime
        )}.`
  const total = parts.reduce((sum, p) => sum + p.appliedMs, 0)
  if (parts.every((p) => p.tier === paidTier))
    return `${formatMembershipDays(
      total,
      'free'
    )} added to your ${name} membership. It ${end}`
  const sources = formatGrantSources(parts)
  return `${sources} added as ${formatMembershipDays(
    total,
    name
  )}. Your ${name} membership ${end}`
}

function formatGrantSources(
  parts: { tier: SupporterTier; durationMs: number }[]
) {
  const byTier = new Map<SupporterTier, number>()
  for (const part of parts)
    byTier.set(part.tier, (byTier.get(part.tier) ?? 0) + part.durationMs)
  const labels = Array.from(byTier, ([tier, ms]) =>
    formatMembershipDays(ms, `free ${SUPPORTER_TIERS[tier].name}`)
  )
  return labels.length < 3
    ? labels.join(' and ')
    : `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`
}

const membershipDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})

export const formatMembershipDate = (time: number) =>
  `${membershipDate.format(time)} PT`

// Both checkout surfaces and the charging transaction use the same credit calculation.
export function membershipChangeCredit(
  row: GrantSupporterRow | null | undefined,
  targetId: string,
  now: number
) {
  if (
    !row?.expiresTime ||
    row.metadata?.membershipGrantId != null ||
    row.entitlementId === targetId
  )
    return 0
  const tier = TIER_ORDER.find(
    (t) => SUPPORTER_TIERS[t].id === row.entitlementId
  )
  if (!tier) return 0
  const remaining = Math.max(
    0,
    milliseconds(row.expiresTime) - milliseconds(now)
  )
  const price = getShopItem(row.entitlementId)?.price ?? 0
  if (!Number.isFinite(price) || !Number.isSafeInteger(price) || price < 0)
    throw new Error('Invalid membership price')
  return Number((BigInt(remaining) * BigInt(price)) / BigInt(30 * DAY_MS))
}
