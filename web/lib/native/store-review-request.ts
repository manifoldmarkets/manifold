// Ties the app shell's answer about the store review prompt to the question
// this page asked. The shell answers into the top page whoever asked it, and
// on Android any frame inside the app can ask. An answer to somebody else's
// question must not spend the user's review prompt, must not put somebody
// else's reason in our analytics, and must not use up this page's question so
// that the real answer is then thrown away.
//
// The shell sends back one thing from the question: its `reason` (native/
// App.tsx, 'hasReviewActionRequested'). So the page puts a value of its own
// making after the reason it sends, different for every question, and takes
// only the answer that carries exactly that back. Shells built before the
// reason was sent back answer without one; for those, and only those, any
// answer while a question is outstanding is taken, as it always was.

import { randomString } from 'common/util/random'

// A question older than this is forgotten: the shell answers in well under a
// second, so a later answer belongs to somebody else's question.
const ANSWER_WINDOW_MS = 30_000

// Between the reason and the value added to it. No reason contains it.
const SEPARATOR = '#'

// The first app version whose shell is sure to send the reason back. The shell
// began doing so on 2026-05-26 (#3841), while the app was at 2.0.71; 2.1.0 is
// the first version built after that. A 2.0.71 shell may or may not, depending
// on whether it has taken that update, so it counts as one that may not.
const SENDS_REASON_BACK_FROM = [2, 1, 0]

/** Whether a shell reporting app version `version` always sends the reason back. */
export const shellSendsReasonBack = (version: unknown) => {
  if (typeof version !== 'string' || !/^\d+(\.\d+)*$/.test(version))
    return false
  const parts = version.split('.').map(Number)
  for (let i = 0; i < SENDS_REASON_BACK_FROM.length; i++) {
    const part = parts[i] ?? 0
    if (part !== SENDS_REASON_BACK_FROM[i])
      return part > SENDS_REASON_BACK_FROM[i]
  }
  return true
}

let pending: { reason: string; sentAs: string; askedAt: number } | undefined

/**
 * Asks the shell whether the store review prompt may be shown. `send` is given
 * the reason to put in the message and says whether the message went out. The
 * question goes on record only if it did: one that never left has no answer
 * coming, and must not leave this page waiting for somebody else's.
 */
export const askForStoreReview = (
  reason: string,
  send: (sentAs: string) => boolean,
  now = Date.now(),
  marker = randomString(16)
) => {
  const sentAs = `${reason}${SEPARATOR}${marker}`
  if (!send(sentAs)) return false
  pending = { reason, sentAs, askedAt: now }
  return true
}

/**
 * The reason this page gave, if this is the shell's answer to the question it
 * has outstanding; otherwise null, with the question left as it was. `sentBack`
 * is the answer's `reason`, `shellVersion` the app version the shell reported
 * ('' if it has not). A question is answered once.
 */
export const takeReviewRequest = (
  sentBack: unknown,
  shellVersion: unknown,
  now = Date.now()
): string | null => {
  const request = pending
  if (!request) return null
  if (now - request.askedAt > ANSWER_WINDOW_MS) {
    pending = undefined
    return null
  }
  if (typeof sentBack === 'string') {
    // An answer to a question, and it says which. Only ours will do.
    if (sentBack !== request.sentAs) return null
  } else if (shellSendsReasonBack(shellVersion)) {
    // This shell sends ours back every time, so this answers something else.
    return null
  }
  // Ours; or an older shell's answer, which cannot say whose it is.
  pending = undefined
  return request.reason
}
