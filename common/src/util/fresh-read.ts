// Reads that live views share, and that they can order against the live
// updates (broadcasts) they apply. Neither carries a version, so order is
// judged by time.

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

const settled = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    () => undefined
  )

// Time elapsed since the page opened, which a change to the system clock
// doesn't move. Missing in some runtimes: then the system clock.
const elapsed =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance
    : undefined
const elapsedOrigin = elapsed ? Date.now() - elapsed.now() : 0
let latestNow = -Infinity

/** The time reads and live updates are ordered by: the time elapsed (as a
 * Date.now from when this module loaded), and never earlier than a time it
 * gave before. A system clock corrected either way would otherwise time a live
 * update before a read already out (which would then replace it), or a read
 * after a live update it can predate. For comparing these times with each
 * other, not with a wall-clock time such as an order's expiry. */
export const liveNow = () => {
  const now = elapsed ? elapsedOrigin + elapsed.now() : Date.now()
  latestNow = Math.max(latestNow, now)
  return latestNow
}

/** A read's result, and when it started. */
export type TimedRead<T> = { value: T; startedAt: number }

/** Shares reads among callers of the same key. Each caller gets the result of
 * a read started no earlier than its own notBefore: it joins one in flight if
 * that is new enough, waits for an older one to land and then reads again, and
 * waits for notBefore before starting one. One read per key runs at a time.
 * Callers of a key must pass the same read. A caller cancelled while it waits
 * (e.g. its view closed) gets undefined, and starts no read. */
export const createSharedReader = <T>(now: () => number = liveNow) => {
  type Attempt = { startedAt: number; promise: Promise<T> }
  const attempts = new Map<string, Attempt>()

  const start = (key: string, read: () => Promise<T>) => {
    // Taken before the request goes out, so the read can't be older than it.
    const startedAt = now()
    let promise: Promise<T>
    try {
      promise = read()
    } catch (error) {
      promise = Promise.reject(error)
    }
    const attempt = { startedAt, promise }
    attempts.set(key, attempt)
    void settled(promise).then(() => {
      if (attempts.get(key) === attempt) attempts.delete(key)
    })
    return attempt
  }

  return async (
    key: string,
    notBefore: number,
    read: () => Promise<T>,
    cancelled?: () => boolean
  ): Promise<TimedRead<T> | undefined> => {
    // Any read will do for a time that isn't one.
    if (!Number.isFinite(notBefore)) notBefore = -Infinity
    while (true) {
      if (cancelled?.()) return undefined
      const attempt = attempts.get(key)
      if (attempt && attempt.startedAt >= notBefore)
        return { value: await attempt.promise, startedAt: attempt.startedAt }
      if (attempt) {
        await settled(attempt.promise)
        continue
      }
      const wait = notBefore - now()
      if (wait > 0) {
        await sleep(wait)
        continue
      }
      const started = start(key, read)
      return { value: await started.promise, startedAt: started.startedAt }
    }
  }
}

/** When the state a view shows was last replaced outright: by a page load, or
 * by a read placed after the user's own trade (lastChange for
 * readAfterChanges). A state update that sets it passes itself as `by`, and
 * reads it with `by` too: React can run an update twice (Strict Mode, a
 * restarted render), and the second run must decide as the first did. */
export type ReplaceMark = { time: number; before: number; by?: object }

export const createReplaceMark = (time: number): ReplaceMark => ({
  time,
  before: time,
})

export const markReplaced = (mark: ReplaceMark, now: number, by?: object) => {
  if (by && mark.by === by) return
  mark.before = mark.time
  mark.time = now
  mark.by = by
}

/** When the state was last replaced, as the update `by` sees it: before its
 * own mark. */
export const replacedAt = (mark: ReplaceMark, by?: object) =>
  by && mark.by === by ? mark.before : mark.time

/** Reads (with read, starting no earlier than notBefore) until the result can
 * be placed after the last change that replaced the state shown outright,
 * e.g. a page load. Returns the read, and when it started.
 *
 * A read can hold a state up to maxAgeMs older than its start (the age a
 * cached copy can reach): its floor. A change at or after the floor may be
 * newer than the read or older, so the read is repeated, starting late enough
 * for its floor to pass that change. Gives up, returning undefined, after
 * `attempts` reads, or once cancelled (e.g. the view moved on): a read that
 * lands then isn't used, and none is sent. */
export const readAfterChanges = async <T>(props: {
  notBefore: number
  maxAgeMs: number
  // Given cancelled, to pass to a shared read (createSharedReader): undefined
  // once cancelled.
  read: (
    notBefore: number,
    cancelled?: () => boolean
  ) => Promise<TimedRead<T> | undefined>
  // When the state shown was last replaced (-Infinity for never).
  lastChange: () => number
  attempts?: number
  cancelled?: () => boolean
}): Promise<TimedRead<T> | undefined> => {
  const { maxAgeMs, read, lastChange, attempts = 3, cancelled } = props
  let notBefore = props.notBefore
  for (let attempt = 0; attempt < attempts; attempt++) {
    // Not sent once cancelled, after waiting for its time too.
    const wait = notBefore - liveNow()
    if (wait > 0) await sleep(wait)
    if (cancelled?.()) return undefined
    const result = await read(notBefore, cancelled)
    if (!result || cancelled?.()) return undefined
    const changedAt = lastChange()
    if (changedAt < result.startedAt - maxAgeMs) return result
    notBefore = Math.max(result.startedAt, changedAt + maxAgeMs + 1)
  }
  return undefined
}
