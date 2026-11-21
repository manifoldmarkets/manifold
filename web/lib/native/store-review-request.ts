// Remembers that this page asked the app shell whether it may show the store
// review prompt, so that the shell's answer is acted on only when this page
// asked. The shell answers into the top page whoever asked it, and on Android
// any frame inside the app can ask, with a reason of its own choosing; an
// answer nobody here asked for must not spend the user's review prompt or put
// that reason in our analytics.

// A question older than this is forgotten: the shell answers in well under a
// second, so a later answer belongs to somebody else's question.
const ANSWER_WINDOW_MS = 30_000

let pending: { reason: string; askedAt: number } | undefined

export const noteReviewRequested = (reason: string, now = Date.now()) => {
  pending = { reason, askedAt: now }
}

/**
 * The reason this page gave when it asked, or null if it has no question
 * outstanding. Each question is answered once.
 */
export const takeReviewRequest = (now = Date.now()): string | null => {
  const request = pending
  pending = undefined
  if (!request || now - request.askedAt > ANSWER_WINDOW_MS) return null
  return request.reason
}
