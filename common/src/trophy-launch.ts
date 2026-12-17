import { ENV } from './envs/constants'

// This launch also switches the automatic push bonus to Stay in the Loop.
// Production launch: 18 Dec 2026, 02:00 Adelaide (ACDT) = 17 Dec 15:30 UTC.
// Deploy the API and main scheduler before this instant.
const STARTER_TROPHIES_START_TIMES: Record<typeof ENV, number | null> = {
  PROD: Date.UTC(2026, 11, 17, 15, 30),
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
