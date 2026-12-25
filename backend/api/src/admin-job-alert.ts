import { createHash } from 'crypto'
import { Expo } from 'expo-server-sdk'
import { isEqual } from 'lodash'
import { getApiUrl } from 'common/api/utils'
import { DOMAIN } from 'common/envs/constants'
import {
  JOB_ALERT_NO_REGION,
  JobAlertAudience,
  JobAlertChannelCounts,
  JobAlertChannels,
  jobAlertEmail,
  plainJobAlertMessage,
  plainJobAlertText,
  JobAlertMessage,
  JobAlertRecipient,
  JobAlertSend,
  JobAlertSentCounts,
} from 'common/job-alerts'
import { Notification } from 'common/notification'
import { getNotificationDestinationsForUser } from 'common/user-notification-preferences'
import {
  MANIFOLD_AVATAR_URL,
  MANIFOLD_USER_NAME,
  MANIFOLD_USER_USERNAME,
  PrivateUser,
} from 'common/user'
import { nanoid } from 'common/util/random'
import { createPushNotifications } from 'shared/create-push-notifications'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { log } from 'shared/monitoring/log'
import { sendTextEmail } from 'shared/send-email'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { bulkInsertNotifications } from 'shared/supabase/notifications'
import { getUnsubscribeUrl } from 'shared/unsubscribe-links'
import { APIError, type APIHandler } from './helpers/endpoint'

// The page lists at most this many matches; the counts cover everyone.
const SAMPLE_SIZE = 500
// Emails go out this many at a time.
const EMAIL_CONCURRENCY = 5
const REASON = 'job_alerts'

export type JobAlertMatch = {
  privateUser: PrivateUser
  user: JobAlertRecipient
}

// Previews or sends a job alert to the people who registered interest on
// /jobs. See common/src/job-alerts.ts. Sends are recorded in job_alert_sends
// (migrations/2026120201_job_alert_sends.sql) under an id the admin page
// makes, so pressing Send twice sends once.
export const adminJobAlert: APIHandler<'admin-job-alert'> = async (
  props,
  auth
) => {
  throwErrorIfNotAdmin(auth.uid)
  const { audience, message, channels, mode } = props
  if (!channels.notification && !channels.push && !channels.email)
    throw new APIError(400, 'Choose at least one channel.')

  const pg = createSupabaseDirectClient()
  const url = `https://${DOMAIN}${message.path}`

  if (mode === 'test') {
    const me = await getMatches(pg, { onlyUserId: auth.uid })
    if (me.length === 0) throw new APIError(404, 'Your account was not found.')
    // A test goes to you whether or not you registered interest: in-app and
    // email whenever selected (and you have an email address), push only if
    // your job alert push setting and device allow it, since the push sender
    // checks that again.
    const { privateUser } = me[0]
    const test = {
      ...me[0],
      user: {
        ...me[0].user,
        channels: {
          notification: channels.notification,
          push: channels.push && canPush(privateUser),
          email: channels.email && !!privateUser.email,
        },
      },
    }
    const testMessage = {
      ...message,
      title: `[Test] ${message.title}`,
      emailSubject: `[Test] ${message.emailSubject}`,
    }
    const sent = await sendJobAlert(
      pg,
      [test],
      testMessage,
      url,
      `test-${nanoid(8)}`
    )
    return {
      recipients: 1,
      reach: countReach([test]),
      audienceKey: getAudienceKey([test]),
      sample: [test.user],
      emailPreview: emailPreview(test, testMessage, url),
      sent,
      history: await getHistory(pg),
    }
  }

  const matches = (await getMatches(pg, { audience })).map((m) => ({
    ...m,
    user: {
      ...m.user,
      channels: reachableChannels(m.privateUser, channels),
    },
  }))

  // Show the email as someone who'll actually get it would; none if nobody
  // in this audience gets email.
  const emailExample = matches.find((m) => m.user.channels.email)
  const reach = countReach(matches)
  const audienceKey = getAudienceKey(matches)
  const result = {
    recipients: matches.length,
    reach,
    audienceKey,
    sample: matches.slice(0, SAMPLE_SIZE).map((m) => m.user),
    emailPreview: emailExample
      ? emailPreview(emailExample, message, url)
      : null,
  }

  if (mode === 'preview') return { ...result, history: await getHistory(pg) }

  const { alertId, expectedRecipients, expectedAudienceKey } = props
  if (!alertId) throw new APIError(400, 'Missing alertId.')
  if (expectedRecipients !== matches.length)
    throw new APIError(
      409,
      `${matches.length} people match now, not the ${expectedRecipients} previewed. Check the preview and send again.`
    )
  // Same count but different people or channels than the preview showed.
  if (expectedAudienceKey !== audienceKey)
    throw new APIError(
      409,
      'Who this reaches has changed since the preview. Check the preview and send again.'
    )
  if (matches.length === 0) throw new APIError(400, 'No one matches.')
  if (reach.notification + reach.push + reach.email === 0)
    throw new APIError(
      400,
      'No one in this audience gets any of the selected channels.'
    )

  // Claim the send. The lock makes the checks and the insert one step, so
  // sends pressed at the same moment (two tabs, two admins) can't both pass.
  // Each refusal carries a reason the page acts on. Filters are sets, so
  // they're stored sorted: the same chips picked in another order are the
  // same alert.
  const content = [
    JSON.stringify(sortedAudience(audience)),
    JSON.stringify(message),
    JSON.stringify(channels),
  ]
  await pg.tx(async (tx) => {
    // Returns one (void) row, so one() rather than none().
    await tx.one(`select pg_advisory_xact_lock(hashtext('job_alert_sends'))`)
    // This id was used before: by this same alert (an earlier press whose
    // response was lost), or by one that has since been edited.
    const existing = await tx.oneOrNone<
      PriorSend & { same: boolean; delivered_nothing: boolean }
    >(
      `select (audience = $2::jsonb and message = $3::jsonb
               and channels = $4::jsonb) as same,
              (${DELIVERED_NOTHING_SQL}) as delivered_nothing,
              ${PRIOR_SEND_COLUMNS}
       from job_alert_sends where id = $1`,
      [alertId, ...content]
    )
    // It went out but reached nobody: let the page retry under a new id.
    if (existing?.same && existing.delivered_nothing)
      throw new APIError(
        409,
        'That send reached nobody. Press Send again to retry.',
        { reason: 'not_delivered' }
      )
    if (existing?.same) refusePriorSend(existing)
    if (existing)
      throw new APIError(
        409,
        'That send was for an earlier version of this alert. Press Send again.',
        { reason: 'id_reused' }
      )
    // The same alert sent recently under another id, e.g. after a reload
    // that followed a lost response.
    // Compare the visible wording so an emphasis-only edit cannot resend it.
    // Keep the original formatted message in the send record.
    const recent = await tx.manyOrNone<
      PriorSend & { message: JobAlertMessage }
    >(
      `select ${PRIOR_SEND_COLUMNS}, message
       from job_alert_sends
       where audience = $1::jsonb
         and message @> ($2::jsonb - 'body' - 'emailBody')
         and channels = $3::jsonb
         and created_time > now() - interval '24 hours'
         and not (${DELIVERED_NOTHING_SQL})
       order by created_time desc`,
      content
    )
    const wording = plainJobAlertMessage(message)
    const duplicate = recent.find((r) =>
      isEqual(plainJobAlertMessage(r.message), wording)
    )
    if (duplicate) refusePriorSend(duplicate)
    // One send at a time: a send whose request timed out on the page may
    // still be going out, and sending another now could reach the same
    // people twice.
    const inProgress = await tx.oneOrNone(
      `select id from job_alert_sends
       where finished_time is null
         and created_time > now() - interval '30 minutes'
       limit 1`
    )
    if (inProgress)
      throw new APIError(
        409,
        'Another job alert is still sending. Check Recent sends and try again when it has finished.',
        { reason: 'still_sending' }
      )
    await tx.none(
      `insert into job_alert_sends
         (id, created_by, audience, message, channels, recipient_count)
       values ($1, $2, $3, $4, $5, $6)`,
      [alertId, auth.uid, ...content, matches.length]
    )
  })

  log(`Sending job alert ${alertId} to ${matches.length} people`, {
    alertId,
    channels,
  })
  let sent: Awaited<ReturnType<typeof sendJobAlert>> | undefined
  try {
    sent = await sendJobAlert(pg, matches, message, url, alertId)
  } finally {
    // Close the record even if sending threw partway, so it shows as finished
    // (with no counts) rather than in progress. Its id stays claimed, so it
    // can't be sent again.
    await pg.none(
      `update job_alert_sends
       set sent_counts = $2, finished_time = now()
       where id = $1`,
      [alertId, sent ? JSON.stringify(sent) : null]
    )
  }

  return { ...result, sent, history: await getHistory(pg) }
}

// Registered job seekers (open to contact) matching the audience, most
// recently registered first. Deleted and banned accounts are left out.
export async function getMatches(
  pg: SupabaseDirectClient,
  params: { audience: JobAlertAudience } | { onlyUserId: string }
): Promise<JobAlertMatch[]> {
  const rows = await pg.manyOrNone<{
    private_user: PrivateUser
    id: string
    username: string
    name: string
    skills: string[] | null
    interests: string[] | null
    region: string | null
  }>(
    'onlyUserId' in params
      ? `select pu.data as private_user, u.id, u.username, u.name,
           i.skills, i.interests, i.region
         from users u
         join private_users pu on pu.id = u.id
         left join job_seeker_interest i on i.user_id = u.id
         where u.id = $1`
      : `select pu.data as private_user, u.id, u.username, u.name,
           i.skills, i.interests, i.region
         from job_seeker_interest i
         join users u on u.id = i.user_id
         join private_users pu on pu.id = i.user_id
         where i.open_to_contact
           and coalesce((u.data->>'userDeleted')::boolean, false) = false
           and coalesce((u.data->>'isBannedFromPosting')::boolean, false) = false
           and not exists (
             select 1 from user_bans b
             where b.user_id = i.user_id
               and b.ban_type <> 'modAlert'
               and b.ended_at is null
               and (b.end_time is null or b.end_time > now())
           )
           and (cardinality($1::text[]) = 0 or i.skills && $1::text[])
           and (cardinality($2::text[]) = 0 or i.interests && $2::text[])
           and (
             not $6
             or i.region = any($3::text[])
             or ($4 and i.region is null)
           )
           and not exists (
             select 1 from job_board_applications a
             where a.user_id = i.user_id and a.employer = any($5::text[])
           )
         order by i.updated_time desc, i.user_id`,
    'onlyUserId' in params
      ? [params.onlyUserId]
      : [
          params.audience.skills,
          params.audience.interests,
          params.audience.regions.filter((r) => r !== JOB_ALERT_NO_REGION),
          params.audience.regions.includes(JOB_ALERT_NO_REGION),
          params.audience.excludeAppliedTo,
          params.audience.regions.length > 0,
        ]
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
      channels: { notification: false, push: false, email: false },
    },
  }))
}

// The selected channels this person would get the alert on: their
// job_alerts preference (and opt-out-of-all) allows it, and they have a
// push token or an email address for those channels.
export function reachableChannels(
  privateUser: PrivateUser,
  channels: JobAlertChannels
): JobAlertChannels {
  const { sendToBrowser, sendToEmail } = getNotificationDestinationsForUser(
    privateUser,
    REASON
  )
  return {
    notification: channels.notification && sendToBrowser,
    push: channels.push && canPush(privateUser),
    email: channels.email && sendToEmail && !!privateUser.email,
  }
}

// The same rule the push sender (createPushNotifications) applies: their
// job_alerts push setting allows it and they have a valid Expo token.
function canPush(privateUser: PrivateUser) {
  const { sendToMobile } = getNotificationDestinationsForUser(
    privateUser,
    REASON
  )
  return (
    sendToMobile &&
    !!privateUser.pushToken &&
    Expo.isExpoPushToken(privateUser.pushToken)
  )
}

type PriorSend = {
  finished: boolean
  recent: boolean
  sent_at: string
  sent_time: number | string
  sent_counts: JobAlertChannelCounts | null
}

const PRIOR_SEND_COLUMNS = `finished_time is not null as finished,
  created_time > now() - interval '30 minutes' as recent,
  to_char(created_time at time zone 'UTC', 'DD Mon HH24:MI "UTC"') as sent_at,
  (extract(epoch from created_time) * 1000)::bigint as sent_time,
  sent_counts`

// A finished send that delivered nothing on any channel. Such a send doesn't
// block sending the same alert again.
const DELIVERED_NOTHING_SQL = `finished_time is not null
  and sent_counts is not null
  and sent_counts->>'uncertain' is not distinct from 'false'
  and coalesce((sent_counts->>'notification')::int, 0)
    + coalesce((sent_counts->>'push')::int, 0)
    + coalesce((sent_counts->>'email')::int, 0) = 0`

// Refuses a send because the same alert was claimed before: it went out, is
// still going out, or started and never finished (some people may have it).
function refusePriorSend(prior: PriorSend): never {
  const counts = prior.sent_counts
  const delivered = counts
    ? counts.notification + counts.push + counts.email
    : 0
  if (prior.finished && counts && delivered > 0)
    throw new APIError(
      409,
      `This alert was already sent (${prior.sent_at}). Change it to send another.`,
      { reason: 'already_sent', sentTime: Number(prior.sent_time) }
    )
  if (prior.finished && counts)
    throw new APIError(
      409,
      `An earlier send of this alert (${prior.sent_at}) couldn't confirm any deliveries, so some people may have it. Check Recent sends, then change the alert to send it again.`,
      { reason: 'unfinished' }
    )
  if (!prior.finished && prior.recent)
    throw new APIError(
      409,
      `This alert is still sending (started ${prior.sent_at}). Check Recent sends.`,
      { reason: 'still_sending' }
    )
  // Never finished, or finished without counts after an error: unknown.
  throw new APIError(
    409,
    `An earlier send of this alert (started ${prior.sent_at}) didn't finish, so some people may have it. Check Recent sends, then change the alert to send it again.`,
    { reason: 'unfinished' }
  )
}

// Filters are sets: sorted, with repeats removed.
function sortedAudience(audience: JobAlertAudience): JobAlertAudience {
  const set = <T extends string>(values: T[]) => [...new Set(values)].sort()
  return {
    skills: set(audience.skills),
    interests: set(audience.interests),
    regions: set(audience.regions),
    excludeAppliedTo: set(audience.excludeAppliedTo),
  }
}

// Who the alert reaches and on which channels, as a short hash. The page
// sends back the key it previewed, so a send can't reach different people
// than the preview showed, even when the count is the same.
function getAudienceKey(matches: JobAlertMatch[]) {
  const entries = matches
    .map(
      (m) =>
        `${m.user.userId}:${+m.user.channels.notification}${+m.user.channels
          .push}${+m.user.channels.email}`
    )
    .sort()
  return createHash('sha256')
    .update(entries.join(','))
    .digest('hex')
    .slice(0, 32)
}

function countReach(matches: JobAlertMatch[]): JobAlertChannelCounts {
  return {
    notification: matches.filter((m) => m.user.channels.notification).length,
    push: matches.filter((m) => m.user.channels.push).length,
    email: matches.filter((m) => m.user.channels.email).length,
  }
}

export async function sendJobAlert(
  pg: SupabaseDirectClient,
  matches: JobAlertMatch[],
  message: JobAlertMessage,
  url: string,
  alertId: string
): Promise<JobAlertSentCounts> {
  // Set when some deliveries can't be confirmed either way: a failed email
  // (the mail service may have accepted it before the response was lost) or
  // a push step that threw (some pushes may have been accepted). Such a send
  // is never treated as having reached nobody, so it can't be resent.
  let uncertain = false
  const plainBody = plainJobAlertText(message.body)
  const notifications = new Map(
    matches.map((m) => [
      m.user.userId,
      buildNotification(m, message, alertId, plainBody),
    ])
  )

  // Each channel is sent on its own: a failure in one is logged and counted
  // as zero, and doesn't stop the others.
  const inApp = matches.filter((m) => m.user.channels.notification)
  let notificationCount = 0
  if (inApp.length > 0) {
    try {
      await bulkInsertNotifications(
        inApp.map((m) => notifications.get(m.user.userId)!),
        pg
      )
      notificationCount = inApp.length
    } catch (error) {
      // The insert may have committed before its response was lost.
      uncertain = true
      log.error(`Job alert ${alertId}: in-app notifications failed`, {
        error: String(error),
      })
    }
  }

  // createPushNotifications checks each person's preference and push token
  // again, so a test push to someone who turned job alert pushes off is
  // skipped there. The count is pushes handed to the push service, not
  // confirmed deliveries.
  const push = matches.filter((m) => m.user.channels.push)
  let pushCount = 0
  if (push.length > 0) {
    try {
      // Pushes the push service accepted. Up to 100 go in one request; if a
      // later batch throws, this records zero for the whole channel.
      pushCount = await createPushNotifications(
        push.map((m) => [
          m.privateUser,
          // The mobile tap handler needs the destination. Keep the extra
          // formatted inbox body out of the size-limited Expo payload.
          { ...notifications.get(m.user.userId)!, data: undefined },
          message.title,
          plainBody,
        ]),
        { throwOnFailure: true }
      )
    } catch (error) {
      uncertain = true
      log.error(`Job alert ${alertId}: push notifications failed`, {
        error: String(error),
      })
    }
  }

  const email = matches.filter((m) => m.user.channels.email)
  let failedEmails = 0
  for (let i = 0; i < email.length; i += EMAIL_CONCURRENCY) {
    const results = await Promise.all(
      email.slice(i, i + EMAIL_CONCURRENCY).map(async (m) => {
        const { to, subject, text, html } = emailPreview(m, message, url)
        // With a signed link, mail clients can offer one-click unsubscribe
        // (RFC 8058; the unsubscribe endpoint accepts the POST).
        const unsubscribeUrl = getUnsubscribeUrl(m.user.userId, REASON)
        const headers = unsubscribeUrl.startsWith(getApiUrl('unsubscribe'))
          ? {
              'h:List-Unsubscribe': `<${unsubscribeUrl}>`,
              'h:List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            }
          : undefined
        try {
          const result = await sendTextEmail(to, subject, text, {
            ...headers,
            html,
            'o:tracking-clicks': 'no',
          })
          return result != null
        } catch (error) {
          log.error(`Job alert ${alertId}: email failed`, {
            userId: m.user.userId,
            error: String(error),
          })
          return false
        }
      })
    )
    failedEmails += results.filter((ok) => !ok).length
  }
  if (failedEmails > 0) uncertain = true

  return {
    notification: notificationCount,
    push: pushCount,
    email: email.length - failedEmails,
    failedEmails,
    uncertain,
  }
}

function buildNotification(
  match: JobAlertMatch,
  message: JobAlertMessage,
  alertId: string,
  plainBody: string
): Notification {
  return {
    id: nanoid(6),
    userId: match.user.userId,
    reason: REASON,
    createdTime: Date.now(),
    isSeen: false,
    sourceId: alertId,
    sourceType: 'admin_message',
    sourceUpdateType: 'created',
    sourceUserName: MANIFOLD_USER_NAME,
    sourceUserUsername: MANIFOLD_USER_USERNAME,
    sourceUserAvatarUrl: MANIFOLD_AVATAR_URL,
    sourceTitle: message.title,
    sourceText: plainBody,
    ...(plainBody !== message.body && {
      data: { formattedBody: message.body },
    }),
    sourceSlug: message.path,
  }
}

function emailPreview(
  match: JobAlertMatch,
  message: JobAlertMessage,
  url: string
) {
  const firstName = (match.user.name ?? '').trim().split(/\s+/)[0] ?? ''
  return {
    to: match.privateUser.email ?? '',
    subject: message.emailSubject,
    ...jobAlertEmail({
      firstName,
      body: message.emailBody,
      url,
      preferencesUrl: `https://${DOMAIN}/jobs#job-interest`,
      unsubscribeUrl: getUnsubscribeUrl(match.user.userId, REASON),
    }),
  }
}

// Recent sends. Empty, rather than an error, until the job_alert_sends
// migration is applied, so previews and tests still work; sending needs it.
// Unfinished or unconfirmed sends from the last day come first, so one that a
// refusal points to ("Check Recent sends") is listed.
export async function getHistory(
  pg: SupabaseDirectClient
): Promise<JobAlertSend[]> {
  return await pg
    .map(
      `select id, created_time, message->>'title' as title, recipient_count,
       sent_counts, finished_time is not null as finished,
       (finished_time is null
        and created_time > now() - interval '30 minutes') as in_progress
     from job_alert_sends
     order by (created_time > now() - interval '24 hours'
               and (finished_time is null
                    or sent_counts is null
                    or sent_counts->>'uncertain' is distinct from 'false')) desc,
              created_time desc
     limit 10`,
      [],
      (r: {
        id: string
        created_time: string
        title: string
        recipient_count: number
        sent_counts: JobAlertSend['sent']
        finished: boolean
        in_progress: boolean
      }) => ({
        id: r.id,
        createdTime: new Date(r.created_time).getTime(),
        title: r.title,
        recipients: r.recipient_count,
        sent: r.sent_counts,
        finished: r.finished,
        inProgress: r.in_progress,
      })
    )
    .catch((e) => {
      log.warn('Could not read job_alert_sends', { error: String(e) })
      return []
    })
}
