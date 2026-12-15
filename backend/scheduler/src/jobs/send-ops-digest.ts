// Daily at 20:30 UTC on the main scheduler: the ops digest of ERROR lines and
// digest WARNINGs (see shared/ops-digest.ts), emailed on prod and logged on
// dev. It covers the whole hours from where the last digest that went out
// stopped up to this one (usually the last 24; after a failed send, every
// hour since the last one that went out; for the first, every hour stored; up
// to 7 days), so digests neither overlap nor leave a gap, and every process
// has flushed those hours by the time it runs.

import { HOUR_MS } from 'common/util/time'
import { DIGEST_TAG } from 'shared/monitoring/log-counts'
import {
  buildOpsDigest,
  isMissingTable,
  OPS_DIGEST_EMAIL,
  opsDigestWindow,
  pruneOpsLogCounts,
  readOpsDigestStored,
  readOpsLogCounts,
  recordOpsDigestSent,
} from 'shared/ops-digest'
import { sendTextEmail } from 'shared/send-email'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { isProd, log } from 'shared/utils'

export async function sendOpsDigest() {
  const pg = createSupabaseDirectClient()
  const now = Date.now()
  const end = Math.floor(now / HOUR_MS) * HOUR_MS
  let rows, window
  try {
    window = opsDigestWindow(await readOpsDigestStored(pg), end)
    rows = await readOpsLogCounts(pg, window.start, end)
  } catch (error) {
    if (!isMissingTable(error)) throw error
    log.warn(
      '[ops-digest] no digest: ops_log_counts is missing; run migration 2026120601_ops_log_counts.sql'
    )
    return
  }
  const { subject, text } = buildOpsDigest(rows, { ...window, end })
  if (isProd()) {
    // sendTextEmail returns null when Mailgun refuses it: fail the run (the
    // job-crash alert), and keep the rows. Nothing is recorded, so the next
    // digest covers these hours too.
    const sent = await sendTextEmail(OPS_DIGEST_EMAIL, subject, text)
    if (sent == null) throw new Error(`[ops-digest] not sent: ${subject}`)
  } else {
    log.info(`[ops-digest] not emailed on dev: ${subject}\n\n${text}`)
  }
  try {
    await recordOpsDigestSent(pg, end, subject, now)
  } catch (error) {
    // It went out: the next digest repeats these hours. No prune until a
    // digest is recorded, so no hour's counts, and no older record, go
    // before a digest that covers them is on record.
    log.warn(
      `[ops-digest] sent, but not recorded, so the next digest repeats these hours: ${
        error instanceof Error ? error.message : String(error)
      }`,
      DIGEST_TAG
    )
    return
  }
  await pruneOpsLogCounts(pg)
}
