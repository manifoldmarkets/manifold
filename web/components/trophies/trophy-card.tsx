import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { findLastIndex } from 'lodash'
import {
  CheckCircleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from '@heroicons/react/solid'
import { QuestionMarkCircleIcon } from '@heroicons/react/outline'

import {
  type ComputedTrophyProgress,
  type TrophyDefinition,
  type TrophyMilestone,
  type TrophyMilestonePair,
  type TrophyMilestoneRef,
  type TrophyPaidPrize,
  type TrophyPrizeAccount,
  type TrophyRank,
  formatLeagueRemaining,
  getRankMilestone,
  getTopMilestone,
  getTrophyRankTier,
  hasRankPinArt,
  formatTrophyValue,
  getAccountAnniversaryTime,
  getTrophyBadgeImagePath,
  getTrophyCollectPrize,
  isStarterLesson,
  isMilestoneReached,
  isTrophyPrizePaused,
} from 'common/trophies'
import {
  EMPTY_PRIZE_TOTAL,
  TrophyPrizeTotal,
  isEmptyPrizeTotal,
} from 'common/trophy-prizes'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { Tooltip } from 'web/components/widgets/tooltip'
import { TrophyBadgeImage } from 'web/components/trophies/trophy-badge-image'
import { TrophyRankChip, TrophyRankRing } from './trophy-rank'
import {
  PausedTrophyPrize,
  PrizeChipParts,
  PrizeExplanation,
  RetryMembershipPreview,
  TrophyPrizeChip,
  getPrizeChipParts,
  getTrophyRowPrize,
  membershipPreviewStatus,
  describePrize,
} from './trophy-prize-chip'
import { TrophyInfoModal } from './trophy-info-modal'
import { TROPHY_TIER_STYLES } from 'web/components/trophies/trophy-styles'
import { useIsVisible } from 'web/hooks/use-is-visible'

export const trophyCardId = (id: string) => `trophy-card-${id}`

export function TrophyGrid(props: {
  progressList: ComputedTrophyProgress[]
  definitions: TrophyDefinition[]
  ranks: TrophyRank[]
  previousBestNetWorth?: TrophyMilestone | null
  claimedIdsByTrophy: Map<string, Set<string>>
  rewarded: TrophyMilestoneRef[]
  // What each paid milestone gave. The owner's only.
  paidPrizes?: TrophyPaidPrize[]
  isOwnProfile?: boolean
  // The owner's standing, to show what each milestone pays them. Not set on
  // someone else's profile, which shows no prizes.
  prizeAccount?: TrophyPrizeAccount
  onClaim?: (trophyId: string, milestoneId: string) => void
  claimingId?: string | null
  focusRequest?: TrophyMilestonePair
  justClaimedId?: string | null
  onPinToProfile?: (trophyId: string) => void
  // For an exact Account Age countdown.
  accountCreatedTime?: number
}) {
  const {
    progressList,
    definitions,
    claimedIdsByTrophy,
    rewarded,
    isOwnProfile,
    prizeAccount,
    onClaim,
    claimingId,
    justClaimedId,
    onPinToProfile,
    accountCreatedTime,
  } = props
  const progressMap = new Map(progressList.map((p) => [p.trophyId, p]))

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
      {definitions.map((def) => {
        const progress = progressMap.get(def.id)
        if (!progress) return null
        return (
          <TrophyCard
            key={
              def.id === 'net-worth'
                ? `net-worth/${progress.highestMilestone?.id ?? 'none'}`
                : def.id
            }
            previousBestNetWorth={props.previousBestNetWorth}
            definition={def}
            progress={progress}
            rank={props.ranks.find((r) => r.trophyId === def.id)}
            claimedIds={claimedIdsByTrophy.get(def.id) ?? EMPTY_SET}
            rewarded={rewarded}
            paidPrizes={props.paidPrizes}
            isOwnProfile={isOwnProfile}
            prizeAccount={prizeAccount}
            onClaim={onClaim}
            claimingId={claimingId}
            focusRequest={
              props.focusRequest?.definition.id === def.id
                ? props.focusRequest
                : undefined
            }
            justClaimed={justClaimedId === def.id}
            onPinToProfile={onPinToProfile}
            accountCreatedTime={accountCreatedTime}
          />
        )
      })}
    </div>
  )
}

const EMPTY_SET: Set<string> = new Set()

export function TrophyCard(props: {
  definition: TrophyDefinition
  rank?: TrophyRank
  previousBestNetWorth?: TrophyMilestone | null
  progress: ComputedTrophyProgress
  claimedIds: Set<string>
  rewarded: TrophyMilestoneRef[]
  paidPrizes?: TrophyPaidPrize[]
  isOwnProfile?: boolean
  prizeAccount?: TrophyPrizeAccount
  onClaim?: (trophyId: string, milestoneId: string) => void
  claimingId?: string | null
  focusRequest?: TrophyMilestonePair
  justClaimed?: boolean
  onPinToProfile?: (trophyId: string) => void
  accountCreatedTime?: number
}) {
  const {
    definition,
    rank,
    progress,
    claimedIds,
    rewarded,
    paidPrizes,
    isOwnProfile,
    prizeAccount,
    onClaim,
    claimingId,
    focusRequest,
    justClaimed,
    onPinToProfile,
    accountCreatedTime,
  } = props
  const { milestones } = definition
  const claiming = claimingId === definition.id
  const { currentValue, highestMilestone } = progress

  const isNetWorth = definition.id === 'net-worth'
  const best = isNetWorth ? props.previousBestNetWorth : null
  // Visitors see the current Net Worth tier even before it is claimed.
  const shown = isOwnProfile
    ? milestones
    : isNetWorth
    ? [highestMilestone ?? best].filter((m): m is TrophyMilestone => !!m)
    : milestones.filter((m) => claimedIds.has(m.id))
  const isEarned = (m: TrophyMilestone) =>
    isNetWorth
      ? isMilestoneReached(m, currentValue)
      : claimedIds.has(m.id) ||
        (!!isOwnProfile && isMilestoneReached(m, currentValue))
  const startIdx = findLastIndex(shown, isEarned)
  // Start on the highest milestone earned, or the first one.
  const [selectedIdx, setViewingIdx] = useState(Math.max(startIdx, 0))
  // Claims can be removed (admin unclaim) while the card is showing.
  const viewingIdx = Math.min(selectedIdx, shown.length - 1)

  const heldTier = getTrophyRankTier(rank?.rank)
  // A visitor can see a nightly title even before the owner claims a milestone.
  const rankOnly = !shown.length && !!heldTier
  const viewing =
    shown[viewingIdx] ??
    (rankOnly && rank ? getRankMilestone(definition, rank.value) : undefined)
  const [hasBeenVisible, setHasBeenVisible] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const { ref } = useIsVisible(
    () => setHasBeenVisible(true),
    true,
    !!viewing && typeof IntersectionObserver !== 'undefined'
  )
  const claimButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!focusRequest) return
    // A card may be showing a different tier. Reveal the requested one and
    // let the review dialog release focus before moving to the grid.
    const index = milestones.findIndex(
      (m) => m.id === focusRequest.milestone.id
    )
    if (index < 0) return
    setViewingIdx(index)
    const frame = requestAnimationFrame(() => {
      const button = claimButton.current
      const target = button && !button.disabled ? button : ref.current
      target?.focus({ preventScroll: true })
      ref.current?.scrollIntoView({
        block: 'center',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'auto'
          : 'smooth',
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [focusRequest, milestones, ref])
  const previousId = shown[viewingIdx - 1]?.id
  const nextId = shown[viewingIdx + 1]?.id
  // Warm the neighboring badges so stepping through milestones doesn't show
  // an empty circle while the next badge loads.
  useEffect(() => {
    if (!hasBeenVisible) return
    for (const id of [previousId, nextId]) {
      if (id !== undefined)
        new Image().src = getTrophyBadgeImagePath(definition.id, id)
    }
  }, [hasBeenVisible, definition.id, previousId, nextId])

  if (!viewing) return null

  const isReached = isMilestoneReached(viewing, currentValue)
  const isClaimed = claimedIds.has(viewing.id)
  const earned = isEarned(viewing)
  // What a claim would collect: this milestone's prize and those of unpaid
  // lower ones. Collecting on a milestone claimed earlier pays only for
  // claimed ones (claim-trophy doesn't check the stat again then); Net Worth
  // is claimed afresh each time. Only the owner sees prizes.
  const claimPrize = !(isOwnProfile && prizeAccount)
    ? EMPTY_PRIZE_TOTAL
    : isClaimed && !isNetWorth
    ? getTrophyCollectPrize(
        definition,
        viewing,
        claimedIds,
        rewarded,
        prizeAccount
      )
    : getTrophyRowPrize(definition, viewing, rewarded, prizeAccount, isReached)
  const prizePaused =
    isOwnProfile &&
    isTrophyPrizePaused(definition, viewing, rewarded, prizeAccount)
  const unpaidPrize = !isEmptyPrizeTotal(claimPrize)
  const claimDisabled =
    !!claimingId || !!membershipPreviewStatus(claimPrize, prizeAccount)
  // What this milestone paid when it was claimed. Only the owner gets these.
  const paidPrize = (isOwnProfile ? paidPrizes : undefined)?.find(
    (p) => p.trophyId === definition.id && p.milestoneId === viewing.id
  )?.prize
  const showCollect =
    isClaimed &&
    !!isOwnProfile &&
    unpaidPrize &&
    (!isNetWorth || isReached) &&
    !!onClaim
  const display = showCollect ? describePrize(claimPrize, prizeAccount) : null
  const collect = display?.parts.length ? display : null
  const style = TROPHY_TIER_STYLES[viewing.tier]
  const canGoLeft = viewingIdx > 0
  const canGoRight = viewingIdx < shown.length - 1
  // Net Worth can fall below a tier claimed earlier; other stats count a
  // claimed tier as done.
  const done = isReached || (isClaimed && !isNetWorth)
  // Member keeps its lifetime count in the title instead of a capped fraction,
  // once there is at least one paid month. Before that, show the target.
  const months =
    definition.unit === 'months' && currentValue >= 1
      ? formatTrophyValue(definition, currentValue)
      : null

  const badge = (
    <TrophyRankRing tier={heldTier}>
      <span
        className={clsx(
          'flex h-28 w-28 items-center justify-center rounded-full bg-gradient-to-br transition-all',
          style.gradient,
          earned || rankOnly ? style.glow : 'opacity-40 grayscale'
        )}
      >
        <TrophyBadgeImage
          trophyId={definition.id}
          milestone={viewing}
          rankTier={
            rank &&
            viewing.id === getTopMilestone(definition).id &&
            hasRankPinArt(definition, rank.value) &&
            (!isNetWorth || earned)
              ? heldTier
              : null
          }
          className="h-24 w-24"
          emojiClassName="text-5xl"
        />
      </span>
    </TrophyRankRing>
  )
  // Click the badge or the name to see what the trophy is for.
  const openInfo = () => setInfoOpen(true)
  const info = (
    <TrophyInfoModal
      definition={definition}
      milestone={viewing}
      open={infoOpen}
      isOwnProfile={isOwnProfile}
      setOpen={setInfoOpen}
    />
  )
  const badgeButton = (
    <button
      type="button"
      className="rounded-full transition-transform hover:scale-105 motion-reduce:transition-none motion-reduce:hover:scale-100"
      onClick={openInfo}
      aria-label={`About ${definition.label}`}
    >
      {badge}
    </button>
  )
  // A visible cue that the card opens help; the badge and name do the same.
  const helpButton = (
    <button
      type="button"
      className="text-ink-500 hover:text-ink-700 hover:bg-ink-100 absolute right-1.5 top-1.5 z-10 rounded-full p-1 transition-colors"
      onClick={openInfo}
      aria-label={`Help: ${definition.label}`}
    >
      <QuestionMarkCircleIcon className="h-5 w-5" />
    </button>
  )
  const rankLabel =
    heldTier && rank ? (
      <TrophyRankChip
        hideScore
        definition={definition}
        tier={heldTier}
        rank={rank.rank}
        value={rank.value}
      />
    ) : null
  if (rankOnly)
    return (
      <Col className="bg-canvas-0 relative items-center gap-2 rounded-2xl px-3 pb-3 pt-5">
        {info}
        {helpButton}
        {badgeButton}
        {rankLabel}
        <span className="text-ink-700 text-center text-xs leading-snug">
          {definition.description}
        </span>
        {best && (
          <span className="text-ink-500 text-center text-xs">
            Best: {best.name}
          </span>
        )}
      </Col>
    )

  return (
    <Col
      id={trophyCardId(definition.id)}
      ref={ref}
      tabIndex={-1}
      className="bg-canvas-0 focus-within:ring-primary-400 relative scroll-mt-24 overflow-hidden rounded-2xl focus-within:ring-2 focus-within:ring-offset-2"
    >
      {info}
      {helpButton}
      <div className="relative">
        <div className="flex items-center justify-center px-6 pb-2 pt-5">
          {badgeButton}
        </div>

        {shown.length > 1 && (
          <>
            <button
              className={clsx(
                'absolute left-2 top-1/2 -translate-y-1/2 rounded-full p-1 transition-colors',
                canGoLeft
                  ? 'text-ink-500 hover:text-ink-700 hover:bg-ink-100'
                  : 'text-ink-300 cursor-default'
              )}
              onClick={() => canGoLeft && setViewingIdx(viewingIdx - 1)}
              disabled={!canGoLeft}
              aria-label="Previous milestone"
            >
              <ChevronLeftIcon className="h-5 w-5" />
            </button>
            <button
              className={clsx(
                'absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1 transition-colors',
                canGoRight
                  ? 'text-ink-500 hover:text-ink-700 hover:bg-ink-100'
                  : 'text-ink-300 cursor-default'
              )}
              onClick={() => canGoRight && setViewingIdx(viewingIdx + 1)}
              disabled={!canGoRight}
              aria-label="Next milestone"
            >
              <ChevronRightIcon className="h-5 w-5" />
            </button>
          </>
        )}
      </div>

      <Col className="items-center gap-1.5 px-3 pb-3 pt-1">
        {rankLabel}
        <button
          type="button"
          onClick={openInfo}
          className={clsx(
            'text-base font-bold hover:underline',
            earned ? style.textColor : 'text-ink-400'
          )}
        >
          {months ? `${viewing.name} · ${months}` : viewing.name}
        </button>

        <span className="text-ink-700 text-center text-xs leading-snug">
          {definition.description}
        </span>
        {isStarterLesson(definition)
          ? isOwnProfile &&
            !done && (
              <button
                type="button"
                className="text-primary-600 hover:bg-primary-50 min-h-[44px] w-full rounded-lg text-sm font-semibold"
                onClick={openInfo}
              >
                {definition.link?.text}
              </button>
            )
          : !months && (
              <span className="text-ink-500 text-center text-xs">
                {formatProgress(
                  definition,
                  currentValue,
                  viewing,
                  done,
                  accountCreatedTime
                )}
                {best && ` · Best: ${best.name}`}
              </span>
            )}

        {shown.length > 1 && (
          <MilestoneDots
            milestones={shown}
            isEarned={isEarned}
            viewingIndex={viewingIdx}
            onSelect={setViewingIdx}
          />
        )}

        {isClaimed && !showCollect && (
          <ClaimedLine prize={paidPrize} textColor={style.textColor} />
        )}
        {prizePaused && <PausedTrophyPrize />}
        {!isClaimed && unpaidPrize && (
          <TrophyPrizeChip prize={claimPrize} account={prizeAccount} />
        )}

        {!!claimPrize.membership.length && prizeAccount?.grantsError && (
          <RetryMembershipPreview />
        )}
        {isOwnProfile && isReached && !isClaimed && onClaim ? (
          <button
            ref={claimButton}
            type="button"
            className={clsx(
              'mt-1 w-full rounded-lg bg-gradient-to-r py-1.5 text-xs font-semibold transition-all',
              claimDisabled ? 'opacity-60' : 'hover:brightness-110',
              style.gradient,
              style.buttonText
            )}
            onClick={() => onClaim(definition.id, viewing.id)}
            disabled={claimDisabled}
          >
            {claiming ? 'Claiming...' : `Claim ${viewing.name}`}
          </button>
        ) : collect?.needsSubscription ? (
          <TrophyPrizeChip prize={claimPrize} account={prizeAccount} />
        ) : collect && onClaim ? (
          // An unpaid prize comes first, even right after a claim.
          <Tooltip
            text={<PrizeExplanation display={collect} />}
            className="mt-1 block w-full"
            showOnFocus
          >
            <button
              className={clsx(
                'flex w-full flex-wrap justify-center gap-x-1 rounded-lg bg-gradient-to-r px-2 py-1.5 text-xs font-semibold leading-tight transition-all',
                claimDisabled ? 'opacity-60' : 'hover:brightness-110',
                style.gradient,
                style.buttonText
              )}
              onClick={() => onClaim(definition.id, viewing.id)}
              disabled={claimDisabled}
              aria-label={`Collect. ${collect.screenReaderText}`}
            >
              {claiming ? (
                'Collecting...'
              ) : (
                <>
                  <span>Collect</span>
                  <PrizeChipParts parts={collect.parts} />
                </>
              )}
            </button>
          </Tooltip>
        ) : isClaimed && justClaimed && onPinToProfile ? (
          <button
            className={clsx(
              'mt-1 w-full rounded-lg bg-gradient-to-r py-1.5 text-xs font-semibold transition-all hover:brightness-110',
              style.gradient,
              style.buttonText
            )}
            onClick={() => onPinToProfile(definition.id)}
          >
            Pin to profile
          </button>
        ) : (
          !isClaimed &&
          isReached && (
            <span className="text-ink-400 text-[11px]">
              {isOwnProfile ? 'Reached' : 'Not claimed yet'}
            </span>
          )
        )}
      </Col>
    </Col>
  )
}

// Show the committed benefit, including the converted time and destination.
function ClaimedLine(props: {
  prize: TrophyPrizeTotal | undefined
  textColor: string
}) {
  const { prize, textColor } = props
  const parts = prize ? getPrizeChipParts(prize) : []
  return (
    <Row
      className={clsx(
        'items-center justify-center gap-1 text-center text-xs font-semibold',
        parts.length ? 'text-teal-700' : textColor
      )}
    >
      <CheckCircleIcon className="h-3.5 w-3.5 shrink-0" />
      {parts.length ? (
        <span className="flex flex-wrap justify-center gap-x-1">
          <PrizeChipParts parts={parts} />
          <span>claimed</span>
        </span>
      ) : (
        'Claimed'
      )}
    </Row>
  )
}

function MilestoneDots(props: {
  milestones: TrophyMilestone[]
  isEarned: (m: TrophyMilestone) => boolean
  viewingIndex: number
  onSelect: (index: number) => void
}) {
  const { milestones, isEarned, viewingIndex, onSelect } = props

  return (
    <Row className="flex-wrap items-center justify-center gap-1.5">
      {milestones.map((m, i) => {
        const reached = isEarned(m)
        const style = TROPHY_TIER_STYLES[m.tier]
        return (
          <Tooltip key={m.id} text={m.name}>
            <button
              className={clsx(
                'rounded-full transition-all',
                i === viewingIndex ? 'h-3 w-3' : 'h-2 w-2',
                reached ? `bg-gradient-to-br ${style.gradient}` : 'bg-ink-300'
              )}
              onClick={() => onSelect(i)}
              aria-label={m.name}
            />
          </Tooltip>
        )
      })}
    </Row>
  )
}

const DAYS_PER_YEAR = 365
const DAY_MS = 24 * 60 * 60 * 1000

const days = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'day' : 'days'}`

// Account age is shown in days. With the signup time, counted exactly;
// otherwise from the years value, rounded down.
function formatStat(
  def: TrophyDefinition,
  value: number,
  accountCreatedTime?: number
) {
  if (def.unit === 'years') {
    return days(
      accountCreatedTime
        ? Math.floor((Date.now() - accountCreatedTime) / DAY_MS)
        : Math.floor(value * DAYS_PER_YEAR)
    )
  }
  if (def.formatPrefix || def.unit === 'league')
    return formatTrophyValue(def, value)
  return `${formatTrophyValue(def, value)} ${def.unit}`
}

// Progress toward one milestone: "21/25 trades, 4 to go", or the real count
// once done, even past the target: "73/50 trades". A claimed card whose stat
// has since dropped (notifications off, a topic unfollowed) shows the target,
// never "0/1".
function formatProgress(
  def: TrophyDefinition,
  current: number,
  milestone: TrophyMilestone,
  done: boolean,
  accountCreatedTime?: number
) {
  const target = milestone.threshold
  if (def.unit === 'months') return `0/${formatTrophyValue(def, target)}`
  if (def.unit === 'league' || def.unit === 'years') {
    const now = formatStat(def, current, accountCreatedTime)
    if (done) return now
    const remaining = formatRemaining(
      def,
      current,
      target,
      def.unit === 'years' && accountCreatedTime
        ? getAccountAnniversaryTime(accountCreatedTime, target)
        : undefined
    )
    if (def.unit === 'years') return `${now}, ${remaining} to go`
    // The league stat is the best division reached, not the current one.
    return current >= 1
      ? `Best: ${now} · needs ${remaining}`
      : `Needs ${remaining}`
  }
  const unit = def.formatPrefix ? '' : ` ${def.unit}`
  const shown = Number.isFinite(current)
    ? done
      ? Math.max(current, target)
      : Math.min(current, target)
    : done
    ? target
    : 0
  const fraction = `${formatTrophyValue(def, shown)}/${formatTrophyValue(
    def,
    target,
    'up'
  )}${unit}`
  if (done) return fraction
  return `${fraction}, ${formatRemaining(def, current, target)} to go`
}

// Days left until the anniversary when given, so the countdown is exact.
function formatRemaining(
  def: TrophyDefinition,
  current: number,
  target: number,
  anniversaryTime?: number
) {
  if (def.unit === 'league') return formatLeagueRemaining(current, target)
  const value = Math.max(target - current, 0)
  if (def.unit === 'years') {
    return days(
      anniversaryTime
        ? Math.max(1, Math.ceil((anniversaryTime - Date.now()) / DAY_MS))
        : Math.ceil(value * DAYS_PER_YEAR)
    )
  }
  return formatTrophyValue(def, value, 'up')
}
