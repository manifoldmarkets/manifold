// Daily at 20:30 UTC on the main scheduler: the ops digest of the last day's
// ERROR lines and digest WARNINGs (see shared/ops-digest.ts), emailed on
// prod and logged on dev. It covers the 24 whole hours before this one, so
// consecutive digests neither overlap nor leave a gap, and every process has
// flushed those hours by the time it runs.

import { DAY_MS, HOUR_MS } from 'common/util/time'
import {
  buildOpsDigest,
  isMissingTable,
  OPS_DIGEST_EMAIL,
  pruneOpsLogCounts,
  readOpsLogCounts,
} from 'shared/ops-digest'
import { sendTextEmail } from 'shared/send-email'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { isProd, log } from 'shared/utils'

export async function sendOpsDigest() {
  const pg = createSupabaseDirectClient()
  const end = Math.floor(Date.now() / HOUR_MS) * HOUR_MS
  const start = end - DAY_MS
  let rows
  try {
    rows = await readOpsLogCounts(pg, start, end)
  } catch (error) {
    if (!isMissingTable(error)) throw error
    log.warn(
      '[ops-digest] no digest: ops_log_counts is missing; run migration 2026120601_ops_log_counts.sql'
    )
    return
  }
  const { subject, text } = buildOpsDigest(rows, { start, end })
  if (isProd()) {
    // sendTextEmail returns null when Mailgun refuses it: fail the run (the
    // job-crash alert), and keep the rows.
    const sent = await sendTextEmail(OPS_DIGEST_EMAIL, subject, text)
    if (sent == null) throw new Error(`[ops-digest] not sent: ${subject}`)
  } else {
    log.info(`[ops-digest] not emailed on dev: ${subject}\n\n${text}`)
  }
  await pruneOpsLogCounts(pg)
}
