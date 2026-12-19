import { ENV } from 'common/envs/constants'
import { welcomeRollout } from 'common/onboarding'

// Next inlines literal NEXT_PUBLIC_* accesses in the web build. No client
// query string or local storage override for a live signup.
const dev = ENV === 'DEV'
const enabled = (flag?: string) => flag === '1' || (dev && flag === undefined)

export const welcome = welcomeRollout({
  intro: enabled(process.env.NEXT_PUBLIC_WELCOME_INTRO),
  counters: enabled(process.env.NEXT_PUBLIC_WELCOME_COUNTERS),
  practice: enabled(process.env.NEXT_PUBLIC_WELCOME_PRACTICE),
  tips: enabled(process.env.NEXT_PUBLIC_WELCOME_TIPS),
  start:
    process.env.NEXT_PUBLIC_WELCOME_AB_START ??
    (dev ? '1970-01-01T00:00:00Z' : undefined),
})

export const showAnswerFormats = enabled(
  process.env.NEXT_PUBLIC_ANSWER_FORMAT_LABELS
)
