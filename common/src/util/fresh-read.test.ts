import {
  createReplaceMark,
  createSharedReader,
  liveNow,
  markReplaced,
  readAfterChanges,
  replacedAt,
} from './fresh-read'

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

    const value = async (key: string) => (await shared(key, 0, read))?.value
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

describe('createSharedReader cancelled', () => {
  it('starts no read for a caller cancelled while it waited for an older one', async () => {
    let time = 100
    const shared = createSharedReader<string>(() => time)
    const first = deferred<string>()
    const read = jest.fn(() => first.promise)
    const earlier = shared('m1', 100, read)
    await flush()
    // A later refresh waits behind the read in flight, and its view closes.
    time = 120
    let closed = false
    const later = shared('m1', 120, read, () => closed)
    await flush()
    closed = true
    time = 130
    first.resolve('market')
    await expect(earlier).resolves.toEqual({ value: 'market', startedAt: 100 })
    await expect(later).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('is passed on by readAfterChanges: a caller cancelled behind an older read sends none', async () => {
    let time = 100
    const shared = createSharedReader<string>(() => time)
    const first = deferred<string>()
    const read = jest.fn(() => first.promise)
    const earlier = shared('m1', 100, read)
    await flush()
    // A later refresh waits behind the read in flight, and its view closes.
    time = 120
    let closed = false
    const later = readAfterChanges({
      notBefore: 120,
      maxAgeMs: 0,
      read: (notBefore, cancelled) => shared('m1', notBefore, read, cancelled),
      lastChange: () => -Infinity,
      cancelled: () => closed,
    })
    await flush()
    closed = true
    time = 130
    first.resolve('market')
    await earlier
    await expect(later).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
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
    expect(result?.startedAt).toBe(100)
  })
})

describe('createSharedReader notBefore', () => {
  it('treats a time that is not a number as any time', async () => {
    const shared = createSharedReader<number>(() => 100)
    const result = await shared('m', NaN, async () => 1)
    expect(result).toEqual({ value: 1, startedAt: 100 })
  })
})

describe('readAfterChanges', () => {
  it('returns a read whose floor is past the last change', async () => {
    const read = jest.fn(async (notBefore: number) => ({
      value: notBefore,
      startedAt: notBefore + 100,
    }))
    await expect(
      readAfterChanges({
        notBefore: 5000,
        maxAgeMs: 2000,
        read,
        // Before 5100 - 2000: a cached copy includes it.
        lastChange: () => 3099,
      })
    ).resolves.toEqual({ value: 5000, startedAt: 5100 })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('reads again, late enough to pass a change at or after the floor', async () => {
    let lastChange = -Infinity
    const reads: number[] = []
    const result = await readAfterChanges({
      notBefore: 5000,
      maxAgeMs: 2000,
      read: async (notBefore) => {
        reads.push(notBefore)
        // A page load lands during the first read only.
        if (reads.length === 1) lastChange = 3100
        return { value: `read ${reads.length}`, startedAt: notBefore + 100 }
      },
      lastChange: () => lastChange,
    })
    expect(result?.value).toBe('read 2')
    // The change at 3100 is at the first read's floor (5100 - 2000): the
    // second read starts once its floor is past it.
    expect(reads).toEqual([5000, 3100 + 2000 + 1])
  })

  it('waits for the floor to pass a recent change', async () => {
    const reads: number[] = []
    await readAfterChanges({
      notBefore: 0,
      maxAgeMs: 2000,
      read: async (notBefore) => {
        reads.push(notBefore)
        return { value: 1, startedAt: Math.max(notBefore, 100) }
      },
      lastChange: () => 50,
    })
    expect(reads).toEqual([0, 2051])
  })

  it('gives up while changes keep landing', async () => {
    let time = 0
    const read = jest.fn(async () => {
      time += 50
      return { value: 'read', startedAt: time }
    })
    await expect(
      readAfterChanges({
        notBefore: 0,
        maxAgeMs: 0,
        read,
        lastChange: () => time,
        attempts: 3,
      })
    ).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('reads nothing more once cancelled, e.g. the view moved on', async () => {
    let moved = false
    const read = jest.fn(async () => {
      // The view moves on while the read is out, and the state shown changes.
      moved = true
      return { value: 'read', startedAt: 100 }
    })
    await expect(
      readAfterChanges({
        notBefore: 0,
        maxAgeMs: 0,
        read,
        lastChange: () => (moved ? 150 : -Infinity),
        cancelled: () => moved,
      })
    ).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('sends no read once cancelled while it waits to be taken again', async () => {
    let moved = false
    const read = jest.fn(async () => {
      const startedAt = Date.now()
      // The view moves on while the read waits to be taken again.
      setTimeout(() => (moved = true), 10)
      return { value: 'read', startedAt }
    })
    await expect(
      readAfterChanges({
        notBefore: 0,
        maxAgeMs: 30,
        read,
        // A change at the read's start: it's taken again 31 ms later.
        lastChange: () => Date.now(),
        cancelled: () => moved,
      })
    ).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('ReplaceMark', () => {
  it('reads as set before an update that set it, when run again', () => {
    const mark = createReplaceMark(100)
    const update = {}
    expect(replacedAt(mark, update)).toBe(100)
    markReplaced(mark, 200, update)
    expect(replacedAt(mark, update)).toBe(100)
    // Run again: the same update sees the same time, and sets nothing.
    markReplaced(mark, 300, update)
    expect(replacedAt(mark, update)).toBe(100)
    expect(replacedAt(mark)).toBe(200)
  })

  it("sees another's mark", () => {
    const mark = createReplaceMark(100)
    const first = {}
    markReplaced(mark, 200, first)
    expect(replacedAt(mark, {})).toBe(200)
    // A page load after it: the first update sees that too.
    markReplaced(mark, 300)
    expect(replacedAt(mark, first)).toBe(300)
  })
})

describe('liveNow', () => {
  it('moves with the time elapsed, not the system clock, and never back', () => {
    const elapsed = performance.now()
    const wallStart = Date.now()
    const now = jest.spyOn(performance, 'now')
    const wall = jest.spyOn(Date, 'now')
    try {
      now.mockReturnValue(elapsed + 1000)
      const start = liveNow()
      // The system clock is corrected a minute ahead, then back.
      wall.mockReturnValue(wallStart + 60_000)
      expect(liveNow()).toBe(start)
      wall.mockReturnValue(wallStart - 60_000)
      expect(liveNow()).toBe(start)
      now.mockReturnValue(elapsed + 3000)
      expect(liveNow()).toBe(start + 2000)
      now.mockReturnValue(elapsed + 2000)
      expect(liveNow()).toBe(start + 2000)
    } finally {
      now.mockRestore()
      wall.mockRestore()
    }
  })
})
