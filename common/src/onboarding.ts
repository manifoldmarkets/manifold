import { ENV } from './envs/constants'

export const WELCOME_V3_ENABLED = ENV === 'DEV'

export const SECOND_QUESTION_ENABLED = ENV === 'DEV'
export const FIRST_WEEK_RECAP_ENABLED = ENV === 'DEV'

export const LEARN_STEPS_ENABLED = ENV === 'DEV'
export const LEARN_STEPS = ['loan-chest', 'quests'] as const
export type LearnStep = (typeof LEARN_STEPS)[number]

// Keep the original event names for users who already saw a Browse or order tip.
export const WELCOME_TIPS = [
  'bet',
  'linked',
  'independent',
  'chance',
  'sides',
  'market',
  'discover',
  'balance',
  'quests',
] as const
export type WelcomeTip = (typeof WELCOME_TIPS)[number]
export type WelcomeTipEvent = WelcomeTip | 'start' | 'skip'

export const chooseGuide = (value: unknown): 'a' | 'b' =>
  value === 'b' ? 'b' : 'a'

export function remainingTips(events: readonly WelcomeTipEvent[] = []) {
  const seen = new Set(events)
  if (!seen.has('start') || seen.has('skip')) return []
  return WELCOME_TIPS.filter((tip) => {
    if (seen.has(tip)) return false
    if (tip === 'market')
      return (
        !seen.has('discover') &&
        !seen.has('bet') &&
        !seen.has('chance') &&
        !seen.has('sides') &&
        !seen.has('linked') &&
        !seen.has('independent')
      )
    if (tip === 'discover') return !seen.has('bet') && !seen.has('sides')
    return true
  })
}

// The market sets the relationship. Rounded odds can give the wrong answer,
// and independent percentages can also happen to add up to 100%.
export function answerFormat(type: string, count: number, sumToOne: boolean) {
  if (type !== 'MULTIPLE_CHOICE') return undefined
  const kind: 'linked' | 'independent' = sumToOne ? 'linked' : 'independent'
  // Label two-answer matchups too, but keep the tour for larger markets.
  const tip = Number.isSafeInteger(count) && count > 2 ? kind : undefined
  return { kind, tip }
}
