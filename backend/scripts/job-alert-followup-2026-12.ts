// One-off follow-up to the 3 Dec 2026 job alert. Two groups, each recorded in
// job_alert_sends like an /admin/job-alerts send, under a fixed id:
//
// 1. Clickers: signed-in people who clicked through to one of the employer's
//    roles on /jobs since launch ('job apply click' / 'job source click' in
//    user_events, plus job_board_applications, which misses some app clicks).
//    In-app and push; email only if they registered on /jobs and are open to
//    contact.
// 2. Seekers: registered job seekers open to contact with research, quant or
//    ML skills, in the US, Canada or no region given, leaving out the clickers.
//
// Both groups are claimed together before anything goes out, so a second
// --apply sends nothing: no group twice, and nobody gets both messages.
//
// Neither message names the employer. Neither says a graduate degree isn't
// required: the postings' minimums allow a bachelor's, but Upstart recruiting
// said on 12 Nov 2026 they rarely consider candidates without one. Send only
// once /jobs shows the updated listings.
//
// Dry run by default: prints who gets what. With --apply it sends.
//   cd backend/scripts
//   npx ts-node job-alert-followup-2026-12.ts [--apply] [--by <username>]
// The environment is the Firebase project `firebase use` set for this folder.
// --by names the admin recorded as the sender (default Gen).

import { keyBy, partition, sortBy } from 'lodash'

import {
  getMatches,
  JobAlertMatch,
  reachableChannels,
  sendJobAlert,
} from 'api/admin-job-alert'
import { DOMAIN, ENV, ENV_CONFIG } from 'common/envs/constants'
import {
  JobAlertAudience,
  JobAlertChannels,
  jobAlertEmail,
  JobAlertMessage,
  jobAlertMessageSchema,
  JobAlertSentCounts,
  plainJobAlertText,
} from 'common/job-alerts'
import { PrivateUser } from 'common/user'
import { getLocalEnv } from 'shared/init-admin'
import { getInstanceId, SupabaseDirectClient } from 'shared/supabase/init'
import { LOCAL_ONLY } from 'shared/utils'
import { runScript } from 'run-script'

const EMPLOYER = 'upstart'
// The board went live on prod around 07:00 UTC on 3 Dec. Earlier clicks came
// from the preview build (staff and Upstart reviewers).
const LAUNCH = '2026-12-03T07:00:00Z'

const SEEKER_AUDIENCE: JobAlertAudience = {
  skills: ['data-ml', 'research', 'trading-quant'],
  interests: [],
  regions: ['canada', 'none', 'us-central', 'us-east', 'us-west'],
  excludeAppliedTo: [],
}

const CLICKER_BODY =
  'Your application only counts once you submit it on the employer’s site. The **$68–$72/hour** internship (US) takes bachelor’s, master’s, and PhD students graduating by 2028. Full-time roles pay **est. $235k–$460k** total comp in the US; experience required varies by role.'

const CLICKER_MESSAGE: JobAlertMessage = {
  title: 'Still interested? ML internship + US roles up to $460k',
  body: CLICKER_BODY,
  path: '/jobs',
  emailSubject: 'Finish your application: ML internship + US roles up to $460k',
  emailBody: CLICKER_BODY,
}

const SEEKER_BODY =
  '**On the Job Board:** a remote 12-week ML internship (US) at **$68–$72/hour** for bachelor’s, master’s, and PhD students graduating by 2028, plus full-time roles in the US (**est. $235k–$460k** total comp) and Canada. Experience required varies by role.'

const SEEKER_MESSAGE: JobAlertMessage = {
  title: 'Paid ML internship + US roles up to $460k',
  body: SEEKER_BODY,
  path: '/jobs',
  emailSubject: 'Paid ML internship ($68–$72/hour) + US roles up to $460k',
  emailBody: SEEKER_BODY,
}

type Group = {
  alertId: string
  label: string
  audience: Record<string, unknown>
  channels: JobAlertChannels
  message: JobAlertMessage
  // Only people reachable on at least one channel.
  matches: JobAlertMatch[]
  // Drop anyone who is no longer open to contact when the group is sent.
  requireOpenToContact: boolean
}

runScript(async ({ pg }) => {
  const apply = process.argv.includes('--apply')
  const byIndex = process.argv.indexOf('--by')
  const byUsername = byIndex >= 0 ? process.argv[byIndex + 1] : 'Gen'
  const dbEnv = getLocalEnv()
  console.log(`Environment: ${dbEnv}. ${apply ? 'SENDING' : 'Dry run'}`)
  // The database follows `firebase use` (or LOCAL_ONLY / SUPABASE_INSTANCE_ID),
  // but links follow ENV (NEXT_PUBLIC_FIREBASE_ENV, default PROD), and
  // getApiUrl uses NEXT_PUBLIC_API_URL when set. Links must point at the
  // environment whose database is read and written.
  if (apply) {
    if (ENV !== dbEnv)
      throw new Error(
        `Set NEXT_PUBLIC_FIREBASE_ENV=${dbEnv} first: links would point at ${ENV}.`
      )
    if (LOCAL_ONLY)
      throw new Error('Unset LOCAL_ONLY first: it sends from a local database.')
    if (getInstanceId() !== ENV_CONFIG.supabaseInstanceId)
      throw new Error(
        `Unset SUPABASE_INSTANCE_ID first: the database isn't ${ENV}'s.`
      )
    if (process.env.NEXT_PUBLIC_API_URL)
      throw new Error(
        `Unset NEXT_PUBLIC_API_URL (${process.env.NEXT_PUBLIC_API_URL}) first: email unsubscribe links would point at it.`
      )
  }

  const clickers = await getClickers(pg)
  const clickerIds = new Set(clickers.map((m) => m.user.userId))
  const seekers = (await getMatches(pg, { audience: SEEKER_AUDIENCE }))
    .filter((m) => !clickerIds.has(m.user.userId))
    .map((m) => ({
      ...m,
      user: {
        ...m.user,
        channels: reachableChannels(m.privateUser, {
          notification: true,
          push: true,
          email: true,
        }),
      },
    }))

  const groups: Group[] = [
    {
      alertId: 'followup-2026-12-clickers',
      label: 'Clickers',
      audience: {
        script: 'job-alert-followup-2026-12',
        clickedThroughTo: EMPLOYER,
        since: LAUNCH,
        emailOnlyIfOpenToContact: true,
      },
      channels: { notification: true, push: true, email: true },
      message: jobAlertMessageSchema.parse(CLICKER_MESSAGE),
      matches: reachableOnly(clickers),
      requireOpenToContact: false,
    },
    {
      alertId: 'followup-2026-12-seekers',
      label: 'Seekers',
      audience: {
        script: 'job-alert-followup-2026-12',
        ...SEEKER_AUDIENCE,
        excludesClickers: true,
      },
      channels: { notification: true, push: true, email: true },
      message: jobAlertMessageSchema.parse(SEEKER_MESSAGE),
      matches: reachableOnly(seekers),
      requireOpenToContact: true,
    },
  ]

  const prior = await pg.manyOrNone<{
    id: string
    // The direct client returns timestamps as strings.
    created_time: string
    finished: boolean
    sent_counts: JobAlertSentCounts | null
  }>(
    `select id, created_time, finished_time is not null as finished,
       sent_counts
     from job_alert_sends where id = any($1)`,
    [groups.map((g) => g.alertId)]
  )
  groups.forEach(describe)
  if (prior.length > 0) {
    console.log('\nThis follow-up was already claimed, so it will not send:')
    for (const p of prior)
      console.log(
        `  ${p.id}: claimed ${p.created_time}, ${
          p.finished
            ? `finished, sent ${JSON.stringify(p.sent_counts)}`
            : 'never finished (some people may have it)'
        }`
      )
    return
  }
  if (!apply) {
    console.log('\nDry run only. Run again with --apply to send.')
    return
  }

  const by = await pg.oneOrNone<{ id: string }>(
    `select id from users where username = $1`,
    [byUsername]
  )
  if (!by) throw new Error(`No user @${byUsername} to record as the sender.`)
  await claimAll(pg, groups, by.id)
  // A failure in one group doesn't stop the other; both are reported, and
  // the run fails if any delivery failed or can't be confirmed.
  const failures: string[] = []
  for (const group of groups) {
    try {
      const sent = await sendGroup(pg, group)
      console.log(`${group.label} sent:`, sent)
      if (sent.uncertain || sent.failedEmails > 0)
        failures.push(
          `${group.label}: ${sent.failedEmails} emails failed${
            sent.uncertain ? '; some deliveries unconfirmed' : ''
          }`
        )
    } catch (error) {
      failures.push(
        `${group.label}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
  if (failures.length > 0)
    throw new Error(`Some sends failed:\n${failures.join('\n')}`)
})

function reachableOnly(matches: JobAlertMatch[]) {
  return matches.filter(
    ({ user: { channels } }) =>
      channels.notification || channels.push || channels.email
  )
}

// Signed-in people who clicked through to the employer's roles since launch,
// with their channels: in-app and push, and email if they're open to contact.
// Use the same account restrictions as getMatches.
async function getClickers(pg: SupabaseDirectClient): Promise<JobAlertMatch[]> {
  const rows = await pg.manyOrNone<{
    private_user: PrivateUser
    id: string
    username: string
    name: string
    skills: string[] | null
    interests: string[] | null
    region: string | null
    open_to_contact: boolean
  }>(
    // A range scan on the user_events ts index (about 30 s cold on prod).
    `with clickers as (
       select user_id from user_events
       where ts >= $1
         and name in ('job apply click', 'job source click')
         and data->>'employer' = $2
         and user_id is not null
       union
       select user_id from job_board_applications
       where employer = $2 and created_time >= $1
     )
     select pu.data as private_user, u.id, u.username, u.name,
       i.skills, i.interests, i.region,
       coalesce(i.open_to_contact, false) as open_to_contact
     from clickers c
     join users u on u.id = c.user_id
     join private_users pu on pu.id = c.user_id
     left join job_seeker_interest i on i.user_id = c.user_id
     where coalesce((u.data->>'userDeleted')::boolean, false) = false
       and coalesce((u.data->>'isBannedFromPosting')::boolean, false) = false
       and not exists (
         select 1 from user_bans b
         where b.user_id = c.user_id
           and b.ban_type not in ('modAlert', 'bonus')
           and b.ended_at is null
           and (b.end_time is null or b.end_time > now())
       )
     order by u.id`,
    [LAUNCH, EMPLOYER]
  )
  return rows.map((r) => ({
    privateUser: r.private_user,
    user: {
      userId: r.id,
      username: r.username,
      name: r.name,
      skills: r.skills ?? [],
      interests: r.interests ?? [],
      region: r.region,
      channels: reachableChannels(r.private_user, {
        notification: true,
        push: true,
        email: r.open_to_contact,
      }),
    },
  }))
}

function describe(group: Group) {
  const { matches, message } = group
  const count = (channel: keyof JobAlertChannels) =>
    matches.filter((m) => m.user.channels[channel]).length
  console.log(`\n=== ${group.label} (${group.alertId}) ===`)
  console.log(
    `${matches.length} people: ${count('notification')} in-app, ${count(
      'push'
    )} push, ${count('email')} email`
  )
  const [withEmail, withoutEmail] = partition(
    sortBy(matches, (m) => m.user.username.toLowerCase()),
    (m) => m.user.channels.email
  )
  const channelList = (m: JobAlertMatch) =>
    (['notification', 'push', 'email'] as const)
      .filter((c) => m.user.channels[c])
      .join('+')
  for (const m of [...withEmail, ...withoutEmail])
    console.log(`  @${m.user.username}: ${channelList(m)}`)
  console.log(`Title: ${message.title}`)
  console.log(`Body: ${plainJobAlertText(message.body)}`)
  console.log(`Email subject: ${message.emailSubject}`)
  const { text } = jobAlertEmail({
    firstName: 'Alex',
    body: message.emailBody,
    url: `https://${DOMAIN}${message.path}`,
    preferencesUrl: `https://${DOMAIN}/jobs#job-interest`,
    unsubscribeUrl: '(their own unsubscribe link)',
  })
  console.log(`Email (as "Alex"):\n${text}`)
}

// The same claim as /admin/job-alerts, for both groups at once: under its
// lock, refuse if either id was used or another alert is still sending, then
// record both sends. A claimed group is never sent again, even if sending
// fails partway.
async function claimAll(pg: SupabaseDirectClient, groups: Group[], by: string) {
  await pg.tx(async (tx) => {
    await tx.one(`select pg_advisory_xact_lock(hashtext('job_alert_sends'))`)
    const used = await tx.manyOrNone(
      `select id from job_alert_sends where id = any($1)`,
      [groups.map((g) => g.alertId)]
    )
    if (used.length > 0) throw new Error('This follow-up was already sent.')
    const inProgress = await tx.oneOrNone(
      `select id from job_alert_sends
       where finished_time is null
         and created_time > now() - interval '30 minutes'
       limit 1`
    )
    if (inProgress)
      throw new Error('Another job alert is still sending. Try again later.')
    for (const group of groups)
      await tx.none(
        `insert into job_alert_sends
           (id, created_by, audience, message, channels, recipient_count)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          group.alertId,
          by,
          JSON.stringify(group.audience),
          JSON.stringify(group.message),
          JSON.stringify(group.channels),
          group.matches.length,
        ]
      )
  })
}

// The group's people with their consent and channels read again just before
// sending: email only if open to contact, and for seekers nobody who has
// stopped being open to contact.
async function refreshMatches(
  pg: SupabaseDirectClient,
  group: Group
): Promise<JobAlertMatch[]> {
  if (group.matches.length === 0) return []
  const rows = await pg.manyOrNone<{
    id: string
    private_user: PrivateUser
    open_to_contact: boolean
  }>(
    `select pu.id, pu.data as private_user,
       coalesce(i.open_to_contact, false) as open_to_contact
     from private_users pu
     left join job_seeker_interest i on i.user_id = pu.id
     where pu.id = any($1)`,
    [group.matches.map((m) => m.user.userId)]
  )
  const byId = keyBy(rows, 'id')
  return reachableOnly(
    group.matches.flatMap((m) => {
      const row = byId[m.user.userId]
      if (!row || (group.requireOpenToContact && !row.open_to_contact))
        return []
      return [
        {
          privateUser: row.private_user,
          user: {
            ...m.user,
            channels: reachableChannels(row.private_user, {
              notification: true,
              push: true,
              email: row.open_to_contact,
            }),
          },
        },
      ]
    })
  )
}

// Sends a claimed group and closes its record, even if sending throws: with
// zero counts if nothing was sent, or no counts if delivery had started.
async function sendGroup(
  pg: SupabaseDirectClient,
  group: Group
): Promise<JobAlertSentCounts> {
  const nobody: JobAlertSentCounts = {
    notification: 0,
    push: 0,
    email: 0,
    failedEmails: 0,
    uncertain: false,
  }
  let sent: JobAlertSentCounts | undefined
  try {
    let matches: JobAlertMatch[] = []
    try {
      matches = await refreshMatches(pg, group)
    } catch (error) {
      sent = nobody
      throw error
    }
    sent =
      matches.length === 0
        ? nobody
        : await sendJobAlert(
            pg,
            matches,
            group.message,
            `https://${DOMAIN}${group.message.path}`,
            group.alertId
          )
  } finally {
    await pg.none(
      `update job_alert_sends
       set sent_counts = $2, finished_time = now()
       where id = $1`,
      [group.alertId, sent ? JSON.stringify(sent) : null]
    )
  }
  return sent
}
