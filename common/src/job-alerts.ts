import { z } from 'zod'
import {
  JOB_EMPLOYERS,
  JOB_INTERESTS,
  JOB_REGIONS,
  JOB_SKILLS,
} from './job-seeker'

// Job alerts: an admin message to the people who registered interest on
// /jobs (job_seeker_interest with open_to_contact), sent from
// /admin/job-alerts as an in-app notification, a push notification and an
// email. Each recipient's job_alerts notification preference decides which
// of those they actually get.

// Who an alert goes to. Every filter that's set must match; within a filter,
// any listed value matches. An empty filter matches everyone. 'none' in
// regions matches people who gave no region.
export const JOB_ALERT_NO_REGION = 'none' as const

export const jobAlertAudienceSchema = z
  .object({
    skills: z.array(z.enum(JOB_SKILLS)),
    interests: z.array(z.enum(JOB_INTERESTS)),
    regions: z.array(
      z.union([z.enum(JOB_REGIONS), z.literal(JOB_ALERT_NO_REGION)])
    ),
    // Leave out people who clicked an apply link for these employers on
    // /jobs (job_board_applications).
    excludeAppliedTo: z.array(z.enum(JOB_EMPLOYERS)),
  })
  .strict()

export type JobAlertAudience = z.infer<typeof jobAlertAudienceSchema>

export const jobAlertMessageSchema = z
  .object({
    // The notification and push title, and the notification's text.
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().min(1).max(400),
    // A page on Manifold, e.g. /jobs. The notification, push and email all
    // link to it.
    // One leading slash: "//host" would leave Manifold. No spaces, control
    // characters or backslashes.
    path: z
      .string()
      .trim()
      .max(200)
      .regex(
        /^\/(?![/\\])[^\s\\\p{Cc}]*$/u,
        'Use a Manifold path such as /jobs'
      ),
    emailSubject: z.string().trim().min(1).max(150),
    // Plain text. The greeting, the link and the unsubscribe footer are
    // added around it (jobAlertEmailText).
    emailBody: z.string().trim().min(1).max(5000),
  })
  .strict()

export type JobAlertMessage = z.infer<typeof jobAlertMessageSchema>

export const jobAlertChannelsSchema = z
  .object({
    notification: z.boolean(),
    push: z.boolean(),
    email: z.boolean(),
  })
  .strict()

export type JobAlertChannels = z.infer<typeof jobAlertChannelsSchema>

export type JobAlertChannelCounts = {
  notification: number
  push: number
  email: number
}

// What a send delivered. uncertain: some deliveries can't be confirmed
// either way (a failed email may still have been accepted, a push step
// threw), so the alert must not be resent.
export type JobAlertSentCounts = JobAlertChannelCounts & {
  failedEmails: number
  uncertain?: boolean
}

export type JobAlertRecipient = {
  userId: string
  username: string
  name: string
  skills: string[]
  interests: string[]
  region: string | null
  // The channels the alert would reach this person on, after their
  // job_alerts preference, push token and email address.
  channels: JobAlertChannels
}

export type JobAlertSend = {
  id: string
  createdTime: number
  title: string
  recipients: number
  // Older rows may lack failedEmails; null when the send didn't record counts.
  sent: (JobAlertChannelCounts & Partial<JobAlertSentCounts>) | null
  finished: boolean
  // Not finished and started in the last 30 minutes: probably still going.
  inProgress: boolean
}

export type JobAlertResult = {
  // Everyone the filters match.
  recipients: number
  // How many of them each selected channel reaches.
  reach: JobAlertChannelCounts
  // Who it reaches and on which channels, hashed. Sending requires the key
  // from the preview, so a send can't reach different people than previewed.
  audienceKey: string
  // The matches, most recently registered first (capped for the page).
  sample: JobAlertRecipient[]
  // The email as the first match who gets email (or you, for a test) would
  // get it.
  emailPreview: { to: string; subject: string; text: string } | null
  // Set when something was sent.
  sent?: JobAlertSentCounts
  // Recent sends, newest first.
  history: JobAlertSend[]
}

// The plain-text email: greeting, the admin's text, the link, and a footer
// saying why they got it and how to stop.
export function jobAlertEmailText(params: {
  firstName: string
  body: string
  url: string
  preferencesUrl: string
  unsubscribeUrl: string
}) {
  const { firstName, body, url, preferencesUrl, unsubscribeUrl } = params
  return `Hi ${firstName || 'there'},

${body.trim()}

${url}

--
You're getting this because you registered interest in roles on the Manifold job board.
Update your job preferences: ${preferencesUrl}
Stop job board emails: ${unsubscribeUrl}
`
}
