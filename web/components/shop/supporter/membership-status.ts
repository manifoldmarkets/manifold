import {
  getActivePaidSupporterEntitlement,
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
  return {
    benefitTier: getUserSupporterTier(entitlements, now),
    checkout: {
      currentTier: paidMembershipTier(currentEntitlement, now),
      currentEntitlement,
    },
  }
}
