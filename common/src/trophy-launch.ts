import { ENV } from './envs/constants'

// This launch also switches the automatic push bonus to Stay in the Loop.
// Keep production off until the rollout has an agreed timestamp.
const STARTER_TROPHIES_START_TIMES: Record<typeof ENV, number | null> = {
  PROD: null,
  DEV: Date.UTC(2026, 10, 1),
}
export const STARTER_TROPHIES_START_TIME: number | null =
  STARTER_TROPHIES_START_TIMES[ENV] ?? null

export function starterTrophiesLaunched(
  at: number = Date.now(),
  startTime: number | null = STARTER_TROPHIES_START_TIME
): boolean {
  return (
    startTime !== null &&
    Number.isFinite(startTime) &&
    Number.isFinite(at) &&
    at >= startTime
  )
}
