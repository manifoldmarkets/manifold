import clsx from 'clsx'
import { useContext } from 'react'

import {
  MembershipPrizeAccount,
  membershipPrizeText,
  previewMembershipPrize,
  summarizeMembershipPreviews,
} from 'common/membership-prize'
import {
  getOwnMilestonePrize,
  getTrophyClaimPrize,
  TrophyDefinition,
  TrophyMilestone,
  TrophyMilestoneRef,
  TrophyPrizeAccount,
} from 'common/trophies'
import { formatMembershipDays } from 'common/membership-grants'
import { DAY_MS } from 'common/util/time'
import { SUPPORTER_TIERS, TIER_BENEFITS } from 'common/supporter-config'
import {
  TrophyMembershipPrize,
  TrophyPrizeTotal,
  formatPrizeParts,
} from 'common/trophy-prizes'
import { formatMoney, formatMoneyPrecise } from 'common/util/format'
import { Tooltip } from 'web/components/widgets/tooltip'
import { TrophyPrizeContext } from 'web/hooks/use-trophy-prize-account'

// Actionable rows include every unpaid lower milestone. Future rows show
// just their own reward.
export function getTrophyRowPrize(
  definition: TrophyDefinition,
  milestone: TrophyMilestone,
  rewarded: TrophyMilestoneRef[],
  account: TrophyPrizeAccount,
  actionable: boolean
) {
  const prize = actionable ? getTrophyClaimPrize : getOwnMilestonePrize
  return prize(definition, milestone, rewarded, account)
}

export const TROPHY_REWARDS_PAUSED =
  'Trophy rewards are paused on your account.'

export function PausedTrophyPrize(props: { className?: string }) {
  return (
    <Tooltip
      text={TROPHY_REWARDS_PAUSED}
      className={clsx('inline-flex max-w-full', props.className)}
      showOnFocus
    >
      <button
        type="button"
        className="text-ink-500 cursor-help text-center text-xs font-semibold"
      >
        No reward on this account
        <span className="sr-only"> {TROPHY_REWARDS_PAUSED}</span>
      </button>
    </Tooltip>
  )
}

// What a milestone pays, as green text: "Reward: Ṁ50 · 1 🧊 · 3d Plus". Hover
// or tap it for the prize in words. Renders nothing for an empty prize.
export function TrophyPrizeChip(props: {
  prize: TrophyPrizeTotal
  account?: MembershipPrizeAccount
  alternative?: string
  className?: string
}) {
  const { prize, account, className, alternative } = props
  const display = describePrize(prize, account)
  const { parts } = display
  if (!parts.length) return null
  return (
    <Tooltip
      text={<PrizeExplanation display={display} />}
      className={clsx('inline-flex max-w-full', className)}
      showOnFocus
    >
      {/* A button, so the explanation opens from the keyboard too. */}
      <button
        type="button"
        className="inline-flex w-fit max-w-full cursor-help flex-wrap justify-center gap-x-1 text-center text-xs font-semibold text-teal-700"
      >
        <span className="sr-only">{display.screenReaderText}</span>
        <span aria-hidden className="contents">
          <span>Reward:</span>
          <PrizeChipParts parts={parts} />
        </span>
        {alternative && (
          <span className="text-ink-500 w-full text-xs font-normal">
            {alternative}
          </span>
        )}
      </button>
    </Tooltip>
  )
}

// Check the full claim, including any unpaid lower milestones.
export function membershipPreviewStatus(
  prize: TrophyPrizeTotal,
  account?: MembershipPrizeAccount
) {
  if (!prize.membership.length) return null
  if (account?.grantsError) return 'Membership reward unavailable.'
  if (!account?.grants || account.grantsLoading)
    return 'Loading membership reward…'
  return null
}

export function RetryMembershipPreview() {
  const snapshot = useContext(TrophyPrizeContext)
  return (
    <button
      type="button"
      className="text-primary-600 text-xs font-semibold underline"
      onClick={snapshot?.refresh}
    >
      Try again
    </button>
  )
}

/** Use the same preview for the chip, the Collect button and accessible copy. */
export function describePrize(
  prize: TrophyPrizeTotal,
  account?: MembershipPrizeAccount
) {
  const base = { ...prize, membership: [] }
  const status = membershipPreviewStatus(prize, account)
  const benefits =
    account?.grants && !status
      ? summarizeMembershipPreviews(
          previewMembershipPrize(prize.membership, account, Date.now())
        )
      : []
  const membership = benefits.map(membershipPrizeText)
  const parts = [...getPrizeChipParts(base), ...membership.map((m) => m.line)]
  if (status) parts.push(status)
  const words = formatPrizeText(base)
  const description = [
    ...(words.length ? [`You get ${joinWithAnd(words)}.`] : []),
    ...membership.map((m) => m.hover),
    ...(status ? [status] : []),
  ].join(' ')
  const notes = getPrizeNotes(
    prize.freezes,
    benefits.flatMap((b) => (b.kind === 'free' ? [b.tier] : []))
  )
  return {
    parts,
    description,
    notes,
    screenReaderText: [description, ...notes].join(' '),
    needsSubscription:
      !words.length && benefits.some((b) => b.kind === 'subscribe'),
  }
}

export function PrizeExplanation(props: {
  display: ReturnType<typeof describePrize>
}) {
  const { description, notes } = props.display
  if (!description) return null
  return (
    <div className="flex flex-col gap-1">
      <p>{description}</p>
      {notes.map((note) => (
        <p key={note} className="font-normal">
          {note}
        </p>
      ))}
    </div>
  )
}

/** What a streak freeze and each membership in a prize is, one line each. */
export function getPrizeNotes(
  freezes: number,
  tiers: TrophyMembershipPrize['tier'][]
): string[] {
  const notes: string[] = []
  if (freezes > 1)
    notes.push('Streak freezes keep your streak going if you miss a day.')
  else if (freezes === 1)
    notes.push('A streak freeze keeps your streak going if you miss a day.')
  for (const tier of TIER_SHORT_ORDER) {
    if (!tiers.includes(tier)) continue
    if (tier === 'paid-tier') {
      notes.push('Extra days of the membership you pay for.')
    } else {
      const { streakMultiplier } = TIER_BENEFITS[tier]
      notes.push(
        `${SUPPORTER_TIERS[tier].name} is a membership with ${streakMultiplier}x streak and quest bonuses.`
      )
    }
  }
  return notes
}

const joinWithAnd = (words: string[]) =>
  words.length < 2
    ? words.join('')
    : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`

/** The parts with dots between them, each kept on one line. */
export function PrizeChipParts(props: { parts: string[] }) {
  return (
    <>
      {props.parts.map((part, i) => (
        <span key={i} className="max-w-full">
          {i > 0 && '· '}
          {part}
        </span>
      ))}
    </>
  )
}

const TIER_SHORT_ORDER: TrophyMembershipPrize['tier'][] = [
  'premium',
  'plus',
  'basic',
  'paid-tier',
]

/** Compact parts for chips and buttons: ['Ṁ50', '1 🧊', '3d Plus']. */
export function getPrizeChipParts(prize: TrophyPrizeTotal): string[] {
  const parts: string[] = []
  if (prize.mana > 0) parts.push(formatTrophyMana(prize.mana))
  if (prize.freezes > 0) parts.push(`${prize.freezes} \u{1F9CA}`)
  const committed = prize.membership.flatMap((m) => m.benefit ?? [])
  parts.push(
    ...summarizeMembershipPreviews(committed).map(
      (benefit) => membershipPrizeText(benefit).line
    )
  )
  // Older receipts have no ledger projection.
  for (const tier of TIER_SHORT_ORDER) {
    const days = prize.membership
      .filter((m) => !m.benefit && m.tier === tier)
      .reduce((sum, m) => sum + (Number.isFinite(m.days) ? m.days : 0), 0)
    if (days > 0) {
      const name =
        tier === 'paid-tier' ? 'membership' : SUPPORTER_TIERS[tier].name
      parts.push(
        `${formatMembershipDays(Math.round(days * DAY_MS), '', true)} ${name}`
      )
    }
  }
  return parts
}

/** The prize in words: ['Ṁ50', '1 streak freeze', '3 days of Plus']. */
export function formatPrizeText(prize: TrophyPrizeTotal): string[] {
  return [
    ...(prize.mana > 0 ? [formatTrophyMana(prize.mana)] : []),
    ...(prize.freezes > 0
      ? [
          `${prize.freezes} streak ${
            prize.freezes === 1 ? 'freeze' : 'freezes'
          }`,
        ]
      : []),
    ...formatPrizeParts({ ...prize, mana: 0, freezes: 0 }),
  ]
}

export const formatTrophyMana = (amount: number) =>
  Number.isInteger(amount) ? formatMoney(amount) : formatMoneyPrecise(amount)
