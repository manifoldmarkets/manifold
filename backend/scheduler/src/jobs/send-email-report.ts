import { buildEmailReport } from 'shared/email-report'
import { getEmailSendDate } from 'shared/email-sends'
import { isMissingTable, OPS_DIGEST_EMAIL } from 'shared/ops-digest'
import { sendTextEmail } from 'shared/send-email'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { isProd, log } from 'shared/utils'

/**
 * How the weekly trending email did (see shared/email-report.ts): the day
 * after it goes out, and again after a full week, just before the next one.
 */
export const sendEmailReport = async () => {
  let report
  try {
    report = await buildEmailReport(
      createSupabaseDirectClient(),
      getEmailSendDate()
    )
  } catch (error) {
    if (!isMissingTable(error)) throw error
    log('[email-report] no report: run the email_sends migrations first')
    return
  }
  if (!report) {
    log('[email-report] no report: nobody was picked for the last one')
    return
  }
  if (!isProd()) {
    log(`[email-report] not emailed on dev: ${report.subject}\n${report.text}`)
    return
  }
  const sent = await sendTextEmail(
    OPS_DIGEST_EMAIL,
    report.subject,
    report.text
  )
  if (sent == null)
    throw new Error(`[email-report] not sent: ${report.subject}`)
}
