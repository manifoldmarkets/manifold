// Reads that live views share, and that they can order against the live
// updates (broadcasts) they apply. Neither carries a version, so order is
// judged by time.

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Shares a read among the callers that ask for the same key while it's in
 * flight. Each gets the result of a read started no earlier than its
 * notBefore: a read that started earlier is repeated once it lands, and one
 * not yet due waits. Callers of a key must pass the same read. */
export const createSharedReader = <T>(now: () => number = Date.now) => {
  type Entry = { notBefore: number; promise: Promise<T> }
  const reads = new Map<string, Entry>()

  const run = async (entry: Entry, read: () => Promise<T>) => {
    while (true) {
      const wait = entry.notBefore - now()
      if (wait > 0) {
        await sleep(wait)
        continue
      }
      const startedAt = now()
      const result = await read()
      if (startedAt >= entry.notBefore) return result
    }
  }

  return (key: string, notBefore: number, read: () => Promise<T>) => {
    const pending = reads.get(key)
    if (pending) {
      pending.notBefore = Math.max(pending.notBefore, notBefore)
      return pending.promise
    }
    const entry = { notBefore } as Entry
    reads.set(key, entry)
    entry.promise = run(entry, read).finally(() => {
      if (reads.get(key) === entry) reads.delete(key)
    })
    return entry.promise
  }
}

/** Reads (with read, starting no earlier than notBefore) until the result can
 * be placed after every live update applied meanwhile.
 *
 * A read can hold a state up to maxAgeMs older than its start: the age a
 * cached copy can reach. A live update applied after notBefore - maxAgeMs may
 * be newer than the read or older, so the read is repeated, starting late
 * enough to include that update. Gives up, returning undefined, after
 * `attempts` reads: live updates keep arriving, and they're current. */
export const readAfterLiveUpdates = async <T>(props: {
  notBefore: number
  maxAgeMs: number
  read: (notBefore: number) => Promise<T>
  // When a live update was last applied (0 for never).
  lastLiveUpdate: () => number
  attempts?: number
  now?: () => number
}): Promise<T | undefined> => {
  const { maxAgeMs, read, lastLiveUpdate, attempts = 3, now = Date.now } = props
  let notBefore = props.notBefore
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await read(notBefore)
    if (lastLiveUpdate() < notBefore - maxAgeMs) return result
    notBefore = now() + maxAgeMs
  }
  return undefined
}
