import { escape } from 'lodash'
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
    // Both bodies accept **bold**. The email adds a greeting, link and footer.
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
  emailPreview: {
    to: string
    subject: string
    text: string
    html?: string
  } | null
  // Set when something was sent.
  sent?: JobAlertSentCounts
  // Recent sends, newest first.
  history: JobAlertSend[]
}

// Only paired ** delimiters have meaning. Everything else is literal text.
export function jobAlertTextParts(body: string) {
  return body.split(/\*\*([\s\S]+?)\*\*/g).map((text, i) => ({
    text,
    bold: i % 2 === 1,
  }))
}

export function plainJobAlertText(body: string) {
  return jobAlertTextParts(body)
    .map((part) => part.text)
    .join('')
}

export function plainJobAlertMessage(
  message: JobAlertMessage
): JobAlertMessage {
  return {
    ...message,
    body: plainJobAlertText(message.body),
    emailBody: plainJobAlertText(message.emailBody),
  }
}

// Map a textarea selection (which includes the ** markers) onto the visible
// text, so toggling part of a bold phrase preserves the emphasis around it.
export function toggleJobAlertBold(value: string, start: number, end: number) {
  const parts = jobAlertTextParts(value)
  const before: typeof parts = []
  const selected: typeof parts = []
  const after: typeof parts = []
  let offset = 0
  for (const { text, bold } of parts) {
    const textStart = offset + (bold ? 2 : 0)
    const left = Math.max(0, Math.min(text.length, start - textStart))
    const right = Math.max(0, Math.min(text.length, end - textStart))
    if (left > 0) before.push({ text: text.slice(0, left), bold })
    if (left < right) selected.push({ text: text.slice(left, right), bold })
    if (right < text.length) after.push({ text: text.slice(right), bold })
    offset = textStart + text.length + (bold ? 2 : 0)
  }

  let result = ''
  let inBold = false
  const append = (part: (typeof parts)[number]) => {
    if (part.bold !== inBold) result += '**'
    inBold = part.bold
    result += part.text
  }
  before.forEach(append)
  const text = selected.map((part) => part.text).join('') || 'bold text'
  append({
    text,
    bold: !selected.length || selected.some((part) => !part.bold),
  })
  const selectionEnd = result.length
  after.forEach(append)
  if (inBold) result += '**'
  return { value: result, start: selectionEnd - text.length, end: selectionEnd }
}

export function jobAlertEmail(params: {
  firstName: string
  body: string
  url: string
  preferencesUrl: string
  unsubscribeUrl: string
}) {
  const { firstName, body, url, preferencesUrl, unsubscribeUrl } = params
  const greeting = `Hi ${firstName || 'there'},`
  const reason =
    "You're getting this because you registered interest in roles on the Manifold job board."
  const content = body.trim()
  const htmlBody = jobAlertTextParts(content)
    .map(({ text, bold }) => {
      const escaped = escape(text).replace(/\r\n?|\n/g, '<br>')
      return bold ? `<strong>${escaped}</strong>` : escaped
    })
    .join('')
  const text = `${greeting}

${plainJobAlertText(content)}

${url}

--
${reason}
unsubscribe: ${unsubscribeUrl}
update preferences: ${preferencesUrl}
`
  const linkLabel =
    new URL(url).pathname === '/jobs' ? 'View the job board' : 'Learn more'
  const html = `<div style="font:16px/1.5 Arial,sans-serif;color:#202124">
  <p>${escape(greeting)}</p>
  <p>${htmlBody}</p>
  <p><a href="${escape(url)}">${linkLabel}</a></p>
  <div style="border-top:1px solid #ddd;padding-top:12px;font-size:13px;color:#555">
    ${escape(reason)}<br>
    <a href="${escape(
      unsubscribeUrl
    )}">unsubscribe</a> &middot; <a href="${escape(
    preferencesUrl
  )}">update preferences</a>
  </div>
</div>`
  return { text, html }
}
