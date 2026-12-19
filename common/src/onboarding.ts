import { getDeterministicABTestVariant } from './ab-test'
import { DAY_MS } from './util/time'

export const WELCOME_EXPERIMENT = 'welcome-guides-v1'
export type WelcomeGuideAssignment = {
  experiment: typeof WELCOME_EXPERIMENT
  variant: 'a' | 'b'
}

// Same key convention as useABTestAssignment, but persisted at account
// creation so a skipped or never-opened welcome still has an assignment.
export function assignWelcomeGuide(userId: string): WelcomeGuideAssignment {
  return {
    experiment: WELCOME_EXPERIMENT,
    variant: getDeterministicABTestVariant(
      WELCOME_EXPERIMENT,
      `user:${userId}`,
      ['a', 'b'] as const
    ),
  }
}

export function welcomeReturnDay(created: number, now: number) {
  const age = Math.floor((now - created) / DAY_MS)
  return age === 1 || age === 7 ? age : undefined
}

// Reject local times and dates silently normalized by Date.parse.
export function parseWelcomeStart(value?: string) {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) &&
    new Date(time).toISOString() === value.slice(0, -1) + '.000Z'
    ? time
    : NaN
}

// An intro can run alone. Practice can warm up on A. Never enroll into
// a two-arm comparison until the B path works and a cohort is scheduled.
export function welcomeRollout(options: {
  intro: boolean
  practice: boolean
  tips: boolean
  counters: boolean
  start?: string
}) {
  const { intro } = options
  const tips = intro && options.tips
  const start = parseWelcomeStart(options.start)
  // With a scheduled test, disabling B must not switch its users into A.
  const practice =
    intro && options.practice && (tips || !Number.isFinite(start))
  return {
    intro,
    practice,
    tips,
    counters: intro && options.counters,
    start: practice && tips && Number.isFinite(start) ? start : undefined,
  }
}

export function assignedGuide(
  rollout: ReturnType<typeof welcomeRollout>,
  createdTime: number,
  assignment?: WelcomeGuideAssignment
) {
  if (!rollout.practice) return undefined
  if (rollout.start === undefined || !(createdTime >= rollout.start)) return 'a'
  // A stale API must not silently allocate the entire experiment to A.
  return assignment?.experiment === WELCOME_EXPERIMENT &&
    (assignment.variant === 'a' || assignment.variant === 'b')
    ? assignment.variant
    : undefined
}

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
