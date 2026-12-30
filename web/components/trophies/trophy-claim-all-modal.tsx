import { ChevronRightIcon, SparklesIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { useState } from 'react'
import {
  TrophyMilestonePair,
  TrophyMilestoneRef,
  TrophyPrizeAccount,
  collectsTrophyPrizes,
  formatTrophyValue,
} from 'common/trophies'
import { Button } from 'web/components/buttons/button'
import { Modal } from 'web/components/layout/modal'
import { getTrophyClaimTargets, previewTrophyClaims } from './claim-trophies'
import { TrophyBadgeImage } from './trophy-badge-image'
import {
  PrizeChipParts,
  RetryMembershipPreview,
  TROPHY_REWARDS_PAUSED,
  describePrize,
  formatPrizeText,
  membershipPreviewStatus,
} from './trophy-prize-chip'
import { TROPHY_TIER_STYLES } from './trophy-styles'

type ReviewProps = {
  ready: TrophyMilestonePair[]
  rewarded: TrophyMilestoneRef[]
  prizeAccount?: TrophyPrizeAccount
  onExplore: (pair: TrophyMilestonePair) => void
  onConfirm: (targets: TrophyMilestoneRef[]) => void
}

export function TrophyClaimAllButton(
  props: ReviewProps & { claimingId: string | null }
) {
  const [open, setOpen] = useState(false)
  const { claimingId, onExplore, onConfirm, ...review } = props
  return (
    <>
      <Button
        size="xs"
        color="indigo-outline"
        aria-haspopup="dialog"
        disabled={!!claimingId}
        onClick={() => setOpen(true)}
      >
        {claimingId === 'all' ? 'Claiming…' : 'Claim all'}
      </Button>
      {open && (
        <TrophyClaimAllModal
          {...review}
          onClose={() => setOpen(false)}
          onExplore={(pair) => {
            setOpen(false)
            onExplore(pair)
          }}
          onConfirm={(targets) => {
            setOpen(false)
            onConfirm(targets)
          }}
        />
      )}
    </>
  )
}

function milestoneTarget({ definition, milestone }: TrophyMilestonePair) {
  const { threshold } = milestone
  if (definition.milestones.length === 1 || !threshold) return
  const value = formatTrophyValue(definition, threshold)
  if (
    definition.formatPrefix ||
    definition.unit === 'years' ||
    definition.unit === 'league'
  )
    return value
  const unit =
    threshold === 1 ? definition.unit.replace(/s$/, '') : definition.unit
  return `${value} ${unit}`
}

export function TrophyClaimAllModal(
  props: ReviewProps & { onClose: () => void }
) {
  const { ready, rewarded, prizeAccount, onClose, onExplore, onConfirm } = props
  const targets = getTrophyClaimTargets(ready)
  const prize = previewTrophyClaims(targets, rewarded, prizeAccount)
  const status = membershipPreviewStatus(prize, prizeAccount)
  const rewards = [
    ...formatPrizeText({ ...prize, membership: [] }),
    ...describePrize({ ...prize, mana: 0, freezes: 0 }, prizeAccount).parts,
  ]
  const title = `Claim ${ready.length} trophies?`

  return (
    <Modal
      open
      size="md"
      setOpen={onClose}
      ariaLabel={title}
      closeButtonPosition="inside"
      className="bg-canvas-0 text-ink-900 flex max-h-[calc(100dvh-5rem)] flex-col overflow-y-auto rounded-t-2xl sm:max-h-[85dvh] sm:rounded-2xl"
    >
      <div className="px-5 pb-3 pt-5">
        <h2 className="pr-6 text-xl font-bold">{title}</h2>
        <p className="text-ink-600 mt-1 text-sm">
          Pick a trophy to see how you earned it and claim it on its card.
        </p>
      </div>
      <ul className="min-h-24 flex flex-col gap-2 overflow-y-auto px-5 py-1">
        {ready.map((pair) => {
          const { definition, milestone } = pair
          const style = TROPHY_TIER_STYLES[milestone.tier]
          const target = milestoneTarget(pair)
          return (
            <li key={`${definition.id}/${milestone.id}`}>
              <button
                type="button"
                className="border-ink-200 hover:border-primary-400 hover:bg-canvas-50 flex w-full items-center gap-3 rounded-xl border p-2.5 text-left"
                onClick={() => onExplore(pair)}
              >
                <span
                  className={clsx(
                    'shrink-0 rounded-full bg-gradient-to-br',
                    style.gradient,
                    style.ringWidth
                  )}
                >
                  <span className="bg-canvas-50 flex h-12 w-12 items-center justify-center rounded-full">
                    <TrophyBadgeImage
                      trophyId={definition.id}
                      milestone={milestone}
                      className="h-11 w-11"
                      emojiClassName="text-2xl"
                    />
                  </span>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-semibold">{milestone.name}</span>
                  {target && (
                    <span className="text-ink-500 text-sm"> · {target}</span>
                  )}
                  <span className="text-ink-600 block text-sm leading-snug">
                    {definition.description}
                  </span>
                </span>
                <ChevronRightIcon className="text-ink-400 h-5 w-5 shrink-0" />
              </button>
            </li>
          )
        })}
      </ul>
      <div className="flex flex-col gap-4 px-5 pb-5 pt-3">
        <div
          className="bg-canvas-50 rounded-xl px-4 py-3 text-sm"
          aria-live="polite"
        >
          <div className="text-ink-600 font-medium">Total rewards</div>
          {rewards.length ? (
            <div className="mt-1 flex flex-wrap gap-x-1 font-semibold text-teal-700 dark:text-teal-400">
              <PrizeChipParts parts={rewards} />
            </div>
          ) : (
            <p>
              {prizeAccount && !collectsTrophyPrizes(prizeAccount)
                ? TROPHY_REWARDS_PAUSED
                : 'These trophies have no additional rewards.'}
            </p>
          )}
          {status && prizeAccount?.grantsError && <RetryMembershipPreview />}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            className="gap-1.5 font-semibold sm:flex-1"
            onClick={() => onExplore(ready[0])}
          >
            <SparklesIcon className="h-4 w-4" />
            Claim individually
          </Button>
          <Button
            color="indigo-outline"
            className="sm:flex-1"
            disabled={!!status}
            onClick={() =>
              onConfirm(
                targets.map(({ definition, milestone }) => ({
                  trophyId: definition.id,
                  milestoneId: milestone.id,
                }))
              )
            }
          >
            Confirm claim all
          </Button>
        </div>
      </div>
    </Modal>
  )
}
