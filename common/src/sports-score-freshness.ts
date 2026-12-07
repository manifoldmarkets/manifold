/** A provider observation time, never the time our server polled the feed. */
export function scoreUpdatedTime(
  value: string | null,
  receivedAt: number
): number | null {
  const timestamp = value ? Date.parse(value) : NaN
  return Number.isFinite(timestamp) &&
    timestamp > 0 &&
    timestamp <= receivedAt + 60_000
    ? timestamp
    : null
}

/**
 * How old a score is, as short as a phone's game row needs: "<1m", "5m",
 * "2h", "3d". Null when the provider's observation time isn't known.
 */
export function scoreAge(
  updatedTime: number | null | undefined,
  now: number
): string | null {
  if (
    updatedTime == null ||
    !Number.isFinite(updatedTime) ||
    updatedTime <= 0 ||
    !Number.isFinite(now) ||
    updatedTime > now + 60_000
  )
    return null
  const minutes = Math.floor(Math.max(0, now - updatedTime) / 60_000)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** The score's age in words, for screen readers. */
export function scoreAgeLabel(
  updatedTime: number | null | undefined,
  now: number
): string {
  const age = scoreAge(updatedTime, now)
  return age === null
    ? 'Score update time unavailable'
    : `Score as of ${age} ago`
}
