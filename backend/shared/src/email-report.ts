import {
  CURRENT_EMAIL_VERSION,
  getEmailVersionLabel,
  TRENDING_EMAIL_CAMPAIGN,
} from 'common/email-campaign'
import {
  EmailTest,
  EMAIL_TESTS,
  getEmailTestEndDay,
  getScheduledEmailTest,
} from 'common/email-tests'
import { EmailVersionResult, judgeEmailTest } from 'common/email-test-results'
import { SupabaseDirectClient } from './supabase/init'

// The weekly trending email's report: how many people it was sent to, came to
// Manifold from it, unsubscribed and traded, by version while a test runs.
// Totals only, never who.

const EMAIL = 'trending_markets'

export const addDays = (day: string, days: number) => {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/** The last Monday before the day, as YYYY-MM-DD. */
export const getLastSendDay = (day: string) => {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay()
  return addDays(day, -((weekday + 6) % 7 || 7))
}

/**
 * What people picked from startDay on did, up to and not including endDay.
 * Without a test, everyone counts as on the current email.
 */
export const getEmailResults = async (
  pg: SupabaseDirectClient,
  test: EmailTest | undefined,
  startDay: string,
  endDay: string
): Promise<EmailVersionResult[]> => {
  // One row per person. Someone who got it on any Monday counts as sent.
  const people = `
    people as (
      select user_id, version,
        bool_or(status = 'sent') as sent,
        bool_or(status = 'failed') as failed
      from email_sends
      where email = $1 and send_date >= $2::date and send_date < $3::date
        and test is not distinct from $4
        and ($4 is not null or version = $5)
      group by user_id, version
    )`
  const params = [
    EMAIL,
    startDay,
    endDay,
    test?.name ?? null,
    CURRENT_EMAIL_VERSION,
  ]
  const counts = await pg.manyOrNone<{
    version: string
    picked: number
    sent: number
    failed: number
    unsubscribed: number
    traded: number
  }>(
    `with ${people},
     unsubscribed as (
       select distinct user_id from audit_events
       where name = 'unsubscribe from emails'
         and created_time >= date_to_midnight_pt($2::date)
         and created_time < date_to_midnight_pt($3::date)
         and data->>'type' in ($1, 'opt_out_all')
     )
     select p.version,
       count(*)::int as picked,
       count(*) filter (where p.sent)::int as sent,
       count(*) filter (where p.failed and not p.sent)::int as failed,
       count(u.user_id)::int as unsubscribed,
       count(*) filter (where exists (
         select 1 from contract_bets b
         where b.user_id = p.user_id
           and b.created_time >= date_to_midnight_pt($2::date)
           and b.created_time < date_to_midnight_pt($3::date)
           and b.is_redemption is not true
       ))::int as traded
     from people p left join unsubscribed u on u.user_id = p.user_id
     group by p.version`,
    params
  )

  // A day at a time, because user_events is large and only indexed by time.
  const visitors: Record<string, Set<string>> = {}
  for (let day = startDay; day < endDay; day = addDays(day, 1)) {
    const visits = await pg.manyOrNone<{ label: string; visitor: string }>(
      `select distinct data->>'creative' as label,
         coalesce(user_id, data->>'deviceId') as visitor
       from user_events
       where ts >= date_to_midnight_pt($1::date)
         and ts < date_to_midnight_pt($2::date)
         and name = 'view campaign' and data->>'campaign' = $3
         and coalesce(user_id, data->>'deviceId') is not null`,
      [day, addDays(day, 1), TRENDING_EMAIL_CAMPAIGN]
    )
    for (const { label, visitor } of visits)
      (visitors[label] ??= new Set()).add(visitor)
  }

  const versions = test?.versions ?? [CURRENT_EMAIL_VERSION]
  return versions.map((version) => {
    const c = counts.find((c) => c.version === version)
    const { picked = 0, sent = 0, failed = 0 } = c ?? {}
    return {
      version,
      picked,
      sent,
      failed,
      skipped: picked - sent - failed,
      unsubscribed: c?.unsubscribed ?? 0,
      traded: c?.traded ?? 0,
      visitors: visitors[getEmailVersionLabel(version, test?.name)]?.size ?? 0,
    }
  })
}

const describeResult = (r: EmailVersionResult) => {
  const line = (label: string, count: number) =>
    `  ${label}: ${count.toLocaleString('en-US')}` +
    (r.picked > 0 ? ` (${((100 * count) / r.picked).toFixed(2)}%)` : '')
  return [
    `${r.version}`,
    `  Picked: ${r.picked.toLocaleString('en-US')}`,
    line('Sent', r.sent),
    line('Skipped, such as too few markets to show', r.skipped),
    line('Failed', r.failed),
    line('Came to a market from it', r.visitors),
    line('Unsubscribed', r.unsubscribed),
    line('Traded', r.traded),
  ].join('\n')
}

/** The report to send on a day, or undefined if there is nothing to report. */
export const buildEmailReport = async (
  pg: SupabaseDirectClient,
  today: string,
  tests = EMAIL_TESTS
) => {
  const lastSendDay = getLastSendDay(today)
  const test = getScheduledEmailTest(EMAIL, lastSendDay, tests)
  const startDay = test?.firstDay ?? lastSendDay
  const results = await getEmailResults(pg, test, startDay, today)
  if (results.every((r) => r.picked === 0)) return undefined
  const stop =
    test &&
    (await pg.oneOrNone<{ reason: string }>(
      `select reason from email_test_stops where test = $1`,
      [test.name]
    ))

  const period = `From ${startDay} to ${addDays(today, -1)}.`
  const details = results.map(describeResult).join('\n\n')
  const notes =
    'Percentages are of the people picked. Visits count market pages only.'
  const report = (subject: string, ...lines: string[]) => ({
    subject,
    text: [...lines, period, details, notes].join('\n\n'),
  })

  if (!test) {
    const [{ sent, visitors }] = results
    return report(
      `Monday email: ${sent.toLocaleString(
        'en-US'
      )} sent, ${visitors.toLocaleString('en-US')} came to Manifold`
    )
  }
  const name = `Monday email test "${test.name}"`
  if (stop)
    return report(
      `${name} was stopped`,
      `Why: ${stop.reason}`,
      'Everyone gets the current email.'
    )
  const endDay = getEmailTestEndDay(test)
  if (today < endDay)
    return report(
      `${name} is still running`,
      `It decides on ${endDay}. Differences before then are often chance.`
    )
  const judged = judgeEmailTest(results)
  if (!judged) return report(`${name} has no result`)
  return report(
    judged.winner === CURRENT_EMAIL_VERSION
      ? `${name}: keep the current email`
      : `${name}: "${judged.winner}" won`,
    ...judged.verdicts.map((v) => `${v.version}: ${v.verdict}, ${v.reason}.`),
    'Nothing changes until someone acts on this: everyone is back on the current email.'
  )
}
