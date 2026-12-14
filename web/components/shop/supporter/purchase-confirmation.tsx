import { formatMoney } from 'common/util/format'
import {
  SUPPORTER_TIERS,
  SupporterTier,
  canUpgradeTo,
} from 'common/supporter-config'
import { Button } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { TIER_ITEMS } from './tier-items'
import {
  membershipChangeCredit,
  MembershipGrantView,
  formatMembershipDate,
} from 'common/membership-grants'
import { UserEntitlement } from 'common/shop/types'

export function PurchaseConfirmation({
  tier,
  currentTier,
  daysRemaining,
  currentEntitlement,
  grantView,
  updatedPrice,
  loading,
  onConfirm,
  onCancel,
}: {
  tier: SupporterTier
  currentTier: SupporterTier | null
  daysRemaining: number // for display only
  currentEntitlement: UserEntitlement | null
  grantView?: MembershipGrantView
  updatedPrice?: number
  loading: boolean
  onConfirm: (expectedPrice: number) => void
  onCancel: () => void
}) {
  const tierConfig = SUPPORTER_TIERS[tier]
  const item = TIER_ITEMS[tier]
  const isUpgrade = currentTier && canUpgradeTo(currentTier, tier)
  const isDowngrade =
    currentTier && !canUpgradeTo(currentTier, tier) && currentTier !== tier
  const isSameTierRenewal = currentTier === tier

  const tierChangeCredit =
    updatedPrice === undefined
      ? membershipChangeCredit(currentEntitlement, item.id, Date.now())
      : Math.max(0, item.price - updatedPrice)
  const finalPrice = updatedPrice ?? Math.max(0, item.price - tierChangeCredit)
  const active = grantView?.active
  const freeTier = active && SUPPORTER_TIERS[active.tier].name
  const waitingDays =
    grantView?.startsDisabled && (active || grantView.banked.length)
      ? 'Your free days stay saved and will be added later.'
      : active
      ? `You're on free ${freeTier} days until ${formatMembershipDate(
          active.endsTime
        )}. ${tierConfig.name} starts now. We'll add your remaining free days.`
      : grantView?.banked.length
      ? 'Your free days will be added to this membership.'
      : null
  return (
    <Col className="bg-canvas-0 max-w-md rounded-xl p-6">
      <h2 className="mb-2 text-xl font-bold">Confirm Purchase</h2>

      {updatedPrice !== undefined && (
        <p role="alert" className="text-ink-700 mb-4 text-sm">
          The price changed. Check it and confirm again.
        </p>
      )}

      {/* Same-tier renewal - show time stacking info */}
      {isSameTierRenewal && daysRemaining > 0 ? (
        <>
          <p className="text-ink-600 mb-4">
            You're about to renew <strong>{tierConfig.name}</strong> for{' '}
            <span className="font-semibold text-amber-600">
              {formatMoney(finalPrice)}
            </span>
          </p>
          <div className="mb-4 rounded-lg bg-blue-50 p-3 text-sm text-blue-800 dark:bg-blue-900/20 dark:text-blue-200">
            <div className="font-medium">
              Time will be added to your subscription:
            </div>
            <div className="mt-1">
              {daysRemaining} days remaining + 30 days ={' '}
              <span className="font-bold">
                {daysRemaining + 30} days
                {waitingDays && !grantView?.startsDisabled
                  ? ' plus your free days'
                  : ' total'}
              </span>
            </div>
          </div>
        </>
      ) : isDowngrade ? (
        /* Downgrade - simplified view */
        <>
          <p className="text-ink-600 mb-2">
            You're about to downgrade to <strong>{tierConfig.name}</strong>
          </p>
          <div className="mb-4 rounded-lg bg-amber-50 p-3 dark:bg-amber-900/20">
            <div className="space-y-1 text-sm">
              <Row className="justify-between text-amber-800 dark:text-amber-200">
                <span>{tierConfig.name} price:</span>
                <span>{formatMoney(item.price)} / month</span>
              </Row>
              <Row className="justify-between border-t border-amber-200 pt-1 font-bold text-amber-800 dark:border-amber-700 dark:text-amber-200">
                <span>Due today:</span>
                <span
                  className={
                    finalPrice === 0 ? 'text-green-600' : 'text-amber-600'
                  }
                >
                  {finalPrice === 0 ? 'Free' : formatMoney(finalPrice)}
                </span>
              </Row>
            </div>
          </div>
          {(!waitingDays || finalPrice > 0) && (
            <p className="text-ink-500 mb-4 text-sm">
              {!waitingDays &&
                `Your subscription will switch to ${tierConfig.name} immediately.`}
              {finalPrice > 0 &&
                " Unused time reduces what's due today but isn't refunded."}
            </p>
          )}
        </>
      ) : isUpgrade && tierChangeCredit > 0 ? (
        /* Upgrade with credit */
        <>
          <p className="text-ink-600 mb-2">
            You're about to upgrade to <strong>{tierConfig.name}</strong>
          </p>
          <div className="mb-4 rounded-lg bg-green-50 p-3 dark:bg-green-900/20">
            <div className="space-y-1 text-sm">
              <Row className="justify-between text-green-800 dark:text-green-200">
                <span>{tierConfig.name} price:</span>
                <span>{formatMoney(item.price)} / month</span>
              </Row>
              <Row className="justify-between text-green-800 dark:text-green-200">
                <span>
                  Credit ({daysRemaining}d of{' '}
                  {SUPPORTER_TIERS[currentTier!].name}):
                </span>
                <span className="text-green-600 dark:text-green-400">
                  -{formatMoney(tierChangeCredit)}
                </span>
              </Row>
              <Row className="justify-between border-t border-green-200 pt-1 font-bold text-green-800 dark:border-green-700 dark:text-green-200">
                <span>Due today:</span>
                <span className="text-amber-600">
                  {formatMoney(finalPrice)}
                </span>
              </Row>
            </div>
          </div>
        </>
      ) : (
        /* Normal purchase */
        <p className="text-ink-600 mb-4">
          You're about to{' '}
          {isUpgrade ? 'upgrade to' : isDowngrade ? 'downgrade to' : 'purchase'}{' '}
          <strong>{tierConfig.name}</strong> for{' '}
          <span className="font-semibold text-amber-600">
            {formatMoney(finalPrice)}
          </span>
        </p>
      )}

      {waitingDays && (
        <p className="text-ink-700 mb-4 text-sm">{waitingDays}</p>
      )}
      <Row className="justify-end gap-2">
        <Button color="gray-outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          color={
            tier === 'premium'
              ? 'amber'
              : tier === 'plus'
              ? 'indigo'
              : 'gray-outline'
          }
          loading={loading}
          onClick={() => onConfirm(finalPrice)}
        >
          {isSameTierRenewal
            ? 'Renew'
            : isUpgrade
            ? 'Upgrade'
            : isDowngrade
            ? 'Downgrade'
            : 'Purchase'}
        </Button>
      </Row>
    </Col>
  )
}
