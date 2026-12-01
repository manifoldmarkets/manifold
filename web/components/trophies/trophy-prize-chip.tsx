import clsx from 'clsx'

import { SUPPORTER_TIERS, TIER_BENEFITS } from 'common/supporter-config'
import {
  TrophyMembershipPrize,
  TrophyPrizeTotal,
  formatPrizeParts,
} from 'common/trophy-prizes'
import { formatMoney, formatMoneyPrecise } from 'common/util/format'
import { Tooltip } from 'web/components/widgets/tooltip'

// What a milestone pays: mana, streak freezes and free membership days, e.g.
// "Ṁ50 · 1 🧊 · 3d Plus". Hover or tap it for the prize in words. Renders
// nothing for an empty prize.
export function TrophyPrizeChip(props: {
  prize: TrophyPrizeTotal
  className?: string
}) {
  const { prize, className } = props
  const parts = getPrizeChipParts(prize)
  if (!parts.length) return null
  return (
    <Tooltip
      text={<PrizeExplanation prize={prize} />}
      className={clsx('inline-flex max-w-full', className)}
      showOnFocus
    >
      {/* A button, so the explanation opens from the keyboard too. */}
      <button
        type="button"
        className="inline-flex w-fit max-w-full cursor-help flex-wrap justify-center gap-x-1 rounded-xl bg-teal-100 px-2 py-0.5 text-center text-[11px] font-semibold text-teal-700"
      >
        <span className="sr-only">{getPrizeScreenReaderText(prize)}</span>
        <span aria-hidden className="contents">
          <PrizeChipParts parts={parts} />
        </span>
      </button>
    </Tooltip>
  )
}

/** The prize in words, then what a streak freeze or a membership is. */
export function PrizeExplanation(props: { prize: TrophyPrizeTotal }) {
  const { prize } = props
  const words = formatPrizeText(prize)
  if (!words.length) return null
  const notes = getPrizeNotes(
    prize.freezes,
    prize.membership.map((m) => m.tier)
  )
  return (
    <div className="flex flex-col gap-1">
      <p>You get {joinWithAnd(words)}.</p>
      {notes.map((note) => (
        <p key={note} className="font-normal">
          {note}
        </p>
      ))}
    </div>
  )
}

/** The prize and what it means, for screen readers: the hover text is on
 * the wrapper, not the focused button. */
export function getPrizeScreenReaderText(prize: TrophyPrizeTotal) {
  const notes = getPrizeNotes(
    prize.freezes,
    prize.membership.map((m) => m.tier)
  )
  return [`Prize: ${formatPrizeText(prize).join(', ')}.`, ...notes].join(' ')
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
        <span key={part} className="whitespace-nowrap">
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
  for (const tier of TIER_SHORT_ORDER) {
    const days = prize.membership
      .filter((m) => m.tier === tier)
      .reduce((sum, m) => sum + (Number.isFinite(m.days) ? m.days : 0), 0)
    if (days > 0) {
      const name =
        tier === 'paid-tier' ? 'membership' : SUPPORTER_TIERS[tier].name
      parts.push(`${days}d ${name}`)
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
