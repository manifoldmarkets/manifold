import {
  getActivePaidSupporterEntitlement,
  getPaidSupporterEntitlement,
  MembershipGrantView,
  paidMembershipTier,
} from 'common/membership-grants'
import { UserEntitlement } from 'common/shop/types'
import {
  getSupporterEntitlement,
  getUserSupporterTier,
  SUPPORTER_TIERS,
} from 'common/supporter-config'

// Checkout restores a legacy snapshot at its original expiry before pricing.
// A grant-owned row can supply benefits but never blocks a purchase.
export function membershipStatus(
  entitlements: UserEntitlement[] | undefined,
  view?: MembershipGrantView,
  now = Date.now()
) {
  const active = getSupporterEntitlement(entitlements, now)
  const legacy = view?.paid
  const restored =
    legacy && active
      ? {
          ...active,
          entitlementId: SUPPORTER_TIERS[legacy.tier].id,
          expiresTime: legacy.checkoutExpiresTime,
          enabled: legacy.enabled,
          autoRenew: legacy.autoRenew,
          metadata: undefined,
        }
      : null
  const currentEntitlement = getActivePaidSupporterEntitlement(
    restored ? [restored] : entitlements,
    now
  )
  // After grace the purchase control is available again, but the scheduler
  // still owns an outstanding renewal until it runs or the user cancels.
  const billing = getPaidSupporterEntitlement(entitlements, now)
  const overdueTier =
    !currentEntitlement &&
    billing?.autoRenew &&
    billing.expiresTime !== undefined &&
    billing.expiresTime <= now
      ? paidMembershipTier(billing, now)
      : null
  const renewalPending =
    !legacy &&
    !!currentEntitlement?.autoRenew &&
    currentEntitlement.expiresTime !== undefined &&
    currentEntitlement.expiresTime <= now
  return {
    renewalPending,
    overdueTier,
    benefitTier: getUserSupporterTier(entitlements, now),
    checkout: {
      currentTier: paidMembershipTier(currentEntitlement, now),
      currentEntitlement,
    },
  }
}
