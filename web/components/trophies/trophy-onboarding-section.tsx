import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { useState } from 'react'

import {
  OnboardingMilestone,
  isStarterLesson,
  StarterStats,
  TrophyClaim,
  TrophyMilestonePair,
  TrophyMilestoneRef,
  TrophyPrizeAccount,
  getClaimableOnboardingMilestones,
  getRemainingOnboardingMilestones,
  getStarterMilestoneHint,
  isTrophyPrizePaused,
} from 'common/trophies'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { Button, buttonClass } from 'web/components/buttons/button'
import { track } from 'web/lib/service/analytics'
import { getTrophyClaimTargets } from './claim-trophies'
import { FollowTopicsModal } from './follow-topics-modal'
import { TrophyBadgeImage } from './trophy-badge-image'
import { TrophyCtaButton } from './trophy-cta-button'
import { getTrophyHowTo } from './trophy-how-tos'
import { TrophyInfoModal } from './trophy-info-modal'
import {
  getTrophyRowPrize,
  membershipPreviewStatus,
  PausedTrophyPrize,
  RetryMembershipPreview,
  TrophyPrizeChip,
} from './trophy-prize-chip'

export const NEXT_CLAIM_ID = 'next-trophy-claim'

export function TrophyOnboardingSection(props: {
  userId: string
  starter: StarterStats | null
  claimable?: TrophyMilestonePair[]
  claims: TrophyClaim[]
  rewarded: TrophyMilestoneRef[]
  // The account's standing, to show what each milestone pays it.
  prizeAccount: TrophyPrizeAccount | undefined
  claimingId: string | null
  onClaim: (trophyId: string, milestoneId: string) => void
  onClaimAll?: (targets: TrophyMilestoneRef[]) => void
  className?: string
}) {
  const {
    userId,
    starter,
    claimable,
    claims,
    rewarded,
    prizeAccount,
    claimingId,
    onClaim,
    onClaimAll,
    className,
  } = props
  // The trophy picked with the arrows. It stays picked as its milestones are
  // claimed; once it's done, Next trophy goes back to the first one left.
  const [pickedId, setPickedId] = usePersistentInMemoryState<string | null>(
    null,
    `trophies-next-trophy-${userId}`
  )
  // A loaded quest list unlocks Claim. Keep the original lesson open
  // while the row underneath changes.
  const [info, setInfo] = useState<OnboardingMilestone>()
  // Kept here, not in the button: the row becomes Claim on the last follow.
  const [topicsOpen, setTopicsOpen] = useState(false)
  // Keep the individual starter steps in onboarding order. One row per
  // other trophy covers all its ready tiers.
  const starterReady = getClaimableOnboardingMilestones(starter, claims)
  const allReady = claimable ?? starterReady
  const targets = getTrophyClaimTargets(allReady)
  const ready = [
    ...starterReady,
    ...targets.filter(
      (t) => !starterReady.some((s) => s.milestone === t.milestone)
    ),
  ]
  const remaining = ready.length
    ? []
    : getRemainingOnboardingMilestones(starter, claims)
  const index = Math.max(
    0,
    remaining.findIndex((r) => r.definition.id === pickedId)
  )
  const next = remaining[index] ?? null
  if (!ready.length && !next) return null
  const hint = next && getStarterMilestoneHint(next)
  const rows = (next ? [next] : ready).map(({ definition, milestone }) => {
    const prize =
      prizeAccount &&
      getTrophyRowPrize(definition, milestone, rewarded, prizeAccount, !next)
    const disabled =
      !!claimingId || !!(prize && membershipPreviewStatus(prize, prizeAccount))
    const tiers = allReady.filter(
      (t) =>
        t.definition.id === definition.id &&
        t.milestone.threshold <= milestone.threshold
    ).length
    return { definition, milestone, prize, disabled, tiers }
  })
  const showClaimAll = ready.length > 1 && onClaimAll

  const step = (by: 1 | -1) => {
    const to = remaining[index + by]
    if (!to || !next) return
    setPickedId(to.definition.id)
    track('trophies next trophy skipped', {
      from: next.definition.id,
      to: to.definition.id,
      direction: by === 1 ? 'forward' : 'back',
    })
  }

  return (
    <section
      className={clsx(
        'border-ink-200 bg-canvas-0 rounded-xl border px-3 py-3 sm:px-4',
        className
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-ink-900 text-base font-bold">
          {next ? 'Next trophy' : 'Ready to claim'}
        </h2>
        {showClaimAll && (
          <Button
            size="xs"
            disabled={rows.some((row) => row.disabled)}
            onClick={() =>
              onClaimAll(
                targets.map(({ definition, milestone }) => ({
                  trophyId: definition.id,
                  milestoneId: milestone.id,
                }))
              )
            }
          >
            {claimingId === 'all'
              ? 'Claiming…'
              : `Claim all (${allReady.length})`}
          </Button>
        )}
        {next && remaining.length > 1 && (
          <div className="-mr-1 flex items-center">
            <SkipButton
              label="Previous trophy"
              disabled={index === 0}
              onClick={() => step(-1)}
            >
              <ChevronLeftIcon className="h-4 w-4" />
            </SkipButton>
            <SkipButton
              label="Skip to the next trophy"
              disabled={index === remaining.length - 1}
              onClick={() => step(1)}
            >
              <ChevronRightIcon className="h-4 w-4" />
            </SkipButton>
          </div>
        )}
      </div>
      <ul
        className="divide-ink-100 -mx-1 max-h-80 divide-y overflow-y-auto px-1"
        aria-live="polite"
      >
        {rows.map(({ definition, milestone, prize, disabled, tiers }, i) => {
          const prizePaused = isTrophyPrizePaused(
            definition,
            milestone,
            rewarded,
            prizeAccount
          )
          return (
            <li
              key={`${definition.id}/${milestone.id}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2"
            >
              <span className={next ? 'opacity-50 grayscale' : undefined}>
                <TrophyBadgeImage
                  trophyId={definition.id}
                  milestone={milestone}
                  className="h-12 w-12"
                  emojiClassName="text-3xl"
                />
              </span>
              <div className="min-w-28 flex-1">
                <div className="text-ink-900 text-sm font-semibold">
                  {milestone.name}
                </div>
                {tiers > 1 && (
                  <div className="text-ink-600 text-xs">
                    Claims {tiers} tiers
                  </div>
                )}
                {prizePaused && <PausedTrophyPrize className="mt-0.5" />}
                {prize && !prizePaused && (
                  <TrophyPrizeChip
                    account={prizeAccount}
                    className="mt-0.5"
                    prize={prize}
                  />
                )}
                {!!prize?.membership.length && prizeAccount?.grantsError && (
                  <RetryMembershipPreview />
                )}
              </div>
              {next ? (
                <div className="flex flex-col items-stretch gap-0.5">
                  {isStarterLesson(definition) ? (
                    <Button size="sm" onClick={() => setInfo(next)}>
                      {definition.link?.text}
                    </Button>
                  ) : (
                    <TrophyCtaButton
                      definition={definition}
                      source="next trophy"
                      onFollowTopics={() => setTopicsOpen(true)}
                    />
                  )}
                  {getTrophyHowTo(definition.id) && (
                    <button
                      type="button"
                      className={buttonClass('2xs', 'gray-white')}
                      onClick={() => setInfo(next)}
                    >
                      How?
                    </button>
                  )}
                </div>
              ) : (
                <Button
                  id={i === 0 ? NEXT_CLAIM_ID : undefined}
                  className="focus:ring-primary-500 scroll-mt-32 focus:ring-2 focus:ring-offset-2"
                  size="sm"
                  color={showClaimAll ? 'indigo-outline' : 'indigo'}
                  disabled={disabled}
                  onClick={() => onClaim(definition.id, milestone.id)}
                  aria-label={
                    ready.length === 1 && tiers > 1
                      ? `Claim all ${tiers} tiers of ${definition.label}`
                      : `Claim ${milestone.name}`
                  }
                >
                  {ready.length === 1 && tiers > 1 ? 'Claim all' : 'Claim'}
                </Button>
              )}
              {next && hint && (
                <div className="w-full">
                  <p className="text-ink-600 text-sm">{hint.text}</p>
                  {!isStarterLesson(definition) && (
                    <progress
                      aria-label={`${milestone.name} progress`}
                      value={next.value}
                      max={milestone.threshold}
                      className="accent-primary-500 h-1.5 w-full"
                    />
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {info && (
        <TrophyInfoModal
          definition={info.definition}
          milestone={info.milestone}
          open
          setOpen={(open) => {
            if (!open) setInfo(undefined)
          }}
          focusHowTo
        />
      )}
      {topicsOpen && (
        <FollowTopicsModal
          userId={userId}
          open={topicsOpen}
          setOpen={setTopicsOpen}
        />
      )}
    </section>
  )
}

// Small on purpose: for skipping one you can't or won't do, not for browsing.
function SkipButton(props: {
  label: string
  disabled: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  const { label, disabled, onClick, children } = props
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="text-ink-400 hover:text-ink-700 rounded p-1 transition-colors disabled:pointer-events-none disabled:opacity-30"
    >
      {children}
    </button>
  )
}
