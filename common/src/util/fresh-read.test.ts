import { createSharedReader, readAfterLiveUpdates } from './fresh-read'

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// Lets pending promise callbacks run.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('createSharedReader', () => {
  it('shares a read in flight with callers it is new enough for', async () => {
    let time = 100
    const shared = createSharedReader<string>(() => time)
    const result = deferred<string>()
    const read = jest.fn(() => result.promise)

    const first = shared('m1', 100, read)
    const second = shared('m1', 90, read)
    await flush()
    expect(read).toHaveBeenCalledTimes(1)

    time = 150
    result.resolve('market')
    await expect(first).resolves.toEqual({ value: 'market', startedAt: 100 })
    await expect(second).resolves.toEqual({ value: 'market', startedAt: 100 })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('repeats a read that started before a later caller needs it', async () => {
    let time = 100
    const shared = createSharedReader<string>(() => time)
    const reads = [deferred<string>(), deferred<string>()]
    let calls = 0
    const read = () => reads[calls++].promise

    const first = shared('m1', 100, read)
    await flush()
    // A second trade's refresh, after the first read started.
    time = 120
    const second = shared('m1', 120, read)
    reads[0].resolve('before the second trade')
    await flush()
    expect(calls).toBe(2)

    reads[1].resolve('after the second trade')
    // The first caller keeps the read it was due.
    await expect(first).resolves.toEqual({
      value: 'before the second trade',
      startedAt: 100,
    })
    await expect(second).resolves.toEqual({
      value: 'after the second trade',
      startedAt: 120,
    })
  })

  it('never hands a later caller a read that has landed but started early', async () => {
    let time = 100
    const shared = createSharedReader<string>(() => time)
    const reads = [deferred<string>(), deferred<string>()]
    let calls = 0
    const read = () => reads[calls++].promise

    const first = shared('m1', 100, read)
    await flush()
    time = 200
    reads[0].resolve('at 100')
    // Asks right as the first read lands, before its entry is cleared.
    const second = shared('m1', 200, read)
    await expect(first).resolves.toEqual({ value: 'at 100', startedAt: 100 })
    await flush()
    expect(calls).toBe(2)
    reads[1].resolve('at 200')
    await expect(second).resolves.toEqual({ value: 'at 200', startedAt: 200 })
  })

  it("doesn't hold an earlier caller back for later ones", async () => {
    let time = 100
    const shared = createSharedReader<string>(() => time)
    const reads = [deferred<string>(), deferred<string>()]
    let calls = 0
    const read = () => reads[calls++].promise

    const first = shared('m1', 100, read)
    await flush()
    time = 150
    void shared('m1', 150, read)
    reads[0].resolve('at 100')
    await expect(first).resolves.toEqual({ value: 'at 100', startedAt: 100 })
    reads[1].resolve('at 150')
  })

  it('starts a new read once the last one has landed', async () => {
    const shared = createSharedReader<number>()
    let calls = 0
    const read = async () => ++calls

    const value = async (key: string) => (await shared(key, 0, read)).value
    await expect(value('m1')).resolves.toBe(1)
    await expect(value('m1')).resolves.toBe(2)
    // Keys don't share.
    await expect(value('m2')).resolves.toBe(3)
  })

  it('waits for a read that is not due yet', async () => {
    const shared = createSharedReader<number>()
    let startedAt = 0
    const notBefore = Date.now() + 40
    await shared('m1', notBefore, async () => {
      startedAt = Date.now()
      return 1
    })
    expect(startedAt).toBeGreaterThanOrEqual(notBefore)
  })

  it('fails every caller of a failed read, then reads again', async () => {
    const shared = createSharedReader<number>()
    const failure = deferred<number>()
    const first = shared('m1', 0, () => failure.promise)
    const second = shared('m1', 0, () => failure.promise)
    failure.reject(new Error('down'))
    await expect(first).rejects.toThrow('down')
    await expect(second).rejects.toThrow('down')
    await expect(shared('m1', 0, async () => 7)).resolves.toMatchObject({
      value: 7,
    })
  })
})

describe('createSharedReader start time', () => {
  it('is taken before the request goes out', async () => {
    let time = 100
    const shared = createSharedReader<number>(() => time)
    const result = await shared('m', 0, async () => {
      time = 900
      return 1
    })
    expect(result.startedAt).toBe(100)
  })
})

describe('readAfterLiveUpdates', () => {
  it('returns a read when no live update landed in its window', async () => {
    const read = jest.fn(async (notBefore: number) => ({
      value: notBefore,
      startedAt: notBefore + 100,
    }))
    await expect(
      readAfterLiveUpdates({
        notBefore: 5000,
        maxAgeMs: 2000,
        read,
        // Before 5100 - 2000: a cached copy includes it.
        lastLiveUpdate: () => 3099,
      })
    ).resolves.toEqual({ value: 5000, startedAt: 5100 })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('reads again, past the cache age, after a live update in the window', async () => {
    let time = 5100
    let lastLiveUpdate = 0
    const reads: number[] = []
    const result = await readAfterLiveUpdates({
      notBefore: 5000,
      maxAgeMs: 2000,
      read: async (notBefore) => {
        reads.push(notBefore)
        const startedAt = Math.max(time, notBefore)
        // A broadcast lands during the first read only.
        if (reads.length === 1) lastLiveUpdate = 3100
        time = startedAt + 100
        return { value: `read ${reads.length}`, startedAt }
      },
      lastLiveUpdate: () => lastLiveUpdate,
      now: () => time,
    })
    expect(result?.value).toBe('read 2')
    // Started after every update seen, and past a cached copy's age.
    expect(reads).toEqual([5000, 5200 + 2000])
  })

  it('treats an update at the window start as possibly newer', async () => {
    let time = 1000
    const read = jest.fn(async () => ({ value: 'read', startedAt: time }))
    const result = await readAfterLiveUpdates({
      notBefore: 1000,
      maxAgeMs: 0,
      read,
      lastLiveUpdate: () => 1000,
      now: () => (time += 10),
    })
    expect(read).toHaveBeenCalledTimes(2)
    expect(result?.value).toBe('read')
  })

  it('gives up while live updates keep landing', async () => {
    let time = 0
    let lastLiveUpdate = 0
    const read = jest.fn(async () => {
      const startedAt = time
      time += 50
      lastLiveUpdate = time
      return { value: 'read', startedAt }
    })
    await expect(
      readAfterLiveUpdates({
        notBefore: 0,
        maxAgeMs: 0,
        read,
        lastLiveUpdate: () => lastLiveUpdate,
        now: () => time,
        attempts: 3,
      })
    ).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(3)
  })
})
