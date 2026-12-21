import {
  createSerialReloader,
  createTradeRefreshTimer,
} from './own-trade-schedule'

const DELAY = 1000

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

// In small steps, settling promises after each: fake timers don't run them
// between timers.
const advance = async (ms: number) => {
  for (let left = ms; left > 0; left -= 10) {
    jest.advanceTimersByTime(Math.min(10, left))
    await flush()
  }
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
})

afterEach(() => {
  jest.useRealTimers()
})

describe('createTradeRefreshTimer', () => {
  const setup = () => {
    const calls: { at: number; notBefore: number }[] = []
    const timer = createTradeRefreshTimer(DELAY, (notBefore) =>
      calls.push({ at: Date.now(), notBefore })
    )
    return { calls, timer }
  }

  it('calls once the delay after the trade has passed', () => {
    const { calls, timer } = setup()
    timer.schedule(0)
    jest.advanceTimersByTime(DELAY - 1)
    expect(calls).toEqual([])
    jest.advanceTimersByTime(1)
    expect(calls).toEqual([{ at: DELAY, notBefore: DELAY }])
  })

  it('gives trades made during a wait one more call, for the latest', () => {
    const { calls, timer } = setup()
    timer.schedule(0)
    jest.advanceTimersByTime(200)
    timer.schedule(200)
    jest.advanceTimersByTime(400)
    timer.schedule(600)
    jest.advanceTimersByTime(5000)
    expect(calls).toEqual([
      { at: DELAY, notBefore: DELAY },
      { at: 600 + DELAY, notBefore: 600 + DELAY },
    ])
  })

  it('never calls before a trade can be read, and within two delays', () => {
    const { calls, timer } = setup()
    const trades = [0, 300, 500, 900, 1000, 1500, 2200]
    for (const t of trades) {
      jest.advanceTimersByTime(t - Date.now())
      timer.schedule(t)
    }
    jest.advanceTimersByTime(10_000)
    for (const t of trades) {
      const call = calls.find((c) => c.notBefore >= t + DELAY)
      expect(call).toBeDefined()
      expect(call!.at).toBeGreaterThanOrEqual(call!.notBefore)
      expect(call!.at).toBeLessThanOrEqual(t + 2 * DELAY)
    }
    // One call per delay at most.
    calls.slice(1).forEach((c, i) => {
      expect(c.at - calls[i].at).toBeGreaterThanOrEqual(DELAY / 2)
    })
  })

  it('calls at once for a trade whose delay has already passed', () => {
    const { calls, timer } = setup()
    jest.advanceTimersByTime(5000)
    timer.schedule(3000)
    jest.advanceTimersByTime(0)
    expect(calls).toEqual([{ at: 5000, notBefore: 3000 + DELAY }])
  })

  it('stops after dispose', () => {
    const { calls, timer } = setup()
    timer.schedule(0)
    timer.dispose()
    timer.schedule(100)
    jest.advanceTimersByTime(10_000)
    expect(calls).toEqual([])
  })
})

describe('createSerialReloader', () => {
  const setup = (reloadMs: number) => {
    const starts: number[] = []
    let running = 0
    let maxRunning = 0
    const reloader = createSerialReloader(DELAY, async () => {
      starts.push(Date.now())
      running++
      maxRunning = Math.max(maxRunning, running)
      await new Promise((resolve) => setTimeout(resolve, reloadMs))
      running--
    })
    return { starts, reloader, maxRunning: () => maxRunning }
  }

  it('reloads the delay after a trade', async () => {
    const { starts, reloader } = setup(300)
    reloader.schedule()
    await advance(DELAY - 1)
    expect(starts).toEqual([])
    await advance(1)
    expect(starts).toEqual([DELAY])
    await advance(10_000)
    expect(starts).toEqual([DELAY])
  })

  it('gives trades made while one waits or runs exactly one more', async () => {
    const { starts, reloader, maxRunning } = setup(300)
    // Four trades in 1.5 s.
    reloader.schedule()
    await advance(500)
    reloader.schedule()
    await advance(500)
    reloader.schedule() // as the first reload starts
    await advance(500)
    reloader.schedule() // during the wait for the second
    await advance(20_000)
    expect(starts).toEqual([1000, 1300 + DELAY, 2600 + DELAY])
    expect(maxRunning()).toBe(1)
  })

  it('reloads after the last trade, however many trades there are', async () => {
    const { starts, reloader, maxRunning } = setup(800)
    for (let t = 0; t < 10_000; t += 100) {
      reloader.schedule()
      await advance(100)
    }
    const lastTrade = 9900
    await advance(20_000)
    expect(starts[starts.length - 1]).toBeGreaterThan(lastTrade)
    expect(maxRunning()).toBe(1)
    // One reload per delay plus run time, not one per trade.
    expect(starts.length).toBeLessThanOrEqual(10_000 / (DELAY + 800) + 2)
  })

  it('stops after dispose, including the follow-up', async () => {
    const { starts, reloader } = setup(300)
    reloader.schedule()
    await advance(DELAY)
    reloader.schedule()
    reloader.dispose()
    await advance(10_000)
    expect(starts).toEqual([DELAY])
  })
})
