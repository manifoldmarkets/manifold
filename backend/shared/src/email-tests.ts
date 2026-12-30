import { CURRENT_EMAIL_VERSION } from 'common/email-campaign'
import {
  EMAIL_TESTS,
  getScheduledEmailTest,
  pickEmailVersion,
  TestedEmail,
} from 'common/email-tests'
import { EmailPick, recordEmailPicks } from './email-sends'
import { log } from './monitoring/log'
import { SupabaseDirectClient } from './supabase/init'

/** The test to run now, or undefined if there is none or it was stopped. */
const getRunningEmailTest = async (
  pg: SupabaseDirectClient,
  email: TestedEmail,
  sendDate: string,
  tests: typeof EMAIL_TESTS
) => {
  const test = getScheduledEmailTest(email, sendDate, tests)
  if (!test) return undefined
  try {
    const stop = await pg.oneOrNone<{ reason: string }>(
      `select reason from email_test_stops where test = $1`,
      [test.name]
    )
    if (!stop) return test
    log(`[email-tests] ${test.name} is stopped: ${stop.reason}`)
  } catch (error) {
    // Without the off switch, don't run the test.
    log.error(`[email-tests] couldn't check if ${test.name} is stopped`, {
      error,
    })
  }
  return undefined
}

/**
 * Picks each person's version of the email and records it. Everyone gets the
 * current one unless a test is running, can be stopped and can be measured.
 */
export const pickEmailVersions = async (
  pg: SupabaseDirectClient,
  email: TestedEmail,
  sendDate: string,
  userIds: string[],
  tests = EMAIL_TESTS
): Promise<Map<string, EmailPick>> => {
  const test = await getRunningEmailTest(pg, email, sendDate, tests)
  const everyoneCurrent = userIds.map((userId) => ({
    userId,
    version: CURRENT_EMAIL_VERSION,
  }))
  let picks: EmailPick[] = test
    ? userIds.map((userId) => ({ userId, ...pickEmailVersion(test, userId) }))
    : everyoneCurrent
  const recorded = await recordEmailPicks(pg, email, sendDate, picks)
  if (test && !recorded) picks = everyoneCurrent
  return new Map(picks.map((pick) => [pick.userId, pick]))
}
