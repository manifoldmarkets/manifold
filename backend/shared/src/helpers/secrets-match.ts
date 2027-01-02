import { createHash, timingSafeEqual } from 'node:crypto'

const digest = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest()

/**
 * Whether a caller-supplied secret equals the configured one. The time taken
 * does not depend on where the two differ, or on their lengths: both are
 * hashed first, so the compared buffers are always the same size.
 *
 * False for anything that is not a non-empty string (a repeated query
 * parameter arrives as an array), and when no secret is configured.
 */
export const secretsMatch = (
  provided: unknown,
  expected: string | undefined
) => {
  if (typeof provided !== 'string' || !provided || !expected) return false
  return timingSafeEqual(digest(provided), digest(expected))
}
