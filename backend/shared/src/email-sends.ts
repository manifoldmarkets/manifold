import { log } from './monitoring/log'
import { SupabaseDirectClient } from './supabase/init'

// Records who was picked for an email, which version they got and what
// happened (migration 2026123001_email_sends.sql). Recording never stops an
// email: a failure here is logged and the caller is told.

export type EmailOutcome = 'sent' | 'skipped' | 'failed'
export type EmailPick = { userId: string; version: string; test?: string }

/** The day in Los Angeles, where the email jobs' schedule runs. */
export const getEmailSendDate = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)

const tryToRecord = async (what: string, record: () => Promise<unknown>) => {
  try {
    await record()
    return true
  } catch (error) {
    log.warn(
      `[email-sends] couldn't record ${what}: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
    return false
  }
}

/**
 * Call before choosing what goes in the email, so people who end up without
 * one are counted too. Someone picked again on the same day, because nothing
 * reached them yet, is recorded with what they are about to get. Resolves to
 * whether it was recorded.
 */
export const recordEmailPicks = async (
  pg: SupabaseDirectClient,
  email: string,
  sendDate: string,
  picks: EmailPick[]
) => {
  if (picks.length === 0) return true
  return await tryToRecord('who was picked', () =>
    pg.none(
      `insert into email_sends (email, send_date, user_id, test, version)
       select $1, $2::date, p.user_id, p.test, p.version
       from unnest($3::text[], $4::text[], $5::text[])
         as p(user_id, test, version)
       on conflict (email, send_date, user_id) do update
       set test = excluded.test, version = excluded.version
       where email_sends.status <> 'sent'`,
      [
        email,
        sendDate,
        picks.map((p) => p.userId),
        picks.map((p) => p.test ?? null),
        picks.map((p) => p.version),
      ]
    )
  )
}

/** Someone who was sent the email stays sent, whatever a later try says. */
export const recordEmailOutcomes = async (
  pg: SupabaseDirectClient,
  email: string,
  sendDate: string,
  outcomes: { userId: string; outcome: EmailOutcome }[]
) => {
  if (outcomes.length === 0) return true
  return await tryToRecord('what was sent', () =>
    pg.none(
      `update email_sends s
       set status = o.outcome,
           sent_time = case when o.outcome = 'sent' then now() end
       from unnest($3::text[], $4::text[]) as o(user_id, outcome)
       where s.email = $1 and s.send_date = $2::date
         and s.user_id = o.user_id and s.status <> 'sent'`,
      [
        email,
        sendDate,
        outcomes.map((o) => o.userId),
        outcomes.map((o) => o.outcome),
      ]
    )
  )
}
