import { CURRENT_EMAIL_VERSION } from 'common/email-campaign'
import {
  EMAIL_TESTS,
  EmailTest,
  getScheduledEmailTest,
  pickEmailVersion,
  TestedEmail,
} from 'common/email-tests'
import { EmailVersionHarm, findEmailTestHarm } from 'common/email-test-results'
import { EmailPick, recordEmailPicks } from './email-sends'
import { log } from './monitoring/log'
import { SupabaseDirectClient } from './supabase/init'

/** Stops the test if a version is doing harm. Resolves to whether it did. */
const stopIfHarmful = async (pg: SupabaseDirectClient, test: EmailTest) => {
  const results = await pg.manyOrNone<EmailVersionHarm>(
    `with people as (
       select user_id, version,
         bool_or(status = 'failed') and not bool_or(status = 'sent') as failed
       from email_sends
       where email = $1 and send_date >= $2::date and test = $3
       group by user_id, version
     ),
     unsubscribed as (
       select distinct user_id from audit_events
       where name = 'unsubscribe from emails'
         and created_time >= date_to_midnight_pt($2::date)
         and data->>'type' in ($1, 'opt_out_all')
     )
     select p.version, count(*)::int as picked,
       count(*) filter (where p.failed)::int as failed,
       count(u.user_id)::int as unsubscribed
     from people p left join unsubscribed u on u.user_id = p.user_id
     group by p.version`,
    [test.email, test.firstDay, test.name]
  )
  const reason = findEmailTestHarm(results)
  if (!reason) return false
  // An error, so that it is emailed to us.
  log.error(`[email-tests] stopping ${test.name}: ${reason}`)
  await pg.none(
    `insert into email_test_stops (test, reason) values ($1, $2)
     on conflict (test) do nothing`,
    [test.name, `Stopped automatically: ${reason}.`]
  )
  return true
}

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
    if (!stop) return (await stopIfHarmful(pg, test)) ? undefined : test
    log(`[email-tests] ${test.name} is stopped: ${stop.reason}`)
  } catch (error) {
    // Without the off switch and the check for harm, don't run the test.
    log.error(`[email-tests] couldn't check if ${test.name} should stop`, {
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
