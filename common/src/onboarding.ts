import { ENV } from './envs/constants'

export const WELCOME_V3_ENABLED = ENV === 'DEV'

export const SECOND_QUESTION_ENABLED = ENV === 'DEV'
export const FIRST_WEEK_RECAP_ENABLED = ENV === 'DEV'

export const LEARN_STEPS_ENABLED = ENV === 'DEV'
export const LEARN_STEPS = ['loan-chest', 'quests'] as const
export type LearnStep = (typeof LEARN_STEPS)[number]

export const WELCOME_TIPS = ['bet', 'discover', 'balance', 'quests'] as const
export type WelcomeTip = (typeof WELCOME_TIPS)[number]
export type WelcomeTipEvent = WelcomeTip | 'start' | 'skip'

export const chooseGuide = (value: unknown): 'a' | 'b' =>
  value === 'b' ? 'b' : 'a'
export const remainingTips = (events: readonly WelcomeTipEvent[] = []) =>
  events.includes('start') && !events.includes('skip')
    ? WELCOME_TIPS.filter(
        (tip) =>
          !events.includes(tip) &&
          !(tip === 'discover' && events.includes('bet'))
      )
    : []
