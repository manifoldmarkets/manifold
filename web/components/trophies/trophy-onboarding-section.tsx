import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { useState } from 'react'

import {
  OnboardingMilestone,
  isStarterLesson,
  StarterStats,
  TrophyClaim,
  TrophyMilestoneRef,
  TrophyPrizeAccount,
  getClaimableOnboardingMilestones,
  getRemainingOnboardingMilestones,
  getStarterMilestoneHint,
  isTrophyPrizePaused,
} from 'common/trophies'
import { createValueStore, useValueStore } from 'web/hooks/use-value-store'
import { Button, buttonClass } from 'web/components/buttons/button'
import { track } from 'web/lib/service/analytics'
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

// Summary and Trophies stay mounted together. Keep their arrows in sync
// and remember the owner's pick when they return from a market.
const pickedTrophy = createValueStore<{
  userId: string
  trophyId: string
} | null>(null)

type OnboardingActions =
  | { recommendationsOnly: true }
  | {
      recommendationsOnly?: false
      claimingId: string | null
      onClaim: (trophyId: string, milestoneId: string) => void
    }

export function TrophyOnboardingSection(
  props: OnboardingActions & {
    userId: string
    starter: StarterStats
    claims: TrophyClaim[]
    rewarded: TrophyMilestoneRef[]
    // The account's standing, to show what each milestone pays it.
    prizeAccount: TrophyPrizeAccount | undefined
    className?: string
  }
) {
  const { userId, starter, claims, rewarded, prizeAccount, className } = props
  const claim = props.recommendationsOnly ? null : props
  const picked = useValueStore(pickedTrophy)
  const pickedId = picked?.userId === userId ? picked.trophyId : null
  // A loaded quest list unlocks Claim. Keep the original lesson open
  // while the row underneath changes.
  const [info, setInfo] = useState<OnboardingMilestone>()
  // Kept here, not in the button: the row becomes Claim on the last follow.
  const [topicsOpen, setTopicsOpen] = useState(false)
  const ready = getClaimableOnboardingMilestones(starter, claims)
  const remaining = ready.length
    ? []
    : getRemainingOnboardingMilestones(starter, claims)
  const index = Math.max(
    0,
    remaining.findIndex((r) => r.definition.id === pickedId)
  )
  const next = remaining[index] ?? null
  const hint = next && getStarterMilestoneHint(next)

  const step = (by: 1 | -1) => {
    const to = remaining[index + by]
    if (!to || !next) return
    pickedTrophy.set({ userId, trophyId: to.definition.id })
    track('trophies next trophy skipped', {
      from: next.definition.id,
      to: to.definition.id,
      direction: by === 1 ? 'forward' : 'back',
    })
  }

  // Keep open lessons and the topic picker mounted even when completing
  // the step hides the recommendation on Summary.
  const card = (next || (claim && ready.length > 0)) && (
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
      <ul className="divide-ink-100 divide-y" aria-live="polite">
        {(next ? [next] : ready).map(({ definition, milestone }) => {
          const prize =
            prizeAccount &&
            getTrophyRowPrize(
              definition,
              milestone,
              rewarded,
              prizeAccount,
              !next
            )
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
                claim && (
                  <Button
                    size="sm"
                    disabled={
                      !!claim.claimingId ||
                      !!(prize && membershipPreviewStatus(prize, prizeAccount))
                    }
                    onClick={() => claim.onClaim(definition.id, milestone.id)}
                    aria-label={`Claim ${milestone.name}`}
                  >
                    Claim
                  </Button>
                )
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
    </section>
  )
  return (
    <>
      {card}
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
    </>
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
