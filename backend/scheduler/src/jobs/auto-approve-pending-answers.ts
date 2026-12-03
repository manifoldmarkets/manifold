import { getApiUrl } from 'common/api/utils'
import { ANSWER_AUTO_APPROVE_GIVE_UP_MS } from 'common/pending-answer'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { LOCAL_DEV, log } from 'shared/utils'

// How many are handled in one run, longest overdue first. The rest wait five
// minutes for the next.
const BATCH_SIZE = 100
// One answer can take a few seconds on a big market: adding it reads every
// position in Other.
const REQUEST_TIMEOUT_MS = 30_000
// A run gives up once this many requests have gone unanswered.
const MAX_UNANSWERED_REQUESTS = 3

// Approves the pending answers (common/pending-answer.ts) whose market's
// creator gave them a wait, once it has run out with nobody reviewing them.
//
// Adding an answer is the API's work: the code is there, and so is the
// websocket server that tells open pages about it (shared/perps/
// publish-perp-quote.ts says why the scheduler can't broadcast). So this only
// finds the answers that are due and hands them, one at a time, to the API's
// internal-approve-pending-answer. That adds the answer or, where it can't be
// added as things stand, closes it and tells its submitter, so nothing is
// retried for ever.
//
// What's left for a later run is an answer the API failed on from its own
// side. It's tried again for a day (ANSWER_AUTO_APPROVE_GIVE_UP_MS); after
// that it stays pending for the creator to review by hand.
export async function autoApprovePendingAnswers() {
  const pg = createSupabaseDirectClient()
  const pendingAnswerIds = await pg.map(
    `select id from pending_answers
     where status = 'pending'
       and auto_approve_time <= now()
       and auto_approve_time > now() - $2 * interval '1 millisecond'
     order by auto_approve_time
     limit $1`,
    [BATCH_SIZE, ANSWER_AUTO_APPROVE_GIVE_UP_MS],
    (r: { id: number }) => r.id
  )
  if (pendingAnswerIds.length === 0) return

  const address = new URL(getApiUrl('internal-approve-pending-answer'))
  // A local scheduler must never have the deployed API add answers.
  if (
    LOCAL_DEV &&
    !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname)
  ) {
    log(
      `${pendingAnswerIds.length} pending answers are due, but automatic approval needs a loopback API when run locally`
    )
    return
  }
  const apiSecret = process.env.API_SECRET
  if (!apiSecret) throw new Error('Missing internal API credentials')

  log(`${pendingAnswerIds.length} pending answers due for automatic approval`)
  let unanswered = 0
  for (const pendingAnswerId of pendingAnswerIds) {
    const result = await requestApproval(address, apiSecret, pendingAnswerId)
    if ('error' in result) {
      // The API is down, or still busy with this one. Either way the answer
      // stays pending unless the API finishes it, and a later run asks again.
      // One slow answer mustn't hold up the rest, but past a few of these
      // the API isn't there to ask.
      log.error(`Pending answer ${pendingAnswerId}: no reply from the API`, {
        error: result.error,
      })
      if (++unanswered >= MAX_UNANSWERED_REQUESTS)
        throw new Error(
          `The API did not reply to ${unanswered} automatic approvals; leaving the rest for the next run`
        )
    } else if (result.ok) {
      log(`Pending answer ${pendingAnswerId}: ${result.body}`)
    } else {
      // One answer's failure is no reason to hold up the others.
      log.error(
        `Pending answer ${pendingAnswerId} was not approved: HTTP ${result.status} ${result.body}`
      )
    }
  }
}

const requestApproval = async (
  address: URL,
  apiSecret: string,
  pendingAnswerId: number
) => {
  try {
    const res = await fetch(address, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiSecret, pendingAnswerId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    return { ok: res.ok, status: res.status, body: await res.text() }
  } catch (error) {
    return { error }
  }
}
