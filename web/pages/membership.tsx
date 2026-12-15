import { useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import clsx from 'clsx'
import { sumBy } from 'lodash'
import { FaStar } from 'react-icons/fa'
import {
  formatMembershipDay,
  formatMembershipDays,
} from 'common/membership-grants'
import { MAX_LOAN_NET_WORTH_PERCENT } from 'common/loans'
import { ENV_CONFIG } from 'common/envs/constants'
import { REFERRAL_AMOUNT } from 'common/economy'
import { MARKET_CREATION_QUESTS, QUEST_DETAILS } from 'common/quest'
import { shortFormatNumber } from 'common/util/format'
import {
  SUPPORTER_TIERS,
  SUPPORTER_BENEFITS,
  SupporterTier,
  EffectiveTier,
  EFFECTIVE_TIER_LABELS,
  TIER_BENEFITS,
} from 'common/supporter-config'
import { getEffectiveTier } from 'common/user'
import { Button } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { SEO } from 'web/components/SEO'
import { Avatar } from 'web/components/widgets/avatar'
import { InfoTooltip } from 'web/components/widgets/info-tooltip'
import { Modal } from 'web/components/layout/modal'
import { FullscreenConfetti } from 'web/components/widgets/fullscreen-confetti'
import { refreshUserEntitlements } from 'client-common/hooks/use-websocket-user'
import { membershipStatus } from 'web/components/shop/supporter/membership-status'
import {
  MembershipGrantsPanel,
  useMembershipGrants,
} from 'web/components/shop/supporter/membership-grants'
import { useUser } from 'web/hooks/use-user'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { useCurrentPortfolio } from 'web/hooks/use-portfolio-history'
import { APIError, api } from 'web/lib/api/api'
import { useMembershipConfirmation } from 'web/components/shop/use-purchase-quote'
import { toast } from 'react-hot-toast'
import {
  TierBadge,
  BenefitsTable,
  TierSelector,
  SubscribeButton,
  OverdueRenewal,
  MembershipCheckoutStatus,
  PurchaseConfirmation,
  TIER_ITEMS,
} from 'web/components/shop/supporter'
import { SPEND_MANA_ENABLED } from 'web/components/nav/sidebar'
import Custom404 from 'web/pages/404'

export default function SupporterPage() {
  const user = useUser()
  const grants = useMembershipGrants(user)
  const isAdminOrMod = useAdminOrMod()

  const [purchasing, setPurchasing] = useState<string | null>(null)
  const [showCelebration, setShowCelebration] = useState(false)
  const [celebrationTier, setCelebrationTier] = useState<SupporterTier>()
  const confirmation = useMembershipConfirmation()
  const confirmingPurchase = confirmation.quote
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [membershipRefreshByUser, setMembershipRefreshByUser] = useState<
    Record<string, 'refreshing' | 'failed' | undefined>
  >({})
  const [hoveredTier, setHoveredTier] = useState<SupporterTier | null>(null)
  const [selectedTier, setSelectedTier] = useState<SupporterTier>('plus')

  // Honor ?tier= query param (e.g. when navigating from the shop card)
  const router = useRouter()
  useEffect(() => {
    const queryTier = router.query.tier
    if (
      typeof queryTier === 'string' &&
      (queryTier === 'basic' || queryTier === 'plus' || queryTier === 'premium')
    ) {
      setSelectedTier(queryTier)
    }
  }, [router.query.tier])

  // Get current supporter status and portfolio
  const portfolio = useCurrentPortfolio(user?.id)
  const userNetWorth = portfolio
    ? portfolio.balance + portfolio.investmentValue
    : user?.balance

  const { checkout, benefitTier, overdueTier } = membershipStatus(
    user?.entitlements,
    grants.view
  )
  const { currentTier, currentEntitlement } = checkout
  const isSupporter = currentTier !== null
  const renewalDate = currentEntitlement?.expiresTime
    ? formatMembershipDay(currentEntitlement.expiresTime)
    : null

  const refreshMembership = async () => {
    if (!user) return
    const setStatus = (status: 'refreshing' | 'failed' | undefined) =>
      setMembershipRefreshByUser((previous) => ({
        ...previous,
        [user.id]: status,
      }))
    setStatus('refreshing')
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await refreshUserEntitlements(user.id, (id) =>
          api('user/by-id/:id', { id })
        )
        setStatus(undefined)
        return
      } catch {
        if (attempt === 0)
          await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }
    setStatus('failed')
  }

  const handlePurchase = async (
    tier: SupporterTier,
    expectedPrice: number,
    expectedLostCredit: number
  ) => {
    if (!user || !checkoutGrantView) return
    const item = TIER_ITEMS[tier]
    setPurchasing(item.id)
    try {
      await api('shop-purchase', {
        itemId: item.id,
        expectedPrice,
        expectedLostCredit,
      })
      confirmation.close()
      setCelebrationTier(tier)
      setShowCelebration(true)
      toast.success('Thank you for your support!')
      await grants.refresh()
      await refreshMembership()
    } catch (e) {
      if (!confirmation.applyPriceChange(e, currentEntitlement)) {
        confirmation.close()
        toast.error(e instanceof Error ? e.message : 'Failed to purchase')
      }
      // 409: the membership changed since this page loaded, so show it
      if (e instanceof APIError && (e.code === 409 || e.code === 403)) {
        await grants.refresh()
        await refreshMembership()
      }
    } finally {
      setPurchasing(null)
    }
  }

  const handleCancelSubscription = async () => {
    if (!user) return
    setCancelling(true)
    try {
      await api('shop-cancel-subscription', {})
      await grants.refresh()
      toast.success('Automatic renewal is off.')
      setConfirmingCancel(false)
      await refreshMembership()
    } catch (e) {
      toast.error(
        e instanceof Error ? e.message : 'Failed to cancel subscription'
      )
    } finally {
      setCancelling(false)
    }
  }

  const effectiveBalance = user?.balance ?? 0
  const isAutoRenewing = currentEntitlement?.autoRenew ?? false
  const membershipRefreshStatus = user && membershipRefreshByUser[user.id]
  const refreshingMembership = membershipRefreshStatus === 'refreshing'
  const membershipRefreshFailed = membershipRefreshStatus === 'failed'
  // A failed refresh can leave a cached view without the paused paid plan.
  const checkoutGrantView =
    grants.loading ||
    grants.error ||
    refreshingMembership ||
    membershipRefreshFailed
      ? undefined
      : grants.view
  const retryCheckout = membershipRefreshFailed
    ? refreshMembership
    : grants.error
    ? grants.refresh
    : undefined

  // Active tier for highlighting (hovered or selected)
  const activeTier = hoveredTier ?? selectedTier
  const canCancel = activeTier === currentTier && isAutoRenewing
  const displayTier = hoveredTier ?? benefitTier ?? activeTier

  // Gate access after all hooks run (react-hooks/rules-of-hooks): hooks must be
  // called unconditionally on every render. Admins bypass the feature flag so
  // they can test the page while it's behind SPEND_MANA_ENABLED.
  if (!SPEND_MANA_ENABLED && !isAdminOrMod) {
    return <Custom404 />
  }

  return (
    <Page trackPageView="supporter page" className="p-3">
      <SEO
        title="Manifold Membership"
        description="Unlock premium benefits with Manifold Plus, Pro, or Premium"
        url="/membership"
      />

      {showCelebration && (
        <FullscreenConfetti
          numberOfPieces={500}
          colors={['#f59e0b', '#fbbf24', '#fcd34d', '#6366f1', '#8b5cf6']}
        />
      )}

      {/* No overflow-x clipping here: it hard-cuts the tier cards' glow
          (a box-shadow) at the column edge. A box-shadow never adds to
          scrollable width, so letting it bleed can't cause a horizontal
          scrollbar. Wide *content* is guarded elsewhere — the hero truncates
          via min-w-0, BenefitsTable has its own overflow-x-auto — and min-w-0
          here keeps this Col from forcing the page wider. */}
      <Col className="mx-auto w-full min-w-0 max-w-3xl gap-6">
        {/* Hero Section */}
        <div className="border-ink-200 bg-canvas-0 min-w-0 rounded-xl border p-4">
          <Row className="min-w-0 items-center justify-between gap-4">
            {/* Left: Avatar + Name + Badge (changes on hover/select) */}
            <Row className="min-w-0 flex-1 items-center gap-3">
              <Avatar
                username={user?.username}
                avatarUrl={user?.avatarUrl}
                size="lg"
                noLink
                entitlements={user?.entitlements}
                displayContext="shop"
              />
              <Col className="min-w-0 flex-1 gap-0.5">
                <Row className="min-w-0 items-center gap-2">
                  <span className="truncate text-lg font-bold">
                    {user?.name ?? 'You'}
                  </span>
                  {/* Show hovered tier star, or current tier star */}
                  <span className="relative inline-flex">
                    <FaStar
                      className={clsx(
                        'h-4 w-4 transition-colors duration-150',
                        displayTier === 'basic' && 'text-gray-400',
                        displayTier === 'plus' && 'text-indigo-500',
                        displayTier === 'premium' && 'text-amber-500'
                      )}
                    />
                    {displayTier === 'premium' && (
                      <FaStar className="absolute inset-0 h-4 w-4 animate-pulse text-amber-500 opacity-50 blur-[1px]" />
                    )}
                  </span>
                </Row>
                {/* Show hovered tier text, or current tier text */}
                <span
                  className={clsx(
                    'text-sm font-medium transition-colors duration-150',
                    SUPPORTER_TIERS[displayTier].textColor
                  )}
                >
                  Manifold {SUPPORTER_TIERS[displayTier].name}
                </span>
                {currentEntitlement?.grantedTime && (
                  <span className="text-ink-400 text-xs">
                    Member since{' '}
                    {new Date(
                      currentEntitlement.grantedTime
                    ).toLocaleDateString(undefined, {
                      month: 'short',
                      year: 'numeric',
                    })}
                  </span>
                )}
              </Col>
            </Row>

            {/* Right: Renewal/expiry info (for supporters) or tagline (for non-supporters) */}
            {isSupporter && renewalDate ? (
              <Col className="items-end gap-0.5">
                <div className="text-ink-500 text-xs">
                  {currentTier && SUPPORTER_TIERS[currentTier].name}{' '}
                  {isAutoRenewing ? 'renews' : 'ends'}
                </div>
                <span
                  className={clsx(
                    'text-lg font-bold',
                    isAutoRenewing ? 'text-amber-600' : 'text-ink-500'
                  )}
                >
                  {renewalDate}
                </span>
                {!!grants.view?.remainingFreeMs && (
                  <span className="text-ink-500 text-right text-xs">
                    includes{' '}
                    {formatMembershipDays(grants.view.remainingFreeMs, 'free')}
                  </span>
                )}
              </Col>
            ) : grants.active || overdueTier ? null : (
              <Col className="hidden items-end gap-0.5 sm:flex">
                <span className="text-ink-600 text-sm font-medium">
                  Support Manifold
                </span>
                <span className="text-ink-500 text-xs">
                  Unlock premium benefits
                </span>
              </Col>
            )}
          </Row>
        </div>

        {overdueTier && (
          <OverdueRenewal
            tier={overdueTier}
            onCancel={() => setConfirmingCancel(true)}
            disabled={!!purchasing || cancelling || refreshingMembership}
          />
        )}
        <MembershipGrantsPanel
          view={grants.view}
          cancelling={cancelling}
          turnOffRenewal={handleCancelSubscription}
        />

        {/* Horizontal Tier Selector */}
        <TierSelector
          currentTier={currentTier}
          selectedTier={selectedTier}
          hoveredTier={hoveredTier}
          onSelect={setSelectedTier}
          onHover={setHoveredTier}
          onHoverEnd={() => setHoveredTier(null)}
          effectiveBalance={effectiveBalance}
          variant="page"
        />

        {/* Subscribe/Upgrade Button */}
        {membershipRefreshFailed && (
          <Col className="border-ink-200 bg-canvas-0 gap-2 rounded-xl border p-4">
            <p role="alert" className="text-ink-700">
              We couldn't refresh your membership. Refresh its status before
              making another change.
            </p>
            <Button
              color="gray-outline"
              onClick={refreshMembership}
              loading={refreshingMembership}
            >
              Refresh membership
            </Button>
          </Col>
        )}
        {user && !checkoutGrantView && !membershipRefreshFailed && (
          <MembershipCheckoutStatus onRetry={retryCheckout} />
        )}
        {(!user || checkoutGrantView || canCancel) && (
          <SubscribeButton
            tier={activeTier}
            {...checkout}
            effectiveBalance={effectiveBalance}
            loading={purchasing === TIER_ITEMS[activeTier].id || cancelling}
            disabled={
              !user ||
              !!purchasing ||
              cancelling ||
              refreshingMembership ||
              membershipRefreshFailed
            }
            onClick={() => confirmation.open(activeTier)}
            onCancelClick={() => setConfirmingCancel(true)}
            entitlements={user?.entitlements}
            isAutoRenewing={checkout.currentEntitlement?.autoRenew}
          />
        )}

        {/* Benefits Comparison Table with Column Highlight */}
        <BenefitsTable currentTier={benefitTier} activeTier={activeTier} />

        {/* Monthly Value Breakdown */}
        <MonthlyValueBreakdown
          selectedTier={selectedTier}
          onSelectTier={setSelectedTier}
          userNetWorth={userNetWorth}
          userEffectiveTier={user ? getEffectiveTier(user) : undefined}
        />
      </Col>

      {/* Purchase Confirmation Modal */}
      <Modal
        open={!!confirmingPurchase}
        setOpen={(open) => !open && confirmation.close()}
      >
        {confirmingPurchase && (
          <PurchaseConfirmation
            {...confirmingPurchase}
            {...checkout}
            grantView={checkoutGrantView}
            onRetry={retryCheckout}
            loading={purchasing === TIER_ITEMS[confirmingPurchase.tier].id}
            onConfirm={(expectedPrice, expectedLostCredit) =>
              handlePurchase(
                confirmingPurchase.tier,
                expectedPrice,
                expectedLostCredit
              )
            }
            onCancel={confirmation.close}
          />
        )}
      </Modal>

      {/* Celebration Modal */}
      <Modal open={showCelebration} setOpen={setShowCelebration}>
        <Col className="bg-canvas-0 max-w-md rounded-xl p-8 text-center">
          <div className="mb-4 text-5xl">🎉</div>
          <h2 className="mb-6 text-2xl font-bold">
            You're now a{' '}
            {celebrationTier && (
              <>
                <TierBadge
                  tier={celebrationTier}
                  animate={celebrationTier === 'premium'}
                />{' '}
                Manifold {SUPPORTER_TIERS[celebrationTier].name}
              </>
            )}{' '}
            member!
          </h2>

          <Col className="mb-6 gap-2 text-left">
            {celebrationTier && (
              <>
                <BenefitRow
                  icon="🎯"
                  label={`${SUPPORTER_BENEFITS[celebrationTier].questMultiplier}x quest rewards`}
                />
                {SUPPORTER_BENEFITS[celebrationTier].shopDiscount > 0 && (
                  <BenefitRow
                    icon="💎"
                    label={`${Math.round(
                      SUPPORTER_BENEFITS[celebrationTier].shopDiscount * 100
                    )}% off shop items`}
                  />
                )}
                {SUPPORTER_BENEFITS[celebrationTier].maxStreakFreezes > 1 && (
                  <BenefitRow
                    icon="❄️"
                    label={`${SUPPORTER_BENEFITS[celebrationTier].maxStreakFreezes} max streak freezes`}
                  />
                )}
                {SUPPORTER_BENEFITS[celebrationTier].freeLoanRate > 0.01 && (
                  <BenefitRow
                    icon="💰"
                    label={`${Math.round(
                      SUPPORTER_BENEFITS[celebrationTier].freeLoanRate * 100
                    )}% daily free loans`}
                  />
                )}
                {SUPPORTER_BENEFITS[celebrationTier].marginLoanAccess && (
                  <BenefitRow
                    icon="📈"
                    label={`${
                      SUPPORTER_BENEFITS[celebrationTier]
                        .maxLoanNetWorthPercent + 1
                    }x leverage boost`}
                  />
                )}
              </>
            )}
          </Col>

          <Button color="amber" onClick={() => setShowCelebration(false)}>
            Continue to Manifold
          </Button>
        </Col>
      </Modal>

      {/* Cancel Subscription Confirmation Modal */}
      <Modal open={confirmingCancel} setOpen={setConfirmingCancel}>
        <Col className="bg-canvas-0 max-w-md rounded-xl p-6">
          <h2 className="mb-2 text-xl font-bold">Cancel Subscription?</h2>
          {overdueTier ? (
            <p className="text-ink-600 mb-4">
              Turn off automatic renewal for {SUPPORTER_TIERS[overdueTier].name}
              ?
            </p>
          ) : (
            <p className="text-ink-600 mb-4">
              Your paid {currentTier && SUPPORTER_TIERS[currentTier].name}{' '}
              membership will remain active until{' '}
              <span className="font-semibold">
                {currentEntitlement?.expiresTime
                  ? new Date(
                      currentEntitlement.expiresTime
                    ).toLocaleDateString()
                  : 'the end of the current period'}
              </span>
              , but will not automatically renew.
            </p>
          )}
          <p className="text-ink-500 mb-6 text-sm">
            You can resubscribe at any time to continue enjoying your benefits.
          </p>
          <Row className="justify-end gap-3">
            <Button
              color="gray-outline"
              onClick={() => setConfirmingCancel(false)}
              disabled={cancelling}
            >
              Keep Subscription
            </Button>
            <Button
              color="red"
              onClick={handleCancelSubscription}
              loading={cancelling}
            >
              Cancel Subscription
            </Button>
          </Row>
        </Col>
      </Modal>
    </Page>
  )
}

// BenefitRow helper for celebration modal
function BenefitRow({ icon, label }: { icon: string; label: string }) {
  return (
    <Row className="items-center gap-2">
      <span>{icon}</span>
      <span>{label}</span>
    </Row>
  )
}

// Subscriber-tier shorthand used as default subscriber comparison target.
const SUBSCRIBER_TIERS = new Set<EffectiveTier>(['basic', 'plus', 'premium'])

// Free tiers offered in the comparator. Flagged/blocked accounts aren't a
// tier anyone chooses, so they aren't offered; those users open on a
// subscriber tier instead.
const FREE_COMPARATOR_TIERS: EffectiveTier[] = ['free']

// Baseline monthly mana a fully-engaged free user earns from quests/streak.
// Used to derive deltas for subscriber tiers.
const FREE_BASELINE_STREAK = 750
const FREE_BASELINE_SHARES = 150
// Every weekly question-creation quest (1 question, then 3), 4 weeks a month.
const QUEST_WEEKS_PER_MONTH = 4
const FREE_BASELINE_MARKETS =
  sumBy(MARKET_CREATION_QUESTS, (q) => QUEST_DETAILS[q].rewardAmount) *
  QUEST_WEEKS_PER_MONTH
const FREE_BASELINE_TOTAL =
  FREE_BASELINE_STREAK + FREE_BASELINE_SHARES + FREE_BASELINE_MARKETS

// Monthly value breakdown: cost vs benefit per tier, framed against the free
// baseline.
function MonthlyValueBreakdown({
  selectedTier,
  onSelectTier,
  userNetWorth,
  userEffectiveTier,
}: {
  selectedTier: SupporterTier
  onSelectTier: (tier: SupporterTier) => void
  userNetWorth?: number
  userEffectiveTier?: EffectiveTier
}) {
  const [referralsPerMonth, setReferralsPerMonth] = useState(0)
  // Comparator tier defaults to the user's actual tier so the page opens to
  // "this is what you're getting today." Independent from the purchase
  // selector (which only deals with buyable subscriber tiers).
  const comparableUserTier =
    userEffectiveTier &&
    (SUBSCRIBER_TIERS.has(userEffectiveTier) ||
      FREE_COMPARATOR_TIERS.includes(userEffectiveTier))
      ? userEffectiveTier
      : undefined
  const [comparatorTier, setComparatorTier] = useState<EffectiveTier>(
    comparableUserTier ?? selectedTier
  )
  // On a cold load the user (and so their tier) arrives after first render;
  // adopt it then, unless the reader has already picked a tier.
  const [pickedTier, setPickedTier] = useState(false)
  useEffect(() => {
    if (comparableUserTier && !pickedTier) setComparatorTier(comparableUserTier)
  }, [comparableUserTier])

  const isSubscriberTier = SUBSCRIBER_TIERS.has(comparatorTier)
  const multipliers = TIER_BENEFITS[comparatorTier]
  const mult = multipliers.questMultiplier
  const refMult = multipliers.referralMultiplier
  const cost = isSubscriberTier
    ? SUPPORTER_TIERS[comparatorTier as SupporterTier].price
    : 0

  // Per-category mana with this tier's multiplier applied.
  const streakWithMult = Math.round(FREE_BASELINE_STREAK * mult)
  const sharesWithMult = Math.round(FREE_BASELINE_SHARES * mult)
  const marketsWithMult = Math.round(FREE_BASELINE_MARKETS * mult)
  const totalQuestMana = streakWithMult + sharesWithMult + marketsWithMult
  const firstQuestionReward = Math.round(
    QUEST_DETAILS.MARKETS_CREATED.rewardAmount * mult
  )
  const thirdQuestionReward = Math.round(
    QUEST_DETAILS.MARKETS_CREATED_3.rewardAmount * mult
  )

  // Delta vs the free baseline (1x). Positive for subscribers, zero for free.
  const bonusMana = totalQuestMana - FREE_BASELINE_TOTAL

  // Referral mana at this tier.
  const referralAtTier = Math.round(
    REFERRAL_AMOUNT * referralsPerMonth * refMult
  )
  const referralBonusPerFriend = Math.round(REFERRAL_AMOUNT * refMult)
  // Delta vs free referral payout.
  const referralBonus = Math.round(
    REFERRAL_AMOUNT * referralsPerMonth * (refMult - 1)
  )

  const netVsFree = bonusMana + referralBonus - cost

  // Leverage (subscriber tiers only — non-subs report SUPPORTER_BENEFITS defaults).
  const subBenefits = isSubscriberTier
    ? SUPPORTER_BENEFITS[comparatorTier as SupporterTier]
    : null
  const extraLeverageMultiple = subBenefits
    ? subBenefits.maxLoanNetWorthPercent - MAX_LOAN_NET_WORTH_PERCENT
    : 0
  const netWorth = userNetWorth && userNetWorth > 0 ? userNetWorth : 10000
  const extraCapital = Math.round(netWorth * extraLeverageMultiple)
  const breakEvenPercent =
    extraCapital > 0 ? (Math.max(0, -netVsFree) / extraCapital) * 100 : 0

  // Clicking a subscriber tier in the comparator also syncs the purchase
  // selector above, so the BenefitsTable highlights match.
  const handleTierClick = (tier: EffectiveTier) => {
    setPickedTier(true)
    setComparatorTier(tier)
    if (SUBSCRIBER_TIERS.has(tier)) onSelectTier(tier as SupporterTier)
  }

  const tierButtonClass = (tier: EffectiveTier) => {
    const isActive = comparatorTier === tier
    if (!isActive) return 'text-ink-600 hover:text-ink-900'
    if (SUBSCRIBER_TIERS.has(tier)) {
      const t = SUPPORTER_TIERS[tier as SupporterTier]
      return `${t.bgColor} ${t.textColor} shadow-sm`
    }
    return 'bg-primary-100 text-primary-700 dark:bg-primary-900/40 dark:text-primary-200 shadow-sm'
  }

  return (
    <div className="bg-canvas-0 border-ink-200 rounded-xl border px-3 py-3 sm:p-4">
      <Row className="mb-2 flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold sm:text-base">Monthly Value</h3>
        {/* Two pill groups: free tier + subscriber tiers. On mobile they
            stack vertically (free on top, subscribers below). On desktop
            (sm+) they sit side-by-side as one row. */}
        <div className="flex flex-col items-end gap-1 sm:flex-row">
          <Row className="bg-ink-100 dark:bg-ink-200 gap-0.5 rounded-full p-0.5">
            {FREE_COMPARATOR_TIERS.map((tier) => (
              <button
                key={tier}
                onClick={() => handleTierClick(tier)}
                className={clsx(
                  'rounded-full px-2 py-1 text-[11px] font-semibold transition-all sm:px-2.5 sm:text-xs',
                  tierButtonClass(tier)
                )}
              >
                {EFFECTIVE_TIER_LABELS[tier]}
              </button>
            ))}
          </Row>
          <Row className="bg-ink-100 dark:bg-ink-200 gap-0.5 rounded-full p-0.5">
            {(['basic', 'plus', 'premium'] as EffectiveTier[]).map((tier) => (
              <button
                key={tier}
                onClick={() => handleTierClick(tier)}
                className={clsx(
                  'rounded-full px-2 py-1 text-[11px] font-semibold transition-all sm:px-2.5 sm:text-xs',
                  tierButtonClass(tier)
                )}
              >
                {EFFECTIVE_TIER_LABELS[tier]}
              </button>
            ))}
          </Row>
        </div>
      </Row>
      <p className="text-ink-500 mb-2 text-xs">
        {comparatorTier === 'free'
          ? `1x rewards — full free-tier earnings`
          : `${mult}x rewards if you predict and share daily, and create 3 questions a week`}
      </p>

      <Col className="gap-1 text-xs sm:text-sm">
        <Row className="justify-between">
          <span className="text-ink-600">🔥 Streak</span>
          <span className="font-medium tabular-nums">{streakWithMult}</span>
        </Row>
        <Row className="justify-between">
          <span className="text-ink-600">📤 Sharing</span>
          <span className="font-medium tabular-nums">{sharesWithMult}</span>
        </Row>
        <Row className="justify-between">
          <Row className="items-center gap-1">
            <span className="text-ink-600">📝 Markets</span>
            <InfoTooltip
              size="sm"
              text={`${
                ENV_CONFIG.moneyMoniker
              }${firstQuestionReward.toLocaleString()} for your first question each week, plus ${
                ENV_CONFIG.moneyMoniker
              }${thirdQuestionReward.toLocaleString()} more for your third. Polls don't count.`}
            />
          </Row>
          <span className="font-medium tabular-nums">{marketsWithMult}</span>
        </Row>
        <Row className="items-center justify-between">
          <Row className="items-center gap-1">
            <span className="text-ink-600">🤝 Referrals</span>
            <InfoTooltip
              size="sm"
              text={`Each referral pays ${
                ENV_CONFIG.moneyMoniker
              }${referralBonusPerFriend.toLocaleString()} as soon as your friend signs up with your link. The multiplier is set by your tier at that moment.`}
            />
            <Row className="items-center gap-0.5">
              <button
                onClick={() =>
                  setReferralsPerMonth(Math.max(0, referralsPerMonth - 1))
                }
                className="bg-ink-100 hover:bg-ink-200 dark:bg-ink-700 dark:hover:bg-ink-600 h-4 w-4 rounded text-xs font-bold sm:h-5 sm:w-5"
              >
                −
              </button>
              <span className="w-3 text-center text-xs font-medium sm:w-4">
                {referralsPerMonth}
              </span>
              <button
                onClick={() => setReferralsPerMonth(referralsPerMonth + 1)}
                className="bg-ink-100 hover:bg-ink-200 dark:bg-ink-700 dark:hover:bg-ink-600 h-4 w-4 rounded text-xs font-bold sm:h-5 sm:w-5"
              >
                +
              </button>
            </Row>
          </Row>
          <span className="font-medium tabular-nums">
            {referralsPerMonth > 0 && refMult > 0
              ? referralAtTier.toLocaleString()
              : '—'}
          </span>
        </Row>

        <div className="border-ink-200 my-1.5 border-t" />

        {comparatorTier === 'free' ? (
          // Free: total earnings, no delta math
          <>
            <Row className="justify-between">
              <span className="text-ink-600">Total earned</span>
              <span className="font-medium tabular-nums">
                {(totalQuestMana + referralAtTier).toLocaleString()}
              </span>
            </Row>
            <Row className="justify-between font-semibold">
              <span>Cost</span>
              <span className="text-teal-600">Free</span>
            </Row>
          </>
        ) : (
          // Subscriber tier: extra over free, cost, net
          <>
            <Row className="justify-between">
              <span className="text-ink-600">Extra from {mult}x</span>
              <span className="font-medium text-teal-600">
                +{(bonusMana + referralBonus).toLocaleString()}
              </span>
            </Row>
            <Row className="justify-between">
              <span className="text-ink-600">Cost</span>
              <span className="text-scarlet-500 font-medium">
                −{cost.toLocaleString()}
              </span>
            </Row>
            <Row className="justify-between font-semibold">
              <span>Net</span>
              <span
                className={netVsFree >= 0 ? 'text-teal-600' : 'text-ink-600'}
              >
                {netVsFree >= 0 ? '+' : ''}
                {netVsFree.toLocaleString()}/mo
              </span>
            </Row>
          </>
        )}

        {extraLeverageMultiple > 0 && (
          <>
            <div className="border-ink-200 my-1.5 border-t" />
            <Row className="justify-between text-xs">
              <span className="text-ink-500 font-medium uppercase">
                Extra leverage
              </span>
              <span className="text-ink-500">
                {ENV_CONFIG.moneyMoniker}
                {shortFormatNumber(netWorth)} × {extraLeverageMultiple}x
              </span>
            </Row>
            {netVsFree < 0 && (
              <Row className="justify-between text-xs">
                <span className="text-ink-600">Break-even</span>
                <span className="font-medium text-amber-600">
                  {breakEvenPercent.toFixed(2)}%/mo
                </span>
              </Row>
            )}
          </>
        )}
      </Col>

      {comparatorTier === 'free' ? (
        <div className="mt-2 rounded bg-teal-100 px-2 py-1 text-center text-xs font-medium text-teal-700 dark:bg-teal-900/60 dark:text-teal-100 sm:text-sm">
          ✓ Full free-tier earnings — Plus adds 50%, Pro doubles, Premium
          triples
        </div>
      ) : netVsFree >= 0 ? (
        <div className="mt-2 rounded bg-teal-100 px-2 py-1 text-center text-xs font-medium text-teal-700 dark:bg-teal-900/60 dark:text-teal-100 sm:text-sm">
          ✓ Pays for itself
          {extraLeverageMultiple > 0 && ' — extra leverage is profit!'}
        </div>
      ) : extraLeverageMultiple > 0 ? (
        <div className="mt-2 rounded bg-amber-100 px-2 py-1 text-center text-xs font-medium text-amber-700 dark:bg-amber-900/60 dark:text-amber-100 sm:text-sm">
          📈 {breakEvenPercent.toFixed(1)}%/mo return to break even
        </div>
      ) : null}

      {subBenefits && (
        <p className="text-ink-400 mt-2 text-xs">
          + free loans,{' '}
          {subBenefits.shopDiscount > 0
            ? `${Math.round(subBenefits.shopDiscount * 100)}% off shop items, `
            : ''}
          badge
        </p>
      )}
    </div>
  )
}
