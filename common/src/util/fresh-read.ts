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
 * be placed after every live update applied meanwhile. Returns the last read,
 * and when it started.
 *
 * A read can hold a state up to maxAgeMs older than its start: the age a
 * cached copy can reach. A live update applied after that may be newer than
 * the read or older, so the read is repeated, starting late enough to include
 * that update. Gives up, returning undefined, after `attempts` reads: live
 * updates keep arriving, and they're current. */
export const readAfterLiveUpdates = async <T>(props: {
  notBefore: number
  maxAgeMs: number
  read: (notBefore: number) => Promise<TimedRead<T>>
  // When a live update was last applied (0 for never).
  lastLiveUpdate: () => number
  attempts?: number
  now?: () => number
}): Promise<TimedRead<T> | undefined> => {
  const { maxAgeMs, read, lastLiveUpdate, attempts = 3, now = Date.now } = props
  let notBefore = props.notBefore
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await read(notBefore)
    if (lastLiveUpdate() < result.startedAt - maxAgeMs) return result
    notBefore = now() + maxAgeMs
  }
  return undefined
}
