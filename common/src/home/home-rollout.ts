import {
  getDeterministicABTestVariant,
  StandardABTestVariant,
} from '../ab-test'
import { DeviceHistory } from '../browse-rollout'

export const HOME_EXPERIMENT = 'home-landing-v1'
export const HOME_EXPOSURE_EVENT = 'home landing exposure'

// Require an explicit time zone so launch is the same instant in every browser.
export function getHomeExperimentStart(
  configured?: string,
  browseStart?: string
) {
  if (browseStart || !configured) return undefined
  const iso =
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/
  if (!iso.test(configured)) return undefined
  const start = Date.parse(configured)
  if (!Number.isFinite(start)) return undefined
  // Date.parse silently rolls dates like February 30 into March.
  const date = configured.slice(0, 10)
  return new Date(date).toISOString().startsWith(date) ? start : undefined
}

export type HomeLandingAssignment = {
  showHome: boolean
  enrollment?: {
    experiment: typeof HOME_EXPERIMENT
    browserId: string
    variant: StandardABTestVariant
  }
}

export function getHomeLandingAssignment(args: {
  preview: boolean
  signedIn: boolean
  experimentStart?: number
  history?: DeviceHistory
  now: number
}): HomeLandingAssignment {
  const { preview, signedIn, experimentStart, history, now } = args
  if (preview) return { showHome: true }
  // Browse already records the first visit across the site. An unknown date
  // (including devices that predate that record) never counts as new.
  if (
    signedIn ||
    experimentStart === undefined ||
    !history?.browserId ||
    history.firstSeenTime === null ||
    !(history.firstSeenTime >= experimentStart && history.firstSeenTime <= now)
  )
    return { showHome: false }

  const { browserId } = history
  const variant = getDeterministicABTestVariant(
    HOME_EXPERIMENT,
    `browser:${browserId}`,
    ['control', 'treatment'] as const
  )
  return {
    showHome: variant === 'treatment',
    enrollment: { experiment: HOME_EXPERIMENT, variant, browserId },
  }
}
