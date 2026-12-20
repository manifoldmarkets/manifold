import { GiftIcon } from '@heroicons/react/outline'
import { useEffect } from 'react'
import { uniq } from 'lodash'

import { useEvent } from 'client-common/hooks/use-event'
import {
  formatMembershipDate,
  formatMembershipDay,
  formatMembershipDays,
  MembershipGrantView,
  membershipUpgradeMessage,
  nextMembershipMessage,
} from 'common/membership-grants'
import {
  SUPPORTER_TIERS,
  SupporterTier,
  TIER_ORDER,
} from 'common/supporter-config'
import { User } from 'common/user'
import { DAY_MS } from 'common/util/time'
import { MembershipDetails } from './membership-details'
import { getUserSafe } from 'web/lib/supabase/users'
import { useAPIGetter } from 'web/hooks/use-api-getter'

export function useMembershipGrants(user: User | null | undefined) {
  const { data, refresh, loading, error } = useAPIGetter(
    'get-membership-grants',
    user ? { userId: user.id } : undefined,
    [],
    `membership-grants-${user?.id}`
  )
  const view = user && data?.userId === user.id ? data : undefined
  const refreshView = useEvent(refresh)
  useEffect(() => {
    if (user) refreshView()
  }, [user?.id, user?.entitlements, refreshView])

  const owned = user?.entitlements?.find(
    (e) => e.metadata?.membershipGrantId != null
  )
  const tier = TIER_ORDER.find(
    (t) => SUPPORTER_TIERS[t].id === owned?.entitlementId
  )
  const cached =
    tier && owned?.expiresTime !== undefined
      ? { tier, endsTime: owned.expiresTime }
      : null
  const active = view ? view.active : cached
  const mismatch =
    !!view &&
    (view.active?.id !== owned?.metadata?.membershipGrantId ||
      view.active?.tier !== cached?.tier ||
      view.active?.endsTime !== cached?.endsTime)
  const userId = user?.id
  const refreshEntitlements = useEvent(() => {
    if (userId && mismatch) getUserSafe(userId).catch(console.error)
  })
  useEffect(() => {
    if (mismatch) refreshEntitlements()
  }, [userId, mismatch, refreshEntitlements])

  // Refreshing the owner view also settles an expired grant.
  const poll =
    !!active || !!view?.banked.length || !!view?.hasPendingRewards || mismatch
  useEffect(() => {
    if (!poll) return
    const timer = setInterval(() => {
      if (!document.hidden) {
        refreshView()
        refreshEntitlements()
      }
    }, 60_000)
    return () => clearInterval(timer)
  }, [poll, refreshView, refreshEntitlements])

  return { view, active, refresh: refreshView, loading, error }
}

export function MembershipGrantsPanel({
  view,
}: {
  view?: MembershipGrantView
}) {
  if (
    !view ||
    (!view.active &&
      !view.banked.length &&
      !view.recentAdditions?.length &&
      !view.remainingFreeMs)
  )
    return null
  const { active } = view
  const banked = groupBankedDays(view.banked)
  // One shared reason is said once, under the list.
  const reasons = uniq(banked.map((b) => b.reason))
  const sharedReason = reasons.length === 1 ? reasons[0] : undefined
  const source =
    active?.source === 'trophy'
      ? 'a trophy reward'
      : active?.source === 'admin'
      ? 'the Manifold team'
      : null
  return (
    <MembershipDetails
      title="Free membership days"
      icon={<GiftIcon className="h-5 w-5 text-amber-600 dark:text-amber-400" />}
    >
      {active && (
        <p>
          <strong>
            {view.upgrade
              ? membershipUpgradeMessage(active, active.endsTime, view.next)
              : `${
                  SUPPORTER_TIERS[active.tier].name
                } until ${formatMembershipDate(active.endsTime)}.`}
          </strong>
          {source && ` From ${source}.`}
        </p>
      )}
      {view.next && !view.upgrade && <p>{nextMembershipMessage(view.next)}</p>}
      {view.remainingFreeMs > 0 && (
        <p>
          Your plan includes{' '}
          {formatMembershipDays(view.remainingFreeMs, 'free')} still to use.
        </p>
      )}
      {banked.length > 0 && (
        <div>
          <h3 className="font-semibold">Banked free days</h3>
          <ul>
            {banked.map((b) => (
              <li key={`${b.tier}/${b.reason}`}>
                {formatDays(b.days)} of {SUPPORTER_TIERS[b.tier].name}
                {sharedReason === undefined && `. ${b.reason}`}
              </li>
            ))}
          </ul>
          {sharedReason && <p className="text-ink-500">{sharedReason}</p>}
        </div>
      )}
      {!!view.recentAdditions?.length && (
        <div>
          <h3 className="font-semibold">Recent additions</h3>
          <ul className="divide-ink-100 mt-1 divide-y">
            {view.recentAdditions.map(
              ({ id, appliedTier, appliedMs, appliedTime }) => {
                const name = SUPPORTER_TIERS[appliedTier].name
                return (
                  <li
                    key={id}
                    className="flex flex-wrap items-center justify-between gap-x-3 py-1.5"
                  >
                    <span>+{formatMembershipDays(appliedMs, name)}</span>
                    <span className="text-ink-600 text-xs">
                      {formatMembershipDay(appliedTime)}
                    </span>
                  </li>
                )
              }
            )}
          </ul>
        </div>
      )}
    </MembershipDetails>
  )
}

// Banked grants of one tier that wait for the same reason read as one line:
// "24 days of Plus" rather than eight rows of a few days each.
function groupBankedDays(banked: MembershipGrantView['banked']) {
  const groups: { tier: SupporterTier; reason: string; days: number }[] = []
  for (const g of banked) {
    const same = groups.find((b) => b.tier === g.tier && b.reason === g.reason)
    if (same) same.days += g.days
    else groups.push({ tier: g.tier, reason: g.reason, days: g.days })
  }
  return groups
}

const formatDays = (days: number) =>
  formatMembershipDays(Math.round(days * DAY_MS))
