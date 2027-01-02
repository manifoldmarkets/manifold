import { useState } from 'react'
import { ArrowDownIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import Image from 'next/image'
import Link from 'next/link'
import toast from 'react-hot-toast'

import { RanksType } from 'common/achievements'
import { APIResponse } from 'common/api/schema'
import { isAdminId } from 'common/envs/constants'
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  SHOWCASE_SLOT_UNLOCKS,
  TrophyCategory,
  TrophyDefinition,
  TrophyMilestonePair,
  TrophyMilestoneRef,
  computeAllTrophyProgress,
  countClaimedMilestones,
  countEarnedMilestones,
  getAutomaticClaims,
  getClaimableMilestones,
  getClaimedMilestoneIds,
  getHighestClaimedMilestone,
  getNetWorthStatus,
  getMilestone,
  getTrophyDefinition,
  getTotalPossibleMilestones,
  getTrophyDefinitionsFor,
  withoutUnstartedRetired,
  getTrophyDisplayStats,
  getTrophyPinId,
  isEmptyClaimPrize,
  isTrophyPrizePaused,
  formatMembershipResult,
  summarizeMembershipResults,
} from 'common/trophies'
import {
  formatMoney,
  formatMoneyUSD,
  formatWithCommas,
} from 'common/util/format'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { openShowcasePicker } from 'web/components/trophies/open-showcase-picker'
import { TrophyGrid, trophyCardId } from 'web/components/trophies/trophy-card'
import { claimTrophies } from './claim-trophies'
import { TrophyReadySection } from './trophy-ready-section'
import { TrophyClaimModal, TrophyDialog } from './trophy-claim-modal'
import { TrophyOnboardingSection } from './trophy-onboarding-section'
import { formatPrizeText } from './trophy-prize-chip'
import { useTrophyPrizeAccount } from 'web/hooks/use-trophy-prize-account'
import { useUser } from 'web/hooks/use-user'
import { useUserAchievements } from 'web/hooks/use-user-achievements'
import {
  addTrophyClaims,
  addTrophyRewards,
  refreshUserTrophies,
  replaceTrophyClaims,
  useUserTrophies,
} from 'web/hooks/use-user-trophies'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'

export function TrophiesTab(props: {
  userId: string
  isOwnProfile: boolean
  // The account's signup time, for an exact Account Age countdown.
  accountCreatedTime?: number
}) {
  const { userId, isOwnProfile, accountCreatedTime } = props

  // Both shared live with ProfileShowcase, so a claim shows up there at once
  // and both show the same stats.
  const {
    achievements,
    error: achievementsError,
    loading: achievementsLoading,
    retry: retryAchievements,
  } = useUserAchievements(userId)
  const { trophies, error: trophiesError } = useUserTrophies(userId)

  const currentUser = useUser()
  const isAdmin = !!currentUser && isAdminId(currentUser.id)
  // The signed-in account's standing. Prizes show on your own profile only.
  const snapshot = useTrophyPrizeAccount(isOwnProfile)
  const prizeAccount = snapshot?.account

  const [claimingId, setClaimingId] = useState<string | null>(null)
  const [justClaimed, setJustClaimed] = useState<string | null>(null)
  const [dialog, setDialog] = useState<TrophyDialog | null>(null)
  const [focusRequest, setFocusRequest] = useState<TrophyMilestonePair>()

  // After a first claim. The tab's "How trophies work" link opens the same
  // explainer with no trophy to highlight afterwards.
  const openExplainer = (trophyId: string) => {
    setDialog({ step: 'explainer', trophyId })
    track('trophy explainer shown', { source: 'first claim' })
  }
  const pinTrophy = (trophyId: string) => {
    setDialog(null)
    setJustClaimed(null)
    openShowcasePicker(userId, { pinId: getTrophyPinId(trophyId) })
  }

  const handleClaim = (trophyId: string, milestoneId: string) =>
    handleClaims([{ trophyId, milestoneId }])

  const handleClaims = async (targets: TrophyMilestoneRef[], bulk = false) => {
    if (claimingId || !trophies || !isOwnProfile || !targets.length) return
    setFocusRequest(undefined)
    setClaimingId(bulk ? 'all' : targets[0].trophyId)
    try {
      const { last, newlyClaimed, prize, failures } = await claimTrophies(
        targets,
        (target) => api('claim-trophy', { userId, ...target })
      )
      if (failures.length) {
        const { target, message } = failures[0]
        const name = getTrophyDefinition(target.trophyId)?.label
        toast.error(
          !bulk
            ? message
            : failures.length === 1
            ? `Couldn't claim ${name}. ${message}`
            : `Couldn't claim ${failures.length} trophies. ${message}`
        )
      }
      if (!last) return
      const { claims, rewarded } = last
      const { trophyId, milestoneId } = newlyClaimed[0] ?? last
      const paid = !isEmptyClaimPrize(prize)
      if (prize.membership.length || prizeAccount?.grants?.hasPendingRewards)
        void snapshot?.refresh()
      addTrophyClaims(userId, claims)
      addTrophyRewards(userId, rewarded)
      const first =
        trophies.claims.length === 0 &&
        newlyClaimed.length > 0 &&
        claims.length === newlyClaimed.length
      const definition = getTrophyDefinition(trophyId)
      const milestone =
        definition &&
        (getHighestClaimedMilestone(definition, newlyClaimed) ??
          getMilestone(definition, milestoneId))
      if (
        definition &&
        milestone &&
        (first || paid || (bulk && newlyClaimed.length))
      ) {
        setJustClaimed(null)
        setDialog({
          step: 'celebration',
          trophyId,
          milestone,
          more: Math.max(0, newlyClaimed.length - 1),
          prize,
          prizePaused:
            !paid &&
            isTrophyPrizePaused(definition, milestone, rewarded, prizeAccount),
          first,
          collected: newlyClaimed.length === 0,
        })
        track('trophy claim modal shown', {
          trophyId,
          milestoneId: milestone.id,
          first,
          rewardAmount: prize.mana,
          freezes: prize.freezes,
          membershipDays: prize.membership.reduce((sum, m) => sum + m.days, 0),
        })
      } else {
        setJustClaimed(trophyId)
        if (paid) {
          toast.success(
            `Trophy prize: ${[
              ...formatPrizeText({ ...prize, membership: [] }),
              ...summarizeMembershipResults(prize.membership).map(
                formatMembershipResult
              ),
            ].join(' · ')}`
          )
        }
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      // Read receipts once, including any claims committed before a lost response.
      void refreshUserTrophies(userId)
      if (targets.some((t) => t.trophyId === 'net-worth')) retryAchievements()
      setClaimingId(null)
    }
  }

  const handleUnclaim = async (trophyId: string) => {
    try {
      const { claims } = await api('unclaim-trophy', { trophyId, userId })
      replaceTrophyClaims(userId, claims)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }

  // A function: the side-by-side sizing only works inside the top row.
  const onboarding = (className?: string, hasReady?: boolean) =>
    isOwnProfile &&
    trophies?.starter && (
      <TrophyOnboardingSection
        userId={userId}
        starter={trophies.starter}
        hasReady={hasReady}
        claims={trophies.claims}
        rewarded={trophies.rewarded}
        prizeAccount={prizeAccount}
        className={className}
      />
    )
  const modal = dialog && isOwnProfile && trophies && (
    <TrophyClaimModal
      dialog={dialog}
      prizeAccount={prizeAccount}
      onClose={() => {
        if (dialog.step === 'explainer' && dialog.trophyId) {
          setJustClaimed(dialog.trophyId)
        }
        setDialog(null)
      }}
      onExplain={openExplainer}
      onPin={pinTrophy}
    />
  )

  if (!achievements) {
    return (
      <Col className="gap-6 pt-4">
        {onboarding()}
        {modal}
        <Col className="items-center gap-2 py-8">
          {achievementsError && !achievementsLoading ? (
            <>
              <div className="text-ink-500 text-sm">Stats couldn't load.</div>
              <button
                className="text-primary-600 text-sm font-medium hover:underline"
                onClick={retryAchievements}
              >
                Try again
              </button>
            </>
          ) : (
            <div className="text-ink-400 text-sm">Loading trophies...</div>
          )}
        </Col>
      </Col>
    )
  }
  // A later refresh failed: the stats shown may be out of date.
  const refreshFailed = !!achievementsError && !achievementsLoading
  if (!trophies) {
    return (
      <Col className="gap-6 pt-4">
        <div className="text-ink-500 py-4 text-center text-sm">
          {trophiesError
            ? "Trophies couldn't load. Try again later."
            : 'Loading trophies...'}
        </div>
        {refreshFailed && <StatsRefreshNotice onRetry={retryAchievements} />}
        <AchievementsSection data={achievements} />
      </Col>
    )
  }

  const { claims, starter, ranks, ranksComputedTime } = trophies
  const stats = getTrophyDisplayStats(achievements, trophies)
  const earnableDefs = withoutUnstartedRetired(
    getTrophyDefinitionsFor(!!starter, !isOwnProfile || !!starter, {
      starter,
      publicClaims: isOwnProfile ? undefined : claims,
    }),
    stats,
    claims
  )
  const netWorth = getNetWorthStatus(stats, claims)
  const reached = countEarnedMilestones(stats, claims, earnableDefs)
  const total = getTotalPossibleMilestones(earnableDefs)
  const claimedCount = countClaimedMilestones(claims)

  const claimedIdsByTrophy = new Map(
    earnableDefs.map((d) => [d.id, getClaimedMilestoneIds(claims, d.id)])
  )
  // Nightly titles are public, even when the trophy has no claims.
  const visibleDefs = isOwnProfile
    ? earnableDefs
    : earnableDefs.filter(
        (d) =>
          claimedIdsByTrophy.get(d.id)?.size ||
          (d.id === 'net-worth' &&
            (netWorth.current || netWorth.previousBest)) ||
          (d.ranked && ranks.some((r) => r.trophyId === d.id))
      )
  // Visitors have no starter object, but their grid includes claimed starters.
  const progressList = computeAllTrophyProgress(stats, visibleDefs)

  const byCategory = new Map<TrophyCategory, TrophyDefinition[]>(
    CATEGORY_ORDER.map((c) => [c, []])
  )
  for (const def of visibleDefs) byCategory.get(def.category)?.push(def)
  // Visit each tier in grid order, lowest first, so a single claim doesn't
  // skip over other unclaimed tiers of that trophy.
  const ready = isOwnProfile
    ? getClaimableMilestones(stats, claims, [...byCategory.values()].flat())
    : []
  const hasReady = ready.length > 0
  // An optional starter milestone (e.g. membership) can stay unfinished
  // indefinitely. Only lead with this category when there's a claim there.
  const categoryOrder: TrophyCategory[] = ready.some(
    ({ definition }) => definition.category === 'starter'
  )
    ? CATEGORY_ORDER
    : [...CATEGORY_ORDER.filter((c) => c !== 'starter'), 'starter']

  // Admin unclaim lists a trophy only if it has a claim beyond what an older
  // account holds automatically: unclaiming leaves those held.
  const automatic =
    accountCreatedTime === undefined
      ? []
      : getAutomaticClaims(accountCreatedTime)
  const claimedTrophyIds = earnableDefs
    .filter((d) => {
      const held = getClaimedMilestoneIds(automatic, d.id)
      return [...(claimedIdsByTrophy.get(d.id) ?? [])].some((m) => !held.has(m))
    })
    .map((d) => d.id)

  return (
    <Col className="gap-6 pt-4">
      {modal}
      {/* The summary and pin tracker share the space beside a long claim list. */}
      <div className="flex flex-col gap-6 md:flex-row md:flex-wrap md:gap-x-4">
        {onboarding(TOP_CARD, hasReady)}
        {hasReady && (
          <TrophyReadySection
            className={clsx(TOP_CARD, 'md:self-start')}
            ready={ready}
            rewarded={trophies.rewarded}
            prizeAccount={prizeAccount}
            claimingId={claimingId}
            onExplore={setFocusRequest}
            onClaim={handleClaim}
            onConfirm={(targets) => handleClaims(targets, true)}
          />
        )}
        <div
          className={
            hasReady ? clsx(TOP_CARD, 'flex flex-col gap-5') : 'contents'
          }
        >
          <Col
            className={clsx('gap-1', !hasReady && 'md:order-2 md:basis-full')}
          >
            <Row className="items-center gap-2">
              <span className="text-2xl" aria-hidden>
                {'\u{1F3C6}'}
              </span>
              <Col className="gap-0">
                <span className="text-ink-900 text-lg font-bold">
                  {isOwnProfile
                    ? `${reached} of ${total} trophies earned`
                    : `${claimedCount} ${
                        claimedCount === 1 ? 'trophy' : 'trophies'
                      } claimed`}
                </span>
                {hasReady && (
                  <a
                    href={`#${trophyCardId(ready[0].definition.id)}`}
                    className="inline-flex items-center gap-1 self-start py-1 text-sm font-semibold text-amber-700 underline underline-offset-2 hover:text-amber-800 dark:text-amber-400 dark:hover:text-amber-300"
                    onClick={(event) => {
                      event.preventDefault()
                      setFocusRequest(ready[0])
                    }}
                  >
                    {ready.length} ready to claim
                    <ArrowDownIcon className="h-3.5 w-3.5" />
                  </a>
                )}
              </Col>
            </Row>
            {isOwnProfile && (
              <div className="text-ink-500 text-sm">
                Earn trophies by trading, making markets and being active. Pin
                your favourites to your profile.{' '}
                <button
                  type="button"
                  className="text-primary-600 hover:underline"
                  onClick={() => {
                    setDialog({ step: 'explainer' })
                    track('trophy explainer shown', { source: 'tab' })
                  }}
                >
                  How trophies work
                </button>
              </div>
            )}
          </Col>

          {refreshFailed && (
            <StatsRefreshNotice
              className={hasReady ? undefined : 'md:order-2 md:basis-full'}
              onRetry={retryAchievements}
            />
          )}

          {isOwnProfile && (
            <ShowcaseSlotTracker
              className={
                hasReady
                  ? undefined
                  : clsx(TOP_CARD, 'md:order-1 md:justify-center')
              }
              claimedCount={claimedCount}
              reachedCount={claimedCount + ready.length}
            />
          )}
        </div>
      </div>

      {categoryOrder.map((category) => {
        const defs = byCategory.get(category)
        if (!defs?.length) return null
        return (
          <Col key={category} className="gap-3">
            <div className="text-ink-800 flex items-center gap-2 text-sm font-semibold uppercase tracking-wider">
              {CATEGORY_LABELS[category]}
              <span className="bg-ink-200 h-px flex-1" />
            </div>
            <TrophyGrid
              progressList={progressList}
              previousBestNetWorth={netWorth.previousBest}
              ranks={ranks}
              definitions={defs}
              claimedIdsByTrophy={claimedIdsByTrophy}
              rewarded={trophies.rewarded}
              paidPrizes={trophies.paidPrizes}
              isOwnProfile={isOwnProfile}
              prizeAccount={prizeAccount}
              onClaim={handleClaim}
              claimingId={claimingId}
              focusRequest={focusRequest}
              justClaimedId={justClaimed}
              accountCreatedTime={accountCreatedTime}
              onPinToProfile={pinTrophy}
            />
          </Col>
        )
      })}

      <AchievementsSection data={achievements} />

      <AboutTrophies ranksComputedTime={ranksComputedTime} />

      {isAdmin && isOwnProfile && claimedTrophyIds.length > 0 && (
        <Col className="border-ink-200 mt-4 gap-2 rounded-lg border border-dashed p-3">
          <span className="text-ink-500 font-mono text-xs">
            [ADMIN] Unclaim trophies
          </span>
          <Row className="flex-wrap gap-2">
            {claimedTrophyIds.map((trophyId) => (
              <button
                key={trophyId}
                className="bg-scarlet-100 text-scarlet-700 hover:bg-scarlet-200 rounded px-2 py-1 text-xs"
                onClick={() => handleUnclaim(trophyId)}
              >
                {trophyId}
              </button>
            ))}
          </Row>
        </Col>
      )}
    </Col>
  )
}

// A quiet note at the foot of the tab; the "How trophies work" link opens the
// explainer modal instead. Copy is Tod's, verbatim (11/28).
function AboutTrophies(props: { ranksComputedTime: number | null }) {
  const { ranksComputedTime } = props
  return (
    <Col className="border-ink-200 text-ink-600 gap-2 border-t pt-4 text-sm">
      <span className="text-ink-900 font-semibold">About trophies</span>
      <p>
        Trophies are awarded for your achievements on Manifold. Most trophies
        are kept forever, but some may be lost due to changing tiers or
        thresholds. The net worth trophy is an exception, and is lost as your
        net worth falls.
      </p>
      <p>
        Pin your favourite trophies to your profile. As you claim more tiers,
        more pin slots become available. Some trophies are ranked. The top 25
        hold a Super title, the top 5 a Mega title and #1 a crown, for as long
        as they stay there. Claim and pin a ranked trophy to show its title.
      </p>
      <p>
        Calculations for ranks occur nightly
        {ranksComputedTime != null &&
          `, last updated ${formatUpdatedTime(ranksComputedTime)}`}
        .
      </p>
      <p>
        Gaming trophies isn't allowed. See the{' '}
        <Link
          href="/community-guidelines/trophies"
          className="text-primary-600 hover:underline"
        >
          trophy rules
        </Link>
        .
      </p>
    </Col>
  )
}

// In the reader's own time zone, named: "Dec 3, 12:04 AM PST".
const formatUpdatedTime = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  })

// The two cards at the top: side by side when both fit, each at least 21rem
// so Next trophy's button stays on its row; one alone takes the full width.
const TOP_CARD = 'md:min-w-0 md:flex-[1_1_21rem]'

function StatsRefreshNotice(props: {
  onRetry: () => void
  className?: string
}) {
  return (
    <Row
      className={clsx(
        'text-ink-500 items-center gap-2 text-sm',
        props.className
      )}
    >
      <span>Couldn't refresh these stats.</span>
      <button
        className="text-primary-600 font-medium hover:underline"
        onClick={props.onRetry}
      >
        Try again
      </button>
    </Row>
  )
}

function ShowcaseSlotTracker(props: {
  claimedCount: number
  reachedCount: number // permanent claims plus currently claimable milestones
  className?: string
}) {
  const { claimedCount, reachedCount, className } = props
  const maxClaims = SHOWCASE_SLOT_UNLOCKS[SHOWCASE_SLOT_UNLOCKS.length - 1]
  const claimedPct = Math.min(claimedCount / maxClaims, 1) * 100
  const ghostPct = Math.min(reachedCount / maxClaims, 1) * 100

  const unlockedCount = SHOWCASE_SLOT_UNLOCKS.filter(
    (needed) => claimedCount >= needed
  ).length
  const nextUnlock = SHOWCASE_SLOT_UNLOCKS.find(
    (needed) => claimedCount < needed
  )
  // Every pin unlocked: nothing left to track.
  if (nextUnlock === undefined) return null

  return (
    <Col
      className={clsx(
        'gap-2.5 rounded-xl border border-amber-400/40 bg-amber-50/50 px-4 py-3 dark:border-amber-500/20 dark:bg-amber-950/10',
        className
      )}
    >
      <Row className="items-center gap-2">
        <span className="text-base" aria-hidden>
          {'\u{1F3C6}'}
        </span>
        <Col className="min-w-0 flex-1 gap-0.5">
          <span className="text-ink-900 text-sm font-semibold">
            {unlockedCount} / {SHOWCASE_SLOT_UNLOCKS.length} profile pins
          </span>
          <span className="text-ink-500 text-xs">
            Claim {nextUnlock - claimedCount} more milestones to unlock pin{' '}
            {unlockedCount + 1}
          </span>
        </Col>
      </Row>

      <div className="relative">
        <div className="relative h-2.5 w-full overflow-hidden rounded-full border border-amber-300/60 bg-amber-100/30 dark:border-amber-700/40 dark:bg-amber-900/30">
          {/* Earned but unclaimed */}
          {ghostPct > claimedPct && (
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-amber-300/60 to-yellow-400/50 dark:from-amber-600/30 dark:to-yellow-600/30"
              style={{ width: `${ghostPct}%` }}
            />
          )}
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-amber-400 via-yellow-500 to-amber-500 transition-all"
            style={{ width: `${claimedPct}%` }}
          />
        </div>

        <Row className="mt-1.5 justify-between">
          {SHOWCASE_SLOT_UNLOCKS.map((needed, i) => {
            const unlocked = claimedCount >= needed
            return (
              <Row key={needed} className="items-center gap-1">
                <div
                  className={clsx(
                    'flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[9px] font-bold',
                    unlocked
                      ? 'bg-amber-500 text-white shadow-sm dark:bg-amber-400 dark:text-amber-950'
                      : 'border border-amber-300/60 bg-amber-100/50 text-amber-400 dark:border-amber-600/40 dark:bg-amber-900/30 dark:text-amber-600'
                  )}
                >
                  {i + 1}
                </div>
                <span
                  className={clsx(
                    'text-[11px] leading-none',
                    unlocked
                      ? 'font-medium text-amber-700 dark:text-amber-400'
                      : 'text-ink-400'
                  )}
                >
                  {unlocked ? 'Unlocked' : `${needed}`}
                </span>
              </Row>
            )
          })}
        </Row>
      </div>
    </Col>
  )
}

// ---------------------------------------------------------------------------
// Achievements / Stats section (moved from profile page)
// ---------------------------------------------------------------------------

const RANK_KEY_BY_ID: Record<string, keyof RanksType> = {
  totalVolumeMana: 'volume',
  totalReferrals: 'totalReferrals',
  totalReferredProfitMana: 'totalReferredProfit',
  creatorTraders: 'creatorTraders',
  totalLiquidityCreatedMarkets: 'liquidity',
  profitableMarketsCount: 'profitableMarkets',
  unprofitableMarketsCount: 'unprofitableMarkets',
  largestProfitableTradeValue: 'largestProfitableTrade',
  largestUnprofitableTradeValue: 'largestUnprofitableTrade',
  seasonsPlatinumOrHigher: 'seasonsPlatinumOrHigher',
  seasonsDiamondOrHigher: 'seasonsDiamondOrHigher',
  seasonsMasters: 'seasonsMasters',
  largestLeagueSeasonEarnings: 'largestLeagueSeasonEarnings',
  numberOfComments: 'comments',
  totalTradesCount: 'trades',
  totalMarketsCreated: 'marketsCreated',
  accountAgeYears: 'accountAge',
  longestBettingStreak: 'longestBettingStreak',
  modTicketsResolved: 'modTickets',
  charityDonatedMana: 'charityDonated',
}

const ACHIEVEMENT_IMAGE_KEYS = [
  'accountAgeYears',
  'charityDonatedMana',
  'creatorTraders',
  'largestProfitableTradeValue',
  'largestLeagueSeasonEarnings',
  'largestUnprofitableTradeValue',
  'longestBettingStreak',
  'modTicketsResolved',
  'numberOfComments',
  'profitableMarketsCount',
  'seasonsDiamondOrHigher',
  'seasonsMasters',
  'seasonsPlatinumOrHigher',
  'totalLiquidityCreatedMarkets',
  'totalMarketsCreated',
  'totalReferrals',
  'totalReferredProfitMana',
  'totalTradesCount',
  'totalVolumeMana',
  'unprofitableMarketsCount',
] as const

const ACHIEVEMENT_IMAGES: Record<string, string> = Object.fromEntries(
  ACHIEVEMENT_IMAGE_KEYS.map((k) => [k, `/achievement-badges/${k}.png`])
)

type AchievementBucket =
  | 'Top 50 Users'
  | 'Top 200 Users'
  | 'Top 1000 Users'
  | 'Top 5000 Users'
  | 'Top 20,000 Users'
  | 'To Earn'

const BUCKET_STYLES: Record<AchievementBucket, string> = {
  'Top 50 Users': 'from-fuchsia-500 to-indigo-500',
  'Top 200 Users': 'from-indigo-500 to-sky-500',
  'Top 1000 Users': 'from-sky-500 to-teal-500',
  'Top 5000 Users': 'from-emerald-500 to-lime-500',
  'Top 20,000 Users': 'from-slate-500 to-zinc-500',
  'To Earn': 'from-zinc-400 to-zinc-600',
}

const BUCKET_ORDER: AchievementBucket[] = [
  'Top 50 Users',
  'Top 200 Users',
  'Top 1000 Users',
  'Top 5000 Users',
  'Top 20,000 Users',
  'To Earn',
]

function bucketOf(rank: number | null): AchievementBucket {
  if (rank == null) return 'To Earn'
  if (rank <= 50) return 'Top 50 Users'
  if (rank <= 200) return 'Top 200 Users'
  if (rank <= 1000) return 'Top 1000 Users'
  if (rank <= 5000) return 'Top 5000 Users'
  if (rank <= 20000) return 'Top 20,000 Users'
  return 'To Earn'
}

function AchievementsSection(props: {
  data: APIResponse<'get-user-achievements'>
}) {
  const { data } = props

  const defs = [
    {
      id: 'totalVolumeMana',
      title: 'Any Whales?',
      desc: 'Total trading volume.',
      fmt: () => formatMoney(data.totalVolumeMana, 'MANA'),
    },
    {
      id: 'totalReferrals',
      title: 'Manifold Hype Man',
      desc: 'Friends you brought to Manifold.',
      fmt: () => formatWithCommas(data.totalReferrals),
    },
    {
      id: 'totalReferredProfitMana',
      title: 'Proud Parent',
      desc: 'Profit earned by your referrals.',
      fmt: () => formatMoney(data.totalReferredProfitMana, 'MANA'),
    },
    {
      id: 'creatorTraders',
      title: 'Fan Favorite',
      desc: 'Traders on your markets, counted once per market.',
      fmt: () => formatWithCommas(data.creatorTraders),
    },
    {
      id: 'totalLiquidityCreatedMarkets',
      title: 'No Slippage Here',
      desc: 'Total liquidity across all your created markets.',
      fmt: () => formatMoney(data.totalLiquidityCreatedMarkets, 'MANA'),
    },
    {
      id: 'profitableMarketsCount',
      title: 'Market Maven',
      desc: 'Number of markets you made a profit on.',
      fmt: () => formatWithCommas(data.profitableMarketsCount),
    },
    {
      id: 'unprofitableMarketsCount',
      title: 'Ineffective Altruism',
      desc: 'Number of markets you lost mana on.',
      fmt: () => formatWithCommas(data.unprofitableMarketsCount),
    },
    {
      id: 'largestProfitableTradeValue',
      title: 'Biggest Win',
      desc: 'Largest profit made on a single market.',
      fmt: () => formatMoney(data.largestProfitableTradeValue, 'MANA'),
    },
    {
      id: 'largestUnprofitableTradeValue',
      title: 'Wealth Redistributor',
      desc: 'Largest loss made on a single market.',
      fmt: () => formatMoney(data.largestUnprofitableTradeValue, 'MANA'),
    },
    {
      id: 'seasonsPlatinumOrHigher',
      title: 'Positively Platinum',
      desc: 'Seasons finished Platinum or higher.',
      fmt: () => formatWithCommas(data.seasonsPlatinumOrHigher),
    },
    {
      id: 'seasonsDiamondOrHigher',
      title: 'Diamond Hands',
      desc: 'Seasons finished Diamond or higher.',
      fmt: () => formatWithCommas(data.seasonsDiamondOrHigher),
    },
    {
      id: 'seasonsMasters',
      title: 'Master Mind',
      desc: 'Seasons finished Masters.',
      fmt: () => formatWithCommas(data.seasonsMasters),
    },
    {
      id: 'largestLeagueSeasonEarnings',
      title: 'Sensational Season',
      desc: 'Largest earnings in a single season.',
      fmt: () => formatMoney(data.largestLeagueSeasonEarnings, 'MANA'),
    },
    {
      id: 'numberOfComments',
      title: 'Chatterbox',
      desc: 'Comments you’ve posted.',
      fmt: () => formatWithCommas(data.numberOfComments),
    },
    {
      id: 'totalTradesCount',
      title: 'High Frequency Trader',
      desc: 'Total trades executed (excludes API trades).',
      fmt: () => formatWithCommas(data.totalTradesCount),
    },
    {
      id: 'totalMarketsCreated',
      title: 'Doing The Hard Part',
      desc: 'Public markets you\u2019ve created (not unlisted or deleted).',
      fmt: () => formatWithCommas(data.totalMarketsCreated),
    },
    {
      id: 'accountAgeYears',
      title: 'Age Is Just A Number',
      desc: 'Account age in years.',
      fmt: () => {
        // Rounded down, like the Account Age trophy: 0.99 years is 11 months.
        // Never below zero (a signup time a moment ahead of the database
        // clock gives a tiny negative age).
        const ageYears = data.accountAgeYears
        const totalMonths = Number.isFinite(ageYears)
          ? Math.max(0, Math.floor(ageYears * 12))
          : 0
        const years = Math.floor(totalMonths / 12)
        const months = totalMonths % 12
        return `${years} ${years === 1 ? 'year' : 'years'} ${months} ${
          months === 1 ? 'month' : 'months'
        }`
      },
    },
    {
      id: 'longestBettingStreak',
      title: 'Longest Daily Streak',
      desc: 'Longest consecutive days trading.',
      fmt: () => formatWithCommas(data.longestBettingStreak),
    },
    {
      id: 'modTicketsResolved',
      title: 'Helpful Moderator',
      desc: 'Mod tickets resolved (since mod rewards).',
      fmt: () => formatWithCommas(data.modTicketsResolved),
    },
    {
      id: 'charityDonatedMana',
      title: 'Giver',
      desc: 'Total donated to charity (USD).',
      fmt: () => formatMoneyUSD(data.charityDonatedMana, true),
    },
  ] as const

  const achs = defs.map(({ id, title, desc, fmt }) => {
    const key = RANK_KEY_BY_ID[id]
    const raw = data[id] ?? 0
    const rk = key ? data.ranks?.[key]?.rank ?? null : null
    const pc = key ? data.ranks?.[key]?.percentile ?? null : null
    return {
      id,
      title,
      desc,
      value: fmt(),
      rank: raw === 0 ? null : rk,
      percentile: raw === 0 ? null : pc,
    }
  })

  const byBucket: Record<AchievementBucket, typeof achs> = {
    'Top 50 Users': [],
    'Top 200 Users': [],
    'Top 1000 Users': [],
    'Top 5000 Users': [],
    'Top 20,000 Users': [],
    'To Earn': [],
  }
  achs.forEach((a) => {
    byBucket[bucketOf(a.rank)].push(a)
  })

  return (
    <Col className="gap-6">
      <Col className="gap-1">
        <Row className="items-center gap-2">
          <span className="text-2xl">{'\u{2728}'}</span>
          <span className="text-ink-900 text-lg font-bold">
            Stats & Achievements
          </span>
        </Row>
        <span className="text-ink-500 text-sm">
          Your rank among all Manifold users for each stat.
        </span>
      </Col>

      {BUCKET_ORDER.map((bucket) => {
        const items = byBucket[bucket]
        if (!items.length) return null
        const sorted = items.slice().sort((a, b) => {
          const ra = a.rank ?? Infinity
          const rb = b.rank ?? Infinity
          if (ra !== rb) return ra - rb
          return (a.percentile ?? Infinity) - (b.percentile ?? Infinity)
        })
        return (
          <Col key={bucket} className="gap-3">
            <div className="text-ink-800 flex items-center gap-2 text-sm font-semibold uppercase tracking-wider">
              {bucket}
              <span className="bg-ink-200 h-px flex-1" />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {sorted.map((a) => (
                <AchievementBadgeCard
                  key={a.id}
                  title={a.title}
                  description={a.desc}
                  value={a.value}
                  rank={a.rank}
                  percentile={a.percentile}
                  imageSrc={
                    ACHIEVEMENT_IMAGES[a.id] ||
                    '/achievement-badges/totalVolumeMana.png'
                  }
                  bucket={bucket}
                />
              ))}
            </div>
          </Col>
        )
      })}
    </Col>
  )
}

function AchievementBadgeCard(props: {
  title: string
  description: string
  value: string
  rank: number | null
  percentile: number | null
  bucket: AchievementBucket
  imageSrc?: string
}) {
  const { title, description, value, rank, percentile, bucket, imageSrc } =
    props

  return (
    <div
      className="border-ink-200 group relative rounded-lg border p-[1px] transition-shadow hover:shadow-md"
      aria-label={title}
    >
      {rank != null && rank <= 20000 && (
        <div className="absolute right-0 top-0 z-20">
          <div className="bg-primary-500 text-ink-0 rounded-bl-md rounded-tr-lg px-1.5 py-0.5 text-[10px] font-semibold shadow-sm">
            #{rank}
          </div>
        </div>
      )}
      <div
        className={clsx(
          'h-full rounded-lg bg-gradient-to-br',
          BUCKET_STYLES[bucket]
        )}
      >
        <div className="bg-canvas-0 flex h-full items-center gap-3 rounded-[7px] px-3 py-2.5">
          <div
            className={clsx(
              'ring-ink-300/50 flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full ring-1',
              bucket === 'To Earn' && 'opacity-40 grayscale'
            )}
          >
            {imageSrc ? (
              <Image
                src={imageSrc}
                alt={title}
                width={48}
                height={48}
                className="h-12 w-12 scale-125 rounded-full object-contain"
              />
            ) : null}
          </div>
          <div
            className={clsx(
              'min-w-0 flex-1',
              bucket === 'To Earn' && 'opacity-40'
            )}
          >
            <div className="text-ink-900 text-sm font-semibold leading-tight">
              {title}
            </div>
            <div className="text-ink-600 text-xs leading-snug">
              {description}
            </div>
            <div className="text-ink-900 text-sm font-medium">{value}</div>
          </div>

          <div className="pointer-events-none absolute left-full top-4 z-20 hidden pl-3 group-hover:block">
            <div className="bg-canvas-50 text-ink-900 border-ink-200 w-56 rounded-md border p-2.5 shadow-xl">
              <div className="text-sm font-semibold">Rank: {rank ?? 'N/A'}</div>
              <div className="text-ink-600 my-0.5 text-xs">
                {percentile != null
                  ? `Top ${Number(
                      Math.max(percentile, 0.01).toFixed(2)
                    )}% of all users`
                  : 'N/A'}
              </div>
              <div className="text-ink-600 text-xs">Value: {value}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
