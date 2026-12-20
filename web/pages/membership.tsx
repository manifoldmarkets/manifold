import { useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { ChevronLeftIcon } from '@heroicons/react/solid'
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
import { formatMoney, shortFormatNumber } from 'common/util/format'
import {
  SUPPORTER_TIERS,
  TIER_ORDER,
  SUPPORTER_BENEFITS,
  SupporterTier,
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
import { firebaseLogin } from 'web/lib/firebase/users'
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
  // Start with today's benefits. Explicit plan choices update the estimate,
  // but comparing Free must never change the checkout selection.
  const [comparison, setComparison] = useState<ComparisonTier>()
  const selectTier = (tier: ComparisonTier) => {
    setComparison(tier)
    if (tier !== 'free') setSelectedTier(tier)
  }

  // Honor ?tier= query param (e.g. when navigating from the shop card)
  const router = useRouter()
  useEffect(() => {
    const queryTier = router.query.tier
    if (
      typeof queryTier === 'string' &&
      (queryTier === 'basic' || queryTier === 'plus' || queryTier === 'premium')
    ) {
      selectTier(queryTier)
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

  // Hover previews the comparison only. Checkout always uses the selected plan.
  const canCancel = selectedTier === currentTier && isAutoRenewing
  const effectiveTier = user && getEffectiveTier(user)
  const defaultComparison =
    effectiveTier &&
    effectiveTier !== 'restricted' &&
    effectiveTier !== 'reduced'
      ? effectiveTier
      : selectedTier

  // Gate access after all hooks run (react-hooks/rules-of-hooks): hooks must be
  // called unconditionally on every render. Admins bypass the feature flag so
  // they can test the page while it's behind SPEND_MANA_ENABLED.
  if (!SPEND_MANA_ENABLED && !isAdminOrMod) {
    return <Custom404 />
  }

  return (
    <Page trackPageView="supporter page">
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

      <Col className="mx-auto w-full min-w-0 max-w-3xl gap-5 px-3 py-5 sm:px-4">
        <header>
          <Link
            href="/shop"
            className="text-ink-600 hover:text-primary-700 mb-2 inline-flex items-center gap-1 text-sm font-medium"
          >
            <ChevronLeftIcon className="h-4 w-4" />
            Mana Shop
          </Link>
          <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight sm:text-2xl">
            <FaStar className="h-5 w-5 text-amber-500 sm:h-6 sm:w-6" />
            Manifold Membership
          </h1>
          <p className="text-ink-600 mt-1 text-sm">
            Support Manifold and earn more mana from quests.
          </p>
        </header>
        {user && (
          <Row className="border-ink-200 bg-canvas-0 flex-wrap items-center justify-between gap-3 rounded-xl border bg-gradient-to-br from-amber-50/80 via-transparent to-indigo-50/60 p-3 dark:from-amber-500/10 dark:to-indigo-500/10 sm:p-4">
            <Row className="min-w-0 flex-1 items-center gap-3">
              <Avatar
                username={user.username}
                avatarUrl={user.avatarUrl}
                size="md"
                noLink
                entitlements={user.entitlements}
                displayContext="shop"
              />
              <Col className="min-w-0 gap-0.5">
                <Row className="items-center gap-1.5">
                  <span className="truncate font-semibold">{user.name}</span>
                  {benefitTier && (
                    <TierBadge tier={benefitTier} size="sm" animate />
                  )}
                </Row>
                <span className="text-ink-600 text-sm">
                  {benefitTier
                    ? SUPPORTER_TIERS[benefitTier].displayName
                    : 'Free plan'}
                </span>
                {currentEntitlement?.grantedTime && (
                  <span className="text-ink-500 text-xs">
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
            {isSupporter && renewalDate && !grants.view?.paid ? (
              <Col className="items-end gap-0.5">
                <div className="text-ink-600 text-xs">
                  {SUPPORTER_TIERS[currentTier].name}{' '}
                  {isAutoRenewing ? 'renews' : 'ends'}
                </div>
                <span className="font-semibold">{renewalDate}</span>
                {!!grants.view?.remainingFreeMs && (
                  <span className="text-ink-600 text-right text-xs">
                    includes{' '}
                    {formatMembershipDays(grants.view.remainingFreeMs, 'free')}
                  </span>
                )}
              </Col>
            ) : (
              <Col className="items-end gap-0.5">
                <span className="text-ink-600 text-xs">Balance</span>
                <span className="font-semibold tabular-nums">
                  {formatMoney(user.balance)}
                </span>
              </Col>
            )}
          </Row>
        )}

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

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">Choose a plan</h2>
          <TierSelector
            currentTier={currentTier}
            selectedTier={selectedTier}
            hoveredTier={hoveredTier}
            onSelect={selectTier}
            onHover={setHoveredTier}
            onHoverEnd={() => setHoveredTier(null)}
            variant="page"
          />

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
          {user === null && (
            <Button color="indigo" size="xl" onClick={firebaseLogin}>
              Sign in to subscribe
            </Button>
          )}
          {user && (checkoutGrantView || canCancel) && (
            <SubscribeButton
              tier={selectedTier}
              {...checkout}
              effectiveBalance={effectiveBalance}
              loading={purchasing === TIER_ITEMS[selectedTier].id || cancelling}
              disabled={
                !!purchasing ||
                cancelling ||
                refreshingMembership ||
                membershipRefreshFailed
              }
              onClick={() => confirmation.open(selectedTier)}
              onCancelClick={() => setConfirmingCancel(true)}
              entitlements={user?.entitlements}
              isAutoRenewing={checkout.currentEntitlement?.autoRenew}
            />
          )}
        </section>
        <BenefitsTable
          currentTier={benefitTier}
          activeTier={hoveredTier ?? selectedTier}
        />

        {/* Monthly Value Breakdown */}
        <MonthlyValueBreakdown
          comparatorTier={comparison ?? defaultComparison}
          onSelectTier={selectTier}
          userNetWorth={userNetWorth}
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

type ComparisonTier = 'free' | SupporterTier
const COMPARISON_TIERS: ComparisonTier[] = ['free', ...TIER_ORDER]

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
  comparatorTier,
  onSelectTier,
  userNetWorth,
}: {
  comparatorTier: ComparisonTier
  onSelectTier: (tier: ComparisonTier) => void
  userNetWorth?: number
}) {
  const [referralsPerMonth, setReferralsPerMonth] = useState(0)
  const isSubscriberTier = comparatorTier !== 'free'
  const multipliers = TIER_BENEFITS[comparatorTier]
  const mult = multipliers.questMultiplier
  const refMult = multipliers.referralMultiplier
  const cost = isSubscriberTier ? SUPPORTER_TIERS[comparatorTier].price : 0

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
    ? SUPPORTER_BENEFITS[comparatorTier]
    : null
  const extraLeverageMultiple = subBenefits
    ? subBenefits.maxLoanNetWorthPercent - MAX_LOAN_NET_WORTH_PERCENT
    : 0
  const netWorth =
    userNetWorth && Number.isFinite(userNetWorth) && userNetWorth > 0
      ? userNetWorth
      : 10000
  const extraCapital = Math.round(netWorth * extraLeverageMultiple)
  const breakEvenPercent =
    extraCapital > 0 ? (Math.max(0, -netVsFree) / extraCapital) * 100 : 0

  return (
    <div className="bg-canvas-0 border-ink-200 rounded-xl border p-3 sm:p-4">
      <Row className="mb-2 flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Monthly value</h2>
        <Row className="bg-ink-100 gap-0.5 rounded-full p-1">
          {COMPARISON_TIERS.map((tier) => (
            <button
              key={tier}
              aria-pressed={comparatorTier === tier}
              onClick={() => onSelectTier(tier)}
              className={clsx(
                'rounded-full px-2.5 py-1.5 text-xs font-semibold transition-colors sm:px-3',
                comparatorTier === tier
                  ? 'bg-canvas-0 text-ink-900 shadow-sm'
                  : 'text-ink-600 hover:text-ink-900'
              )}
            >
              {EFFECTIVE_TIER_LABELS[tier]}
            </button>
          ))}
        </Row>
      </Row>
      <p className="text-ink-600 mb-4 text-sm">
        Estimated mana at {mult}× rewards if you predict and share daily and
        create 3 questions a week.
      </p>

      <Col className="gap-2 text-sm">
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
                aria-label="Remove a referral"
                disabled={!referralsPerMonth}
                onClick={() =>
                  setReferralsPerMonth(Math.max(0, referralsPerMonth - 1))
                }
                className="bg-ink-100 hover:bg-ink-200 h-7 w-7 rounded-md font-bold disabled:opacity-50"
              >
                −
              </button>
              <span className="min-w-[1.5rem] text-center text-sm font-medium tabular-nums">
                {referralsPerMonth}
              </span>
              <button
                aria-label="Add a referral"
                onClick={() => setReferralsPerMonth(referralsPerMonth + 1)}
                className="bg-ink-100 hover:bg-ink-200 h-7 w-7 rounded-md font-bold"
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
        <p className="bg-canvas-50 text-ink-600 mt-3 rounded-lg p-3 text-sm">
          Select a paid plan to compare its extra rewards with its monthly cost.
        </p>
      ) : netVsFree >= 0 ? (
        <p className="mt-3 rounded-lg bg-teal-50 p-3 text-sm text-teal-800">
          At this activity level, the extra rewards cover the monthly cost.
        </p>
      ) : extraLeverageMultiple > 0 ? (
        <p className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
          Breaking even would require a {breakEvenPercent.toFixed(1)}% monthly
          return on the extra borrowing capacity, before interest.
        </p>
      ) : null}
    </div>
  )
}
