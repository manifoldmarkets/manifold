import clsx from 'clsx'
import { formatMoney } from 'common/util/format'
import {
  SUPPORTER_TIERS,
  SupporterTier,
  canUpgradeTo,
  wasEverSupporter,
} from 'common/supporter-config'
import { UserEntitlement } from 'common/shop/types'
import { Button } from 'web/components/buttons/button'
import { TIER_ITEMS } from './tier-items'
import {
  formatMembershipDay,
  formatMembershipDays,
  membershipChangeCredit,
  type MembershipGrantView,
} from 'common/membership-grants'

export function MembershipRenewal({
  currentTier,
  currentEntitlement,
  paused,
  renewalPending,
  overdueTier,
  disabled,
  onCancel,
}: {
  currentTier: SupporterTier | null
  currentEntitlement: UserEntitlement | null
  paused?: MembershipGrantView['paid']
  renewalPending: boolean
  overdueTier: SupporterTier | null
  disabled: boolean
  onCancel: () => void
}) {
  const tier = paused?.tier ?? overdueTier ?? currentTier
  if (!tier) return null
  const autoRenew = paused
    ? paused.autoRenew
    : !!overdueTier || currentEntitlement?.autoRenew
  const expires = currentEntitlement?.expiresTime
  const name = SUPPORTER_TIERS[tier].name
  if (!paused && !overdueTier && !expires && !autoRenew) return null

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
      <div aria-live="polite" aria-atomic="true">
        <div className="font-semibold">
          {paused
            ? `Paid ${name} paused`
            : overdueTier
            ? `${name} renewal is overdue`
            : renewalPending
            ? `${name} renewal pending`
            : expires
            ? `${name} ${autoRenew ? 'renews' : 'ends'} ${formatMembershipDay(
                expires
              )}`
            : name}
        </div>
        <p className="text-ink-600 text-xs">
          {paused &&
            paused.remainingMs > 0 &&
            `${formatMembershipDays(paused.remainingMs)} left · `}
          Auto-renewal {autoRenew ? 'on' : 'off'}
        </p>
      </div>
      {autoRenew && (
        <Button
          size="sm"
          color="red-outline"
          onClick={onCancel}
          disabled={disabled}
        >
          Cancel renewal
        </Button>
      )}
    </div>
  )
}

export function SubscribeButton({
  tier,
  currentTier,
  effectiveBalance,
  loading,
  disabled,
  onClick,
  onCancelClick,
  entitlements,
  currentEntitlement,
  isAutoRenewing = false,
}: {
  tier: SupporterTier
  currentTier: SupporterTier | null
  effectiveBalance: number
  loading: boolean
  disabled: boolean
  onClick: () => void
  onCancelClick?: () => void
  entitlements?: UserEntitlement[]
  currentEntitlement: UserEntitlement | null
  isAutoRenewing?: boolean
}) {
  const tierConfig = SUPPORTER_TIERS[tier]
  const item = TIER_ITEMS[tier]
  const isCurrentTier = currentTier === tier
  const canUpgrade = canUpgradeTo(currentTier, tier)
  const isDowngrade = !!currentTier && !canUpgrade && !isCurrentTier

  // If user is on their current tier and auto-renewing, show cancel button
  if (isCurrentTier && isAutoRenewing) {
    return (
      <Button
        color="gray-outline"
        size="xl"
        className="w-full"
        onClick={onCancelClick}
        disabled={disabled}
        loading={loading}
      >
        Cancel Subscription
      </Button>
    )
  }

  // If user is on their current tier but cancelled (not auto-renewing), show resubscribe
  if (isCurrentTier && !isAutoRenewing) {
    const canAfford = effectiveBalance >= item.price
    return (
      <Button
        color={
          tier === 'premium'
            ? 'amber'
            : tier === 'plus'
            ? 'indigo'
            : 'gray-outline'
        }
        size="xl"
        className={clsx(
          'w-full transition-all duration-200',
          tier === 'premium' && 'shadow-lg shadow-amber-500/25',
          tier === 'plus' && 'shadow-lg shadow-indigo-500/25'
        )}
        onClick={onClick}
        disabled={disabled || !canAfford}
        loading={loading}
      >
        {!canAfford
          ? 'Insufficient balance'
          : `Resubscribe - ${formatMoney(item.price)}/mo`}
      </Button>
    )
  }

  // Calculate credit for tier changes (matches backend logic - uses fractional days)
  const tierChangeCredit = membershipChangeCredit(
    currentEntitlement,
    item.id,
    Date.now()
  )
  const finalPrice = Math.max(0, item.price - tierChangeCredit)
  const canAfford = effectiveBalance >= finalPrice

  // Check if user was ever a supporter (for "Renew" text on expired subscriptions)
  const wasSupporter = wasEverSupporter(
    entitlements?.filter((e) => e.metadata?.membershipGrantId == null)
  )
  const isExpiredSupporter = wasSupporter && !currentTier

  const buttonText = isDowngrade
    ? `Downgrade to ${tierConfig.name}`
    : currentTier && canUpgrade
    ? `Upgrade to ${tierConfig.name}`
    : isExpiredSupporter
    ? `Renew ${tierConfig.name}`
    : `Become a ${tierConfig.name} member`

  // Show different price text for tier changes with credit (no price shown for downgrades)
  const priceText = isDowngrade
    ? null
    : tierChangeCredit > 0
    ? formatMoney(finalPrice)
    : `${formatMoney(item.price)}/mo`

  return (
    <Button
      color={
        tier === 'premium'
          ? 'amber'
          : tier === 'plus'
          ? 'indigo'
          : 'gray-outline'
      }
      size="xl"
      className={clsx(
        'w-full transition-all duration-200',
        tier === 'premium' && 'shadow-lg shadow-amber-500/25',
        tier === 'plus' && 'shadow-lg shadow-indigo-500/25'
      )}
      onClick={onClick}
      disabled={disabled || !canAfford}
      loading={loading}
    >
      {!canAfford
        ? 'Insufficient balance'
        : priceText
        ? `${buttonText} - ${priceText}`
        : buttonText}
    </Button>
  )
}
