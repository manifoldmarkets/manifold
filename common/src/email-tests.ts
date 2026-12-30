import {
  AB_TEST_ACCOUNT_OVERRIDES,
  getDeterministicABTestVariant,
} from './ab-test'
import { CURRENT_EMAIL_VERSION } from './email-campaign'

// Tests of different versions of an email. Adding one here, and merging and
// deploying it, is what starts it. To stop one without a deploy, add its name
// to email_test_stops (migration 2026123002_email_test_stops.sql).

export type TestedEmail = 'trending_markets'

export type EmailTest = {
  /** Never reuse a name: it decides the split and is what results go by. */
  name: string
  email: TestedEmail
  /** Each gets an equal share. The first must be the current email. */
  versions: readonly [typeof CURRENT_EMAIL_VERSION, ...string[]]
  /** The first Monday it runs, as YYYY-MM-DD in Los Angeles. */
  firstDay: string
  /** How many Mondays it runs, decided before it starts. */
  weeks: number
}

export const EMAIL_TESTS: readonly EmailTest[] = []

/** The first day the test no longer runs, as YYYY-MM-DD. */
export const getEmailTestEndDay = (test: EmailTest) => {
  const end = new Date(`${test.firstDay}T00:00:00Z`)
  end.setUTCDate(end.getUTCDate() + 7 * test.weeks)
  return end.toISOString().slice(0, 10)
}

export const getScheduledEmailTest = (
  email: TestedEmail,
  day: string,
  tests = EMAIL_TESTS
) =>
  tests.find(
    (t) => t.email === email && t.firstDay <= day && day < getEmailTestEndDay(t)
  )

/**
 * Someone gets the same version for the whole test. The two QA accounts always
 * get a fixed one, and name no test, so they stay out of the results.
 */
export const pickEmailVersion = (
  test: EmailTest,
  userId: string
): { version: string; test?: string } => {
  const forced = AB_TEST_ACCOUNT_OVERRIDES[userId]
  if (forced) return { version: test.versions[forced === 'control' ? 0 : 1] }
  return {
    test: test.name,
    version: getDeterministicABTestVariant(
      `email-${test.name}`,
      `user:${userId}`,
      test.versions
    ),
  }
}
