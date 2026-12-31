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
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { Button, buttonClass } from 'web/components/buttons/button'
import { track } from 'web/lib/service/analytics'
import { FollowTopicsModal } from './follow-topics-modal'
import { TrophyBadgeImage } from './trophy-badge-image'
import { TrophyCtaButton } from './trophy-cta-button'
import { getTrophyHowTo } from './trophy-how-tos'
import { TrophyInfoModal } from './trophy-info-modal'
import {
  getTrophyRowPrize,
  PausedTrophyPrize,
  RetryMembershipPreview,
  TrophyPrizeChip,
} from './trophy-prize-chip'

export function TrophyOnboardingSection(props: {
  userId: string
  starter: StarterStats
  hasReady?: boolean
  claims: TrophyClaim[]
  rewarded: TrophyMilestoneRef[]
  // The account's standing, to show what each milestone pays it.
  prizeAccount: TrophyPrizeAccount | undefined
  className?: string
}) {
  const { userId, starter, claims, rewarded, prizeAccount, className } = props
  // The trophy picked with the arrows. It stays picked as its milestones are
  // claimed; once it's done, Next trophy goes back to the first one left.
  const [pickedId, setPickedId] = usePersistentInMemoryState<string | null>(
    null,
    `trophies-next-trophy-${userId}`
  )
  // Keep open lessons and topic selection mounted when a trophy becomes ready.
  const [info, setInfo] = useState<OnboardingMilestone>()
  const [topicsOpen, setTopicsOpen] = useState(false)
  const hasReady =
    props.hasReady ??
    getClaimableOnboardingMilestones(starter, claims).length > 0
  const remaining = hasReady
    ? []
    : getRemainingOnboardingMilestones(starter, claims)
  const index = Math.max(
    0,
    remaining.findIndex((r) => r.definition.id === pickedId)
  )
  const next = remaining[index] ?? null
  const overlays = (
    <>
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
  if (!next) return overlays

  const { definition, milestone } = next
  const hint = getStarterMilestoneHint(next)
  const prize =
    prizeAccount &&
    getTrophyRowPrize(definition, milestone, rewarded, prizeAccount, false)
  const prizePaused = isTrophyPrizePaused(
    definition,
    milestone,
    rewarded,
    prizeAccount
  )

  const step = (by: 1 | -1) => {
    const to = remaining[index + by]
    if (!to) return
    setPickedId(to.definition.id)
    track('trophies next trophy skipped', {
      from: next.definition.id,
      to: to.definition.id,
      direction: by === 1 ? 'forward' : 'back',
    })
  }

  return (
    <>
      {overlays}
      <section
        className={clsx(
          'border-ink-200 bg-canvas-0 rounded-xl border px-3 py-3 sm:px-4',
          className
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-ink-900 text-base font-bold">Next trophy</h2>
          {remaining.length > 1 && (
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
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2"
          aria-live="polite"
        >
          <span className="opacity-50 grayscale">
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
          {hint && (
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
        </div>
      </section>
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
