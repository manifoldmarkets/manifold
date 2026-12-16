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
  membershipQuote,
  MembershipGrantView,
  planMembershipBenefit,
  formatMembershipDays,
} from 'common/membership-grants'
import { DAY_MS } from 'common/util/time'
import { UserEntitlement } from 'common/shop/types'
import type { MembershipConfirmationQuote } from '../use-purchase-quote'

export function MembershipCheckoutStatus({
  onRetry,
}: {
  onRetry?: () => void
}) {
  return onRetry ? (
    <Row className="items-center justify-between gap-3">
      <p role="alert">Couldn't load your membership.</p>
      <Button color="gray-outline" onClick={onRetry}>
        Try again
      </Button>
    </Row>
  ) : (
    <p role="status">Loading membership…</p>
  )
}

export function PurchaseConfirmation({
  tier,
  currentTier,
  currentEntitlement,
  grantView,
  onRetry,
  updatedPrice,
  updatedLostCredit,
  quotedEntitlement,
  loading,
  onConfirm,
  onCancel,
}: MembershipConfirmationQuote & {
  currentTier: SupporterTier | null
  currentEntitlement: UserEntitlement | null
  grantView?: MembershipGrantView
  onRetry?: () => void
  loading: boolean
  onConfirm: (expectedPrice: number, expectedLostCredit: number) => void
  onCancel: () => void
}) {
  if (!grantView)
    return (
      <Col className="bg-canvas-0 max-w-md gap-4 rounded-xl p-6">
        <MembershipCheckoutStatus onRetry={onRetry} />
        <Button color="gray-outline" onClick={onCancel}>
          Cancel
        </Button>
      </Col>
    )

  const tierConfig = SUPPORTER_TIERS[tier]
  const item = TIER_ITEMS[tier]
  const isUpgrade = currentTier && canUpgradeTo(currentTier, tier)
  const isDowngrade =
    currentTier && !canUpgradeTo(currentTier, tier) && currentTier !== tier
  const isSameTierRenewal = currentTier === tier

  const now = Date.now()
  const remainingMs = Math.max(
    0,
    (currentEntitlement?.expiresTime ?? now) - now
  )
  const credit = membershipChangeCredit(currentEntitlement, item.id, now)
  const live = membershipQuote(item.price, credit)
  // Free days can change the plan again while a revised quote is open.
  const revisionMatches =
    updatedPrice !== undefined &&
    updatedLostCredit !== undefined &&
    quotedEntitlement?.entitlementId === currentEntitlement?.entitlementId &&
    quotedEntitlement?.expiresTime === currentEntitlement?.expiresTime
  const finalPrice = revisionMatches ? updatedPrice : live.price
  const appliedCredit = Math.max(0, item.price - finalPrice)
  const lostCredit = revisionMatches ? updatedLostCredit : live.lostCredit
  const active = grantView.active
  const remaining = [
    ...(active && active.endsTime > now
      ? [{ tier: active.tier, ms: active.endsTime - now }]
      : []),
    ...grantView.banked.map((g) => ({
      tier: g.tier,
      ms: Math.round(g.days * DAY_MS),
    })),
  ]
  const plan = {
    entitlementId: tierConfig.id,
    enabled: true,
    autoRenew: true,
    grantedTime: now,
    expiresTime: now + 30 * DAY_MS,
  }
  const benefits = remaining.map(({ tier, ms }) =>
    planMembershipBenefit(tier, ms, plan, now)
  )
  const upgrades = benefits.filter((b) => b.kind === 'upgrade')
  const extension = benefits.reduce(
    (total, b) => total + (b.kind === 'extension' ? b.appliedMs : 0),
    0
  )
  const waitingDays = !remaining.length
    ? null
    : grantView.startsDisabled
    ? 'Your remaining free days stay saved until free days are enabled again.'
    : [
        upgrades.length
          ? `Your remaining ${Array.from(
              new Set(upgrades.map((b) => SUPPORTER_TIERS[b.tier].name))
            ).join(' and ')} days run as free upgrades. Your paid ${
              tierConfig.name
            } time keeps running and renews as usual.`
          : '',
        extension
          ? `Your free days add ${formatMembershipDays(extension)} to your ${
              tierConfig.name
            } membership.`
          : '',
        benefits.some((b) => b.kind === 'saved')
          ? 'Any time too short to convert stays saved.'
          : '',
      ]
        .filter(Boolean)
        .join(' ')
  return (
    <Col className="bg-canvas-0 max-w-md rounded-xl p-6">
      <h2 className="mb-2 text-xl font-bold">Confirm Purchase</h2>

      {updatedPrice !== undefined && (
        <p role="alert" className="text-ink-700 mb-4 text-sm">
          Your price or credit changed. Please confirm again.
        </p>
      )}

      {/* Same-tier renewal - show time stacking info */}
      {isSameTierRenewal && remainingMs > 0 ? (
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
              {formatMembershipDays(remainingMs)} remaining + 30 days ={' '}
              <span className="font-bold">
                {formatMembershipDays(remainingMs + 30 * DAY_MS)}
                {!!extension && !grantView.startsDisabled
                  ? ' before free time is added'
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
        </>
      ) : isUpgrade && appliedCredit > 0 ? (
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
                  Credit ({formatMembershipDays(remainingMs, '', true)} of{' '}
                  {SUPPORTER_TIERS[currentTier!].name}):
                </span>
                <span className="text-green-600 dark:text-green-400">
                  -{formatMoney(appliedCredit)}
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

      {((currentTier && !isSameTierRenewal) || lostCredit > 0) && (
        <p className="text-ink-700 mb-4 text-sm">
          {currentTier &&
            !isSameTierRenewal &&
            `${SUPPORTER_TIERS[currentTier].name} ends now.`}
          {lostCredit > 0 &&
            ` ${formatMoney(lostCredit)} of unused credit won't carry over.`}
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
          onClick={() => onConfirm(finalPrice, lostCredit)}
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
