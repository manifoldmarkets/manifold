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

/** A read's result, and when it started. */
export type TimedRead<T> = { value: T; startedAt: number }

/** Shares reads among callers of the same key. Each caller gets the result of
 * a read started no earlier than its own notBefore: it joins one in flight if
 * that is new enough, waits for an older one to land and then reads again, and
 * waits for notBefore before starting one. One read per key runs at a time.
 * Callers of a key must pass the same read. */
export const createSharedReader = <T>(now: () => number = Date.now) => {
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
    read: () => Promise<T>
  ): Promise<TimedRead<T>> => {
    // Any read will do for a time that isn't one.
    if (!Number.isFinite(notBefore)) notBefore = -Infinity
    while (true) {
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

/** Reads (with read, starting no earlier than notBefore) until the result can
 * be placed after the last change that replaced the state shown outright,
 * e.g. a page load. Returns the read, and when it started.
 *
 * A read can hold a state up to maxAgeMs older than its start (the age a
 * cached copy can reach): its floor. A change at or after the floor may be
 * newer than the read or older, so the read is repeated, starting late enough
 * for its floor to pass that change. Gives up, returning undefined, after
 * `attempts` reads. */
export const readAfterChanges = async <T>(props: {
  notBefore: number
  maxAgeMs: number
  read: (notBefore: number) => Promise<TimedRead<T>>
  // When the state shown was last replaced (-Infinity for never).
  lastChange: () => number
  attempts?: number
}): Promise<TimedRead<T> | undefined> => {
  const { maxAgeMs, read, lastChange, attempts = 3 } = props
  let notBefore = props.notBefore
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await read(notBefore)
    const changedAt = lastChange()
    if (changedAt < result.startedAt - maxAgeMs) return result
    notBefore = Math.max(result.startedAt, changedAt + maxAgeMs + 1)
  }
  return undefined
}
