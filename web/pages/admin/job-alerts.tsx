import { BriefcaseIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { APIError } from 'common/api/utils'
import {
  JOB_ALERT_NO_REGION,
  JobAlertAudience,
  JobAlertChannels,
  JobAlertMessage,
  JobAlertResult,
  plainJobAlertMessage,
  plainJobAlertText,
  toggleJobAlertBold,
} from 'common/job-alerts'
import {
  JOB_EMPLOYERS,
  JOB_INTEREST_LABELS,
  JOB_INTERESTS,
  JOB_REGION_LABELS,
  JOB_REGIONS,
  JOB_SKILL_LABELS,
  JOB_SKILLS,
} from 'common/job-seeker'
import { nanoid } from 'common/util/random'
import Link from 'next/link'
import { ReactNode, useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { Button } from 'web/components/buttons/button'
import { ConfirmationButton } from 'web/components/buttons/confirmation-button'
import { Col } from 'web/components/layout/col'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { ModActionTag } from 'web/components/moderation/mod-action'
import { JobAlertText } from 'web/components/notifications/job-alert-text'
import { NoSEO } from 'web/components/NoSEO'
import { ExpandingInput } from 'web/components/widgets/expanding-input'
import { Input } from 'web/components/widgets/input'
import ShortToggle from 'web/components/widgets/short-toggle'
import { Title } from 'web/components/widgets/title'
import { useAdmin } from 'web/hooks/use-admin'
import { useRedirectIfSignedOut } from 'web/hooks/use-redirect-if-signed-out'
import { api } from 'web/lib/api/api'

// Sends a job alert (notification, push, email) to the people who registered
// interest on /jobs, after filtering and previewing who gets it and what it
// says. Backend: backend/api/src/admin-job-alert.ts.

const EMPLOYER_NAMES: Record<(typeof JOB_EMPLOYERS)[number], string> = {
  upstart: 'Upstart',
  mnx: 'MNX',
}

const REGION_LABELS: Record<string, string> = {
  ...JOB_REGION_LABELS,
  [JOB_ALERT_NO_REGION]: 'No region given',
}

// A starting point to edit. Anything that names an employer or describes a
// role needs that employer's approval before it goes out (e.g. Upstart SOW
// 2.3); general messages pointing to /jobs don't.
const DEFAULT_MESSAGE: JobAlertMessage = {
  title: 'New roles on the Manifold job board',
  body: 'See who’s hiring and apply directly on the job board.',
  path: '/jobs',
  emailSubject: 'New roles on the Manifold job board',
  emailBody:
    'There are new roles on the Manifold job board. See who’s hiring and apply directly through the board.',
}

const EMPTY_AUDIENCE: JobAlertAudience = {
  skills: [],
  interests: [],
  regions: [],
  excludeAppliedTo: [],
}

const ALL_CHANNELS: JobAlertChannels = {
  notification: true,
  push: true,
  email: true,
}

export default function JobAlertsPage() {
  useRedirectIfSignedOut()
  const isAdmin = useAdmin()
  if (!isAdmin) return <></>
  return (
    <Page trackPageView="admin job alerts">
      <NoSEO />
      <JobAlerts />
    </Page>
  )
}

function JobAlerts() {
  const [audience, setAudience] = useState(EMPTY_AUDIENCE)
  const [channels, setChannels] = useState(ALL_CHANNELS)
  const [message, setMessage] = useState(DEFAULT_MESSAGE)
  // One id per alert, so a double press of Send sends once. Renewed after
  // each send.
  const [alertId, setAlertId] = useState(() => nanoid(16))

  const [preview, setPreview] = useState<JobAlertResult | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [testing, setTesting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  // A send in flight: a second press of "Send now" does nothing.
  const sending = useRef(false)
  const [isSending, setIsSending] = useState(false)
  // The last alert sent from this page, so the same alert can't be sent
  // again by accident. Changing the audience, channels or text clears it.
  const [lastSent, setLastSent] = useState<{
    key: string
    time: number
  } | null>(null)

  const request = { audience, channels, message }
  const requestKey = JSON.stringify(request)
  const sendKey = JSON.stringify({
    ...request,
    message: plainJobAlertMessage(message),
  })
  const alreadySent = lastSent?.key === sendKey

  // Re-preview (debounced) whenever the filters, channels or text change.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const timer = setTimeout(() => {
      api('admin-job-alert', { ...request, mode: 'preview' })
        .then((result) => {
          if (cancelled) return
          setPreview(result)
          setPreviewError(null)
        })
        .catch((e) => {
          if (cancelled) return
          setPreviewError(errorMessage(e))
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 400)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [requestKey, refresh])

  const noChannel = !channels.notification && !channels.push && !channels.email
  const stale = loading || !!previewError || !preview
  const recipients = preview?.recipients ?? 0
  const totalReach = preview
    ? preview.reach.notification + preview.reach.push + preview.reach.email
    : 0

  const sendTest = async () => {
    setTesting(true)
    try {
      const result = await api('admin-job-alert', { ...request, mode: 'test' })
      const sent = result.sent
      if (sent && sent.notification + sent.push + sent.email === 0)
        toast.error(
          sent.uncertain
            ? 'The test may still reach you, but it couldn’t be confirmed.'
            : 'Nothing was sent to you. Check your job alert notification settings, push device and email address.'
        )
      else {
        toast.success(
          sent
            ? `Test sent to you: ${describeCounts(sent)}`
            : 'Test sent to you.'
        )
        if (sent?.failedEmails)
          toast.error("The test email couldn't be confirmed sent.")
      }
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setTesting(false)
    }
  }

  const send = async () => {
    if (sending.current) return false
    // A late click on "Send now" after this alert went out: just close.
    if (alreadySent) return true
    // The preview is refreshing (or failed) since the dialog opened: close
    // it so the new preview is checked before sending.
    if (stale || !preview) {
      toast.error('The preview changed. Check it and send again.')
      return true
    }
    sending.current = true
    setIsSending(true)
    try {
      const result = await api('admin-job-alert', {
        ...request,
        mode: 'send',
        alertId,
        expectedRecipients: recipients,
        expectedAudienceKey: preview.audienceKey,
      })
      const sent = result.sent
      const delivered = sent ? sent.notification + sent.push + sent.email : 0
      if (sent && delivered === 0) {
        // Nothing confirmed: not marked as sent. If some deliveries are
        // unconfirmed the server won't resend this alert; otherwise it can
        // be retried as is.
        toast.error(
          sent.uncertain
            ? `Nothing was confirmed delivered${
                sent.failedEmails
                  ? ` (${sent.failedEmails} emails not confirmed)`
                  : ''
              }, but some people may still get it, so this alert won't be sent again. Change it to send another.`
            : `Nothing was delivered: ${describeCounts(
                sent
              )}. Try again later.`,
          { duration: 10000 }
        )
      } else {
        toast.success(sent ? `Sent: ${describeCounts(sent)}` : 'Sent.', {
          duration: 8000,
        })
        if (sent?.failedEmails)
          toast.error(`${sent.failedEmails} emails couldn’t be confirmed sent.`)
        setLastSent({ key: sendKey, time: Date.now() })
      }
      setAlertId(nanoid(16))
      setRefresh((r) => r + 1)
      return true
    } catch (e) {
      setRefresh((r) => r + 1)
      const reason = refusalReason(e)
      // This exact alert already went out (an earlier press whose response
      // was lost, or a reload after one): treat it as sent.
      if (reason === 'already_sent') {
        toast.error(errorMessage(e))
        setLastSent({ key: sendKey, time: sentTimeOf(e) ?? Date.now() })
        setAlertId(nanoid(16))
        return true
      }
      toast.error(errorMessage(e))
      // A refusal means this id sent nothing, so the next press gets a new
      // one. After any other error the id is kept: if the request did go
      // through, pressing Send again is recognised as the same send.
      if (reason) setAlertId(nanoid(16))
      // Close the dialog on every error, so the refreshed preview is checked
      // before sending again.
      return true
    } finally {
      sending.current = false
      setIsSending(false)
    }
  }

  return (
    <Col className="gap-6 px-4 pb-16">
      <Title>
        Job alerts
        <ModActionTag admin className="ml-2 align-middle" />
      </Title>
      <p className="text-ink-600 -mt-4 text-sm">
        Message the people who registered interest on{' '}
        <Link href="/jobs" className="text-primary-600 underline">
          /jobs
        </Link>
        . Each person's job alert notification settings decide which channels
        reach them. Anything that names an employer or describes a role needs
        that employer's approval first.
      </p>

      <Section title="Who">
        <ChipFilter
          label="Skills (any)"
          options={JOB_SKILLS.map((s) => [s, JOB_SKILL_LABELS[s]])}
          selected={audience.skills}
          onChange={(skills) => setAudience({ ...audience, skills })}
        />
        <ChipFilter
          label="Interested in (any)"
          options={JOB_INTERESTS.map((s) => [s, JOB_INTEREST_LABELS[s]])}
          selected={audience.interests}
          onChange={(interests) => setAudience({ ...audience, interests })}
        />
        <ChipFilter
          label="Region (any)"
          options={[...JOB_REGIONS, JOB_ALERT_NO_REGION].map((s) => [
            s,
            REGION_LABELS[s],
          ])}
          selected={audience.regions}
          onChange={(regions) => setAudience({ ...audience, regions })}
        />
        <ChipFilter
          label="Leave out people who applied to"
          options={JOB_EMPLOYERS.map((e) => [e, EMPLOYER_NAMES[e]])}
          selected={audience.excludeAppliedTo}
          onChange={(excludeAppliedTo) =>
            setAudience({ ...audience, excludeAppliedTo })
          }
        />
        <p className="text-ink-500 text-xs">
          No filters means everyone who registered interest and is open to
          contact.
        </p>
      </Section>

      <Section title="Channels">
        <Row className="flex-wrap gap-6">
          {(
            [
              ['notification', 'In-app notification'],
              ['push', 'Push notification'],
              ['email', 'Email'],
            ] as const
          ).map(([key, label]) => (
            <Row key={key} className="items-center gap-2 text-sm">
              <ShortToggle
                on={channels[key]}
                setOn={(on) => setChannels({ ...channels, [key]: on })}
                ariaLabel={label}
              />
              {label}
            </Row>
          ))}
        </Row>
      </Section>

      <Section title="Message">
        <Field label="Title (notification and push)">
          <Input
            className="w-full"
            value={message.title}
            maxLength={120}
            onChange={(e) => setMessage({ ...message, title: e.target.value })}
          />
        </Field>
        <MessageBodyField
          id="notification-body"
          label="Text (notification and push)"
          value={message.body}
          maxLength={400}
          rows={2}
          onChange={(body) => setMessage({ ...message, body })}
        />
        <Field label="Links to (a Manifold path)">
          <Input
            className="w-full"
            value={message.path}
            maxLength={200}
            onChange={(e) => setMessage({ ...message, path: e.target.value })}
          />
        </Field>
        <Field label="Email subject">
          <Input
            className="w-full"
            value={message.emailSubject}
            maxLength={150}
            onChange={(e) =>
              setMessage({ ...message, emailSubject: e.target.value })
            }
          />
        </Field>
        <MessageBodyField
          id="email-body"
          label="Email text (the greeting, link and footer are added)"
          value={message.emailBody}
          maxLength={5000}
          rows={4}
          onChange={(emailBody) => setMessage({ ...message, emailBody })}
        />
      </Section>

      <Section
        title={
          previewError
            ? 'Preview'
            : preview
            ? `Preview: ${recipients} ${recipients === 1 ? 'person' : 'people'}`
            : 'Preview'
        }
        aside={
          loading ? (
            <span className="text-ink-500 text-xs">Updating…</span>
          ) : undefined
        }
      >
        {previewError ? (
          <p className="text-scarlet-600 text-sm">{previewError}</p>
        ) : preview ? (
          <>
            <p className="text-ink-700 text-sm">
              Reaches {describeReach(preview, channels)}.
            </p>
            <Row className="flex-wrap gap-4">
              {channels.notification && (
                <PreviewCard label="Notification">
                  <Row className="items-start gap-3">
                    <BriefcaseIcon className="text-primary-500 h-8 w-8 shrink-0" />
                    <span className="text-sm">
                      <JobAlertText
                        title={message.title.trim()}
                        text={message.body.trim()}
                        formatted
                      />
                    </span>
                  </Row>
                </PreviewCard>
              )}
              {channels.push && (
                <PreviewCard label="Push">
                  <div className="text-sm font-semibold">{message.title}</div>
                  <div className="text-ink-700 whitespace-pre-wrap text-sm">
                    {plainJobAlertText(message.body.trim())}
                  </div>
                </PreviewCard>
              )}
            </Row>
            {channels.email && !preview.emailPreview && (
              <p className="text-ink-600 text-sm">
                No one in this audience gets email. Send a test to see it.
              </p>
            )}
            {channels.email && preview.emailPreview && (
              <PreviewCard label="Email" className="w-full">
                <div className="text-ink-600 text-xs">
                  To: {preview.emailPreview.to || '(no email address)'}
                </div>
                <div className="mb-2 text-sm font-semibold">
                  {preview.emailPreview.subject}
                </div>
                {preview.emailPreview.html ? (
                  <iframe
                    title="Job alert email preview"
                    className="h-80 w-full rounded bg-white"
                    sandbox=""
                    srcDoc={
                      '<base target="_blank">' + preview.emailPreview.html
                    }
                  />
                ) : (
                  <pre className="text-ink-800 whitespace-pre-wrap break-words font-sans text-sm">
                    {preview.emailPreview.text}
                  </pre>
                )}
              </PreviewCard>
            )}
            <RecipientTable preview={preview} />
          </>
        ) : (
          <p className="text-ink-500 text-sm">Loading…</p>
        )}
      </Section>

      <Row className="flex-wrap items-center gap-3">
        <Button
          color="gray-outline"
          loading={testing}
          disabled={noChannel || !!previewError}
          onClick={sendTest}
        >
          Send test to me
        </Button>
        <ConfirmationButton
          openModalBtn={{
            label: `Send to ${recipients} ${
              recipients === 1 ? 'person' : 'people'
            }`,
            color: 'indigo',
            disabled:
              stale ||
              noChannel ||
              recipients === 0 ||
              totalReach === 0 ||
              alreadySent,
          }}
          submitBtn={{
            label: 'Send now',
            color: 'indigo',
            isSubmitting: isSending,
          }}
          onSubmitWithSuccess={send}
        >
          <Col className="gap-2">
            <p className="font-semibold">
              Send this job alert to {recipients}{' '}
              {recipients === 1 ? 'person' : 'people'}?
            </p>
            {preview && (
              <p className="text-ink-700 text-sm">
                It reaches {describeReach(preview, channels)}. This can't be
                undone.
              </p>
            )}
          </Col>
        </ConfirmationButton>
        {alreadySent && lastSent && (
          <span className="text-ink-600 text-sm">
            Sent {new Date(lastSent.time).toLocaleString()}. Change the
            audience, channels or text to send another.
          </span>
        )}
      </Row>

      {preview && preview.history.length > 0 && (
        <Section title="Recent sends">
          <table className="w-full text-left text-sm">
            <thead className="text-ink-500 text-xs">
              <tr>
                <th className="py-1 pr-4">When</th>
                <th className="py-1 pr-4">Title</th>
                <th className="py-1 pr-4">Matched</th>
                <th className="py-1">Sent</th>
              </tr>
            </thead>
            <tbody>
              {preview.history.map((h) => (
                <tr key={h.id} className="border-ink-200 border-t">
                  <td className="py-1 pr-4">
                    {new Date(h.createdTime).toLocaleString()}
                  </td>
                  <td className="py-1 pr-4">{h.title}</td>
                  <td className="py-1 pr-4">{h.recipients}</td>
                  <td className="py-1">
                    {h.sent
                      ? describeCounts(h.sent) +
                        (h.sent.failedEmails
                          ? `, ${h.sent.failedEmails} emails not confirmed`
                          : '') +
                        (h.sent.uncertain ? ' (some unconfirmed)' : '')
                      : h.finished
                      ? 'Delivery unknown: some people may have it'
                      : h.inProgress
                      ? 'Sending…'
                      : 'Did not finish'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
    </Col>
  )
}

function RecipientTable(props: { preview: JobAlertResult }) {
  const { preview } = props
  if (preview.sample.length === 0)
    return <p className="text-ink-500 text-sm">No one matches.</p>
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-ink-500 text-xs">
          <tr>
            <th className="py-1 pr-4">User</th>
            <th className="py-1 pr-4">Skills</th>
            <th className="py-1 pr-4">Interested in</th>
            <th className="py-1 pr-4">Region</th>
            <th className="py-1">Gets</th>
          </tr>
        </thead>
        <tbody>
          {preview.sample.map((r) => (
            <tr key={r.userId} className="border-ink-200 border-t align-top">
              <td className="py-1 pr-4">
                <Link
                  href={`/${r.username}`}
                  className="text-primary-600 hover:underline"
                >
                  @{r.username}
                </Link>
              </td>
              <td className="py-1 pr-4">
                {r.skills
                  .map(
                    (s) =>
                      JOB_SKILL_LABELS[s as keyof typeof JOB_SKILL_LABELS] ?? s
                  )
                  .join(', ')}
              </td>
              <td className="py-1 pr-4">
                {r.interests
                  .map(
                    (s) =>
                      JOB_INTEREST_LABELS[
                        s as keyof typeof JOB_INTEREST_LABELS
                      ] ?? s
                  )
                  .join(', ')}
              </td>
              <td className="py-1 pr-4">
                {r.region ? REGION_LABELS[r.region] ?? r.region : '—'}
              </td>
              <td className="whitespace-nowrap py-1">
                {[
                  r.channels.notification && 'notif',
                  r.channels.push && 'push',
                  r.channels.email && 'email',
                ]
                  .filter(Boolean)
                  .join(' · ') || 'nothing'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {preview.recipients > preview.sample.length && (
        <p className="text-ink-500 mt-2 text-xs">
          Showing {preview.sample.length} of {preview.recipients}.
        </p>
      )}
    </div>
  )
}

function ChipFilter<T extends string>(props: {
  label: string
  options: [T, string][]
  selected: T[]
  onChange: (selected: T[]) => void
}) {
  const { label, options, selected, onChange } = props
  return (
    <Col className="gap-1.5">
      <span className="text-ink-600 text-xs font-medium">{label}</span>
      <Row className="flex-wrap gap-1.5">
        {options.map(([value, text]) => {
          const on = selected.includes(value)
          return (
            <button
              key={value}
              type="button"
              aria-pressed={on}
              onClick={() =>
                onChange(
                  on
                    ? selected.filter((v) => v !== value)
                    : [...selected, value]
                )
              }
              className={clsx(
                'rounded-full border px-2.5 py-0.5 text-xs transition-colors',
                on
                  ? 'border-primary-500 bg-primary-100 text-primary-800 dark:bg-primary-900/40 dark:text-primary-200'
                  : 'border-ink-300 text-ink-700 hover:bg-ink-100'
              )}
            >
              {text}
            </button>
          )
        })}
      </Row>
    </Col>
  )
}

function Section(props: {
  title: string
  aside?: ReactNode
  children: ReactNode
}) {
  const { title, aside, children } = props
  return (
    <Col className="border-ink-200 bg-canvas-0 gap-4 rounded-lg border p-4">
      <Row className="items-center justify-between">
        <h2 className="text-ink-900 text-base font-semibold">{title}</h2>
        {aside}
      </Row>
      {children}
    </Col>
  )
}

function MessageBodyField(props: {
  id: string
  label: string
  value: string
  rows: number
  maxLength: number
  onChange: (text: string) => void
}) {
  const { id, label, value, rows, maxLength, onChange } = props
  const toggleBold = () => {
    const input = document.getElementById(id)
    if (!(input instanceof HTMLTextAreaElement)) return
    const next = toggleJobAlertBold(
      value,
      input.selectionStart,
      input.selectionEnd
    )
    if (next.value.length > maxLength) {
      toast.error(`Formatting must fit within ${maxLength} characters.`)
      return
    }
    onChange(next.value)
    input.focus()
    requestAnimationFrame(() => {
      input.setSelectionRange(next.start, next.end)
    })
  }
  return (
    <Col className="gap-1">
      <Row className="items-center justify-between gap-2">
        <label htmlFor={id} className="text-ink-600 text-xs font-medium">
          {label}
        </label>
        <button
          type="button"
          aria-controls={id}
          title="Bold (Ctrl+B or ⌘B)"
          className="border-ink-300 hover:bg-ink-100 rounded border px-2 py-0.5 text-sm font-bold"
          onMouseDown={(e) => e.preventDefault()}
          onClick={toggleBold}
        >
          Bold
        </button>
      </Row>
      <ExpandingInput
        id={id}
        value={value}
        maxLength={maxLength}
        rows={rows}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
            e.preventDefault()
            toggleBold()
          }
        }}
      />
    </Col>
  )
}

function Field(props: { label: string; children: ReactNode }) {
  return (
    <Col className="gap-1">
      <span className="text-ink-600 text-xs font-medium">{props.label}</span>
      {props.children}
    </Col>
  )
}

function PreviewCard(props: {
  label: string
  className?: string
  children: ReactNode
}) {
  const { label, className, children } = props
  return (
    <Col
      className={clsx(
        'border-ink-200 bg-canvas-50 min-w-[16rem] max-w-md gap-1 rounded-md border p-3',
        className && 'max-w-none',
        className
      )}
    >
      <span className="text-ink-500 text-[10px] font-semibold uppercase tracking-wide">
        {label}
      </span>
      {children}
    </Col>
  )
}

function describeReach(preview: JobAlertResult, channels: JobAlertChannels) {
  const parts = [
    channels.notification && `${preview.reach.notification} by notification`,
    channels.push && `${preview.reach.push} by push`,
    channels.email && `${preview.reach.email} by email`,
  ].filter(Boolean)
  return parts.length ? parts.join(', ') : 'no one (no channel selected)'
}

function describeCounts(c: {
  notification: number
  push: number
  email: number
}) {
  return `${c.notification} notifications, ${c.push} pushes, ${c.email} emails`
}

// Why the server refused a send without sending anything ('already_sent',
// 'id_reused', 'still_sending', 'unfinished', 'not_delivered'), from the error's details. Undefined for
// other errors, including ones where the send may have gone through.
function refusalReason(e: unknown): string | undefined {
  if (!(e instanceof APIError) || e.code !== 409) return undefined
  const details = e.details
  if (details && typeof details === 'object' && 'reason' in details)
    return String(details.reason)
  // The stale-audience refusals carry no reason but also sent nothing.
  return 'refused'
}

// When an "already sent" alert actually went out, from the error's details.
function sentTimeOf(e: unknown): number | undefined {
  if (!(e instanceof APIError)) return undefined
  const details = e.details
  if (details && typeof details === 'object' && 'sentTime' in details) {
    const time = Number(details.sentTime)
    return Number.isFinite(time) ? time : undefined
  }
  return undefined
}

// The API's message, plus the first validation issue when there is one
// (e.g. "Use a Manifold path such as /jobs").
function errorMessage(e: unknown) {
  if (e instanceof APIError) {
    const issue = Array.isArray(e.details) ? e.details[0] : undefined
    const detail =
      issue && typeof issue === 'object' && 'error' in issue
        ? String(issue.error)
        : ''
    return detail ? `${e.message} ${detail}` : e.message
  }
  if (e instanceof Error) return e.message
  return String(e)
}
