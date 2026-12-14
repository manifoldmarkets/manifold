import { useEffect } from 'react'
import { uniq } from 'lodash'

import { UserEntitlement } from 'common/shop/types'
import { useEvent } from 'client-common/hooks/use-event'
import {
  formatMembershipDate,
  formatMembershipDay,
  formatMembershipDays,
  MembershipGrantView,
  nextMembershipMessage,
} from 'common/membership-grants'
import {
  SUPPORTER_TIERS,
  SupporterTier,
  TIER_ORDER,
} from 'common/supporter-config'
import { User } from 'common/user'
import { DAY_MS } from 'common/util/time'
import { Button } from 'web/components/buttons/button'
import { getUserSafe } from 'web/lib/supabase/users'
import { useAPIGetter } from 'web/hooks/use-api-getter'

export function useMembershipGrants(user: User | null | undefined) {
  const { data, refresh } = useAPIGetter(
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
  const poll = !!active || !!view?.banked.length || mismatch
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

  return { view, active, refresh: refreshView }
}

// Only legacy grants have a paid row to restore at checkout.
export function paidMembershipAtCheckout(
  currentTier: SupporterTier | null,
  currentEntitlement: UserEntitlement | null,
  view?: MembershipGrantView
) {
  if (!view?.active && currentEntitlement?.metadata?.membershipGrantId == null)
    return { currentTier, currentEntitlement }
  const paid = view?.paid
  if (!paid || !currentEntitlement || paid.checkoutExpiresTime <= Date.now())
    return { currentTier: null, currentEntitlement: null }
  return {
    currentTier: paid.tier,
    currentEntitlement: {
      ...currentEntitlement,
      entitlementId: SUPPORTER_TIERS[paid.tier].id,
      expiresTime: paid.checkoutExpiresTime,
      autoRenew: paid.autoRenew,
      metadata: undefined,
    },
  }
}

export function MembershipGrantsPanel({
  view,
  cancelling,
  turnOffRenewal,
}: {
  view?: MembershipGrantView
  cancelling: boolean
  turnOffRenewal: () => void
}) {
  if (
    !view ||
    (!view.active && !view.banked.length && !view.recentAdditions?.length)
  )
    return null
  const { active, paid } = view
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
    <section className="border-ink-200 bg-canvas-0 text-ink-700 space-y-2 rounded-xl border p-4 text-sm">
      {active && (
        <p>
          <strong>
            You're using free {SUPPORTER_TIERS[active.tier].name} days until{' '}
            {formatMembershipDate(active.endsTime)}.
          </strong>
          {source && ` From ${source}.`}
        </p>
      )}
      {view.next && <p>{nextMembershipMessage(view.next)}</p>}
      {paid && (
        <p>
          Paid {SUPPORTER_TIERS[paid.tier].name} is paused with{' '}
          {paid.daysLeft > 0
            ? `${paid.daysLeft} ${paid.daysLeft === 1 ? 'day' : 'days'} left`
            : paid.autoRenew
            ? 'renewal due'
            : 'no paid time left'}
          . {paid.autoRenew ? 'It renews automatically.' : "It doesn't renew."}
        </p>
      )}
      {paid?.autoRenew && (
        <Button
          size="sm"
          color="gray-outline"
          loading={cancelling}
          disabled={cancelling}
          onClick={turnOffRenewal}
        >
          Turn off renewal
        </Button>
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
          <ul>
            {view.recentAdditions.map(
              ({ id, appliedTier, appliedMs, appliedTime }) => {
                const name = SUPPORTER_TIERS[appliedTier].name
                return (
                  <li key={id}>
                    Added to your {name} membership:{' '}
                    {formatMembershipDays(appliedMs, name)},{' '}
                    {formatMembershipDay(appliedTime)}
                  </li>
                )
              }
            )}
          </ul>
        </div>
      )}
    </section>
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
