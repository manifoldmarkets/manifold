import clsx from 'clsx'
import type { ComponentProps } from 'react'
import {
  getTrophyClaimPrize,
  isStarterTrophy,
  isTrophyPrizePaused,
} from 'common/trophies'
import { Button } from 'web/components/buttons/button'
import { getTrophyClaimTargets } from './claim-trophies'
import { TrophyBadgeImage } from './trophy-badge-image'
import { TrophyClaimAllButton } from './trophy-claim-all-modal'
import {
  PausedTrophyPrize,
  RetryMembershipPreview,
  TrophyPrizeChip,
  membershipPreviewStatus,
} from './trophy-prize-chip'

export function TrophyReadySection(
  props: ComponentProps<typeof TrophyClaimAllButton> & {
    onClaim: (trophyId: string, milestoneId: string) => void
    className?: string
  }
) {
  const { onClaim, className, ...review } = props
  const { ready, rewarded, prizeAccount, claimingId, onExplore } = review
  // Keep each starter step actionable. For longer ladders one claim covers
  // all ready tiers, and the review still lists every milestone.
  const rows = [
    ...ready.filter(({ definition }) => isStarterTrophy(definition)),
    ...getTrophyClaimTargets(
      ready.filter(({ definition }) => !isStarterTrophy(definition))
    ),
  ]
  const multiple = ready.length > 1

  return (
    <section
      aria-label="Ready to claim"
      className={clsx(
        'border-ink-200 bg-canvas-0 rounded-xl border px-3 py-3 sm:px-4',
        className
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-ink-900 text-base font-bold">Ready to claim</h2>
        {multiple && <TrophyClaimAllButton {...review} />}
      </div>
      <ul
        className="sidebar-scroll divide-ink-100 -ml-1 -mr-2 mt-1 max-h-80 divide-y overflow-y-auto px-1 sm:-mr-3 sm:pr-1.5"
        aria-live="polite"
      >
        {rows.map((pair) => {
          const { definition, milestone } = pair
          const tiers = ready.filter(
            (other) =>
              other.definition.id === definition.id &&
              other.milestone.threshold <= milestone.threshold
          ).length
          const prize =
            prizeAccount &&
            getTrophyClaimPrize(definition, milestone, rewarded, prizeAccount)
          const paused = isTrophyPrizePaused(
            definition,
            milestone,
            rewarded,
            prizeAccount
          )
          const waiting = prize && membershipPreviewStatus(prize, prizeAccount)
          return (
            <li
              key={`${definition.id}/${milestone.id}`}
              className="flex items-center gap-3 py-2"
            >
              <TrophyBadgeImage
                trophyId={definition.id}
                milestone={milestone}
                className="h-12 w-12 shrink-0"
                emojiClassName="text-3xl"
              />
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  className="text-ink-900 block text-left text-sm font-semibold hover:underline"
                  aria-label={`Show ${milestone.name} in the trophy grid`}
                  onClick={() => onExplore(pair)}
                >
                  {milestone.name}
                </button>
                {tiers > 1 && (
                  <div className="text-ink-600 text-xs">
                    Claims {tiers} tiers
                  </div>
                )}
                {paused && <PausedTrophyPrize className="mt-0.5" />}
                {prize && !paused && (
                  <TrophyPrizeChip
                    account={prizeAccount}
                    className="mt-0.5"
                    prize={prize}
                  />
                )}
                {waiting && prizeAccount?.grantsError && (
                  <RetryMembershipPreview />
                )}
              </div>
              <Button
                size="sm"
                color={multiple ? 'indigo-outline' : 'indigo'}
                aria-label={`Claim ${milestone.name}`}
                disabled={!!claimingId || !!waiting}
                onClick={() => onClaim(definition.id, milestone.id)}
              >
                Claim
              </Button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
