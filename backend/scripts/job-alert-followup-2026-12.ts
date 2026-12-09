// One-off follow-up to the 3 Dec 2026 job alert. Two sends, each recorded in
// job_alert_sends like an /admin/job-alerts send, under a fixed id, so running
// --apply again never sends a group twice:
//
// 1. Clickers: signed-in people who clicked through to one of the employer's
//    roles on /jobs since launch ('job apply click' / 'job source click' in
//    user_events, plus job_board_applications, which misses some app clicks).
//    In-app and push; email only if they registered on /jobs and are open to
//    contact.
// 2. Seekers: registered job seekers open to contact with research, quant or
//    ML skills, in the US, Canada or no region given, leaving out the clickers.
//
// Neither message names the employer. Send only once /jobs shows the
// postings' minimum qualifications (bachelor's or equivalent experience), which
// these messages repeat.
//
// Dry run by default: prints who gets what. With --apply it sends.
//   cd backend/scripts
//   npx ts-node job-alert-followup-2026-12.ts [--apply] [--by <username>]
// The environment is the Firebase project `firebase use` set for this folder.
// --by names the admin recorded as the sender (default Gen).

import { partition, sortBy } from 'lodash'

import {
  getMatches,
  JobAlertMatch,
  reachableChannels,
  sendJobAlert,
} from 'api/admin-job-alert'
import { DOMAIN } from 'common/envs/constants'
import {
  JobAlertAudience,
  JobAlertChannels,
  jobAlertEmail,
  JobAlertMessage,
  jobAlertMessageSchema,
  plainJobAlertText,
} from 'common/job-alerts'
import { PrivateUser } from 'common/user'
import { getLocalEnv } from 'shared/init-admin'
import { SupabaseDirectClient } from 'shared/supabase/init'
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

const CLICKER_MESSAGE: JobAlertMessage = {
  title: 'Still interested? ML internship + roles up to $460k',
  body: 'Your application only counts once you submit it on the employer’s site. No graduate degree needed: the **$68–$72/hour** internship takes bachelor’s, master’s, and PhD students graduating by 2028, and the full-time roles (**est. $235k–$460k** total comp) take a quantitative bachelor’s or equivalent experience.',
  path: '/jobs',
  emailSubject: 'Finish your application: ML internship + roles up to $460k',
  emailBody:
    'Your application only counts once you submit it on the employer’s site. No graduate degree needed: the **$68–$72/hour** internship takes bachelor’s, master’s, and PhD students graduating by 2028, and the full-time roles (**est. $235k–$460k** total comp) take a quantitative bachelor’s or equivalent experience.',
}

const SEEKER_MESSAGE: JobAlertMessage = {
  title: 'Paid ML internship + roles up to $460k',
  body: '**On the Job Board:** a remote 12-week ML internship (US) at **$68–$72/hour** for bachelor’s, master’s, and PhD students graduating by 2028, and full-time roles in the US and Canada at **est. $235k–$460k** total comp. No graduate degree needed: a quantitative bachelor’s or equivalent experience is enough to apply.',
  path: '/jobs',
  emailSubject: 'Paid ML internship ($68–$72/hour) + roles up to $460k',
  emailBody:
    '**On the Job Board:** a remote 12-week ML internship (US) at **$68–$72/hour** for bachelor’s, master’s, and PhD students graduating by 2028, and full-time roles in the US and Canada at **est. $235k–$460k** total comp. No graduate degree needed: a quantitative bachelor’s or equivalent experience is enough to apply.',
}

type Group = {
  alertId: string
  label: string
  audience: Record<string, unknown>
  channels: JobAlertChannels
  message: JobAlertMessage
  matches: JobAlertMatch[]
}

runScript(async ({ pg }) => {
  const apply = process.argv.includes('--apply')
  const byIndex = process.argv.indexOf('--by')
  const byUsername = byIndex >= 0 ? process.argv[byIndex + 1] : 'Gen'
  console.log(`Environment: ${getLocalEnv()}. ${apply ? 'SENDING' : 'Dry run'}`)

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
      matches: clickers,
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
      matches: seekers,
    },
  ]

  for (const group of groups) {
    const prior = await pg.oneOrNone<{ created_time: string }>(
      `select created_time from job_alert_sends where id = $1`,
      [group.alertId]
    )
    describe(group, prior?.created_time)
    if (!apply) continue
    if (prior) {
      console.log(`  Skipped: already sent.`)
      continue
    }
    const reachable = group.matches.filter(
      (m) =>
        m.user.channels.notification ||
        m.user.channels.push ||
        m.user.channels.email
    )
    if (reachable.length === 0) {
      console.log(`  Skipped: nobody to send to.`)
      continue
    }
    const sent = await claimAndSend(pg, group, reachable, byUsername)
    console.log(`  Sent:`, sent)
  }
  if (!apply) console.log('\nDry run only. Run again with --apply to send.')
})

// Signed-in people who clicked through to the employer's roles since launch,
// with their channels: in-app and push, and email if they're open to contact.
// Deleted and banned accounts are left out, as in getMatches.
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
    `with clickers as (
       select user_id from user_events
       where id >= (select id from user_events where ts >= $1
                    order by ts limit 1)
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
           and b.ban_type <> 'modAlert'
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

function describe(group: Group, priorSend: string | undefined) {
  const { matches, message } = group
  const count = (channel: keyof JobAlertChannels) =>
    matches.filter((m) => m.user.channels[channel]).length
  console.log(`\n=== ${group.label} (${group.alertId}) ===`)
  if (priorSend) console.log(`Already sent at ${priorSend}.`)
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
      .join('+') || 'nothing'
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

// The same claim as /admin/job-alerts: under its lock, refuse if this id was
// used or another alert is still sending, then record the send, send it, and
// close the record even if sending throws.
async function claimAndSend(
  pg: SupabaseDirectClient,
  group: Group,
  matches: JobAlertMatch[],
  byUsername: string
) {
  const by = await pg.oneOrNone<{ id: string }>(
    `select id from users where username = $1`,
    [byUsername]
  )
  if (!by) throw new Error(`No user @${byUsername} to record as the sender.`)

  await pg.tx(async (tx) => {
    await tx.one(`select pg_advisory_xact_lock(hashtext('job_alert_sends'))`)
    const used = await tx.oneOrNone(
      `select id from job_alert_sends where id = $1`,
      [group.alertId]
    )
    if (used) throw new Error(`${group.alertId} was already sent.`)
    const inProgress = await tx.oneOrNone(
      `select id from job_alert_sends
       where finished_time is null
         and created_time > now() - interval '30 minutes'
       limit 1`
    )
    if (inProgress)
      throw new Error('Another job alert is still sending. Try again later.')
    await tx.none(
      `insert into job_alert_sends
         (id, created_by, audience, message, channels, recipient_count)
       values ($1, $2, $3, $4, $5, $6)`,
      [
        group.alertId,
        by.id,
        JSON.stringify(group.audience),
        JSON.stringify(group.message),
        JSON.stringify(group.channels),
        matches.length,
      ]
    )
  })

  let sent: Awaited<ReturnType<typeof sendJobAlert>> | undefined
  try {
    sent = await sendJobAlert(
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
