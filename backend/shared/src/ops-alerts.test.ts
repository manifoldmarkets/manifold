import { log } from './monitoring/log'
import {
  createFailureTracker,
  formatDuration,
  isSerializationFailure,
  retrySerializationFailures,
} from './ops-alerts'

const MIN = 60_000
const T0 = Date.parse('2026-12-06T00:00:00Z')

let warn: jest.SpyInstance
let error: jest.SpyInstance
let info: jest.SpyInstance
beforeEach(() => {
  warn = jest.spyOn(log, 'warn').mockImplementation(() => undefined)
  error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
  info = jest.spyOn(log, 'info').mockImplementation(() => undefined)
})
afterEach(() => {
  jest.restoreAllMocks()
})

describe('createFailureTracker', () => {
  it('WARNs for the digest until the threshold of failures in a row, then ERRORs', () => {
    const t = createFailureTracker({ label: '[x] read', afterFailures: 3 })
    expect(t.fail('a', '[x] read a failed', { league: 'nba' }, T0)).toBe('warn')
    expect(t.fail('a', '[x] read a failed', undefined, T0 + MIN)).toBe('warn')
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenNthCalledWith(1, '[x] read a failed', {
      league: 'nba',
      alertKey: 'a',
      failures: 1,
      failingForMs: 0,
      digest: true,
    })
    expect(error).not.toHaveBeenCalled()
    expect(t.fail('a', '[x] read a failed', undefined, T0 + 2 * MIN)).toBe(
      'error'
    )
    expect(error).toHaveBeenCalledWith(
      '[x] read a failed (3 failures in a row over 2m)',
      { alertKey: 'a', failures: 3, failingForMs: 2 * MIN }
    )
    expect(t.failures('a')).toBe(3)
  })

  it('counts each key on its own', () => {
    const t = createFailureTracker({ label: '[x]', afterFailures: 2 })
    expect(t.fail('a', 'a', undefined, T0)).toBe('warn')
    expect(t.fail('b', 'b', undefined, T0)).toBe('warn')
    expect(t.fail('a', 'a', undefined, T0)).toBe('error')
    expect(t.failures('b')).toBe(1)
  })

  it('ERRORs once a key has been failing for afterMs, however few the failures', () => {
    const t = createFailureTracker({ label: '[x]', afterMs: 15 * MIN })
    expect(t.fail('m', 'm failed', undefined, T0)).toBe('warn')
    expect(t.fail('m', 'm failed', undefined, T0 + 14 * MIN)).toBe('warn')
    expect(t.fail('m', 'm failed', undefined, T0 + 15 * MIN)).toBe('error')
    expect(error).toHaveBeenCalledWith(
      'm failed (3 failures in a row over 15m)',
      expect.objectContaining({ failingForMs: 15 * MIN })
    )
  })

  it('repeats the ERROR at most once an hour while the key keeps failing, with WARNs between', () => {
    const t = createFailureTracker({ label: '[x]', afterFailures: 1 })
    expect(t.fail('k', 'k', undefined, T0)).toBe('error')
    expect(error).toHaveBeenCalledWith('k (1 failure)', expect.anything())
    expect(t.fail('k', 'k', undefined, T0 + 30 * MIN)).toBe('warn')
    expect(t.fail('k', 'k', undefined, T0 + 59 * MIN)).toBe('warn')
    expect(t.fail('k', 'k', undefined, T0 + 60 * MIN)).toBe('error')
    expect(t.fail('k', 'k', undefined, T0 + 61 * MIN)).toBe('warn')
    expect(error).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it('logs INFO once on recovery, and the next failure starts a new streak', () => {
    const t = createFailureTracker({ label: '[x] read of', afterFailures: 2 })
    expect(t.succeed('k', T0)).toBe(false)
    expect(info).not.toHaveBeenCalled()
    t.fail('k', 'k', undefined, T0)
    t.fail('k', 'k', undefined, T0 + 90_000)
    expect(t.succeed('k', T0 + 2 * MIN)).toBe(true)
    expect(info).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledWith(
      '[x] read of k recovered after 2 failures in a row over 1m 30s'
    )
    expect(t.succeed('k', T0 + 3 * MIN)).toBe(false)
    expect(info).toHaveBeenCalledTimes(1)
    expect(t.fail('k', 'k', undefined, T0 + 4 * MIN)).toBe('warn')
    expect(t.failures('k')).toBe(1)
  })

  it('with quietMs, keeps a streak through a success until quietMs have passed without a failure', () => {
    const t = createFailureTracker({
      label: '[x] tick of',
      afterMs: 2 * MIN,
      quietMs: 2 * MIN,
    })
    t.fail('f', 'f', undefined, T0)
    // A tick in between gets through: the same streak.
    expect(t.succeed('f', T0 + 30_000)).toBe(false)
    expect(t.fail('f', 'f', undefined, T0 + 90_000)).toBe('warn')
    expect(t.fail('f', 'f', undefined, T0 + 2 * MIN)).toBe('error')
    // Two quiet minutes end it.
    expect(t.succeed('f', T0 + 4 * MIN)).toBe(true)
    // And a failure two minutes after the previous one starts a new streak,
    // even without a success between.
    t.fail('g', 'g', undefined, T0)
    expect(t.fail('g', 'g', undefined, T0 + 2 * MIN)).toBe('warn')
    expect(t.failures('g')).toBe(1)
  })

  it('forgets a streak with no failure for a day', () => {
    const t = createFailureTracker({ label: '[x]', afterFailures: 2 })
    t.fail('old', 'old', undefined, T0)
    expect(t.fail('new', 'new', undefined, T0 + 25 * 60 * MIN)).toBe('warn')
    expect(t.failures('old')).toBe(0)
    expect(t.fail('old', 'old', undefined, T0 + 25 * 60 * MIN)).toBe('warn')
  })
})

describe('retrySerializationFailures', () => {
  const lost = (code: string) => Object.assign(new Error('lost'), { code })
  const noWait = jest.fn(async (_ms: number) => undefined)
  beforeEach(() => noWait.mockClear())

  it.each(['40001', '40P01'])(
    'runs the work again after %s, up to three tries in all',
    async (code) => {
      const work = jest
        .fn<Promise<string>, []>()
        .mockRejectedValueOnce(lost(code))
        .mockRejectedValueOnce(lost(code))
        .mockResolvedValue('done')
      const onRetry = jest.fn()
      await expect(
        retrySerializationFailures(work, { onRetry, wait: noWait })
      ).resolves.toBe('done')
      expect(work).toHaveBeenCalledTimes(3)
      expect(onRetry.mock.calls.map((c) => c[1])).toEqual([1, 2])
      expect(noWait).toHaveBeenCalledTimes(2)
      for (const [ms] of noWait.mock.calls) {
        expect(ms).toBeGreaterThanOrEqual(100)
        expect(ms).toBeLessThanOrEqual(500)
      }
      expect(error).not.toHaveBeenCalled()
    }
  )

  it('throws the third failure', async () => {
    const failure = lost('40001')
    const work = jest.fn().mockRejectedValue(failure)
    await expect(
      retrySerializationFailures(work, { wait: noWait })
    ).rejects.toBe(failure)
    expect(work).toHaveBeenCalledTimes(3)
  })

  it('throws any other error at once', async () => {
    const failure = Object.assign(new Error('timeout'), { code: '57014' })
    const work = jest.fn().mockRejectedValue(failure)
    await expect(
      retrySerializationFailures(work, { wait: noWait })
    ).rejects.toBe(failure)
    expect(work).toHaveBeenCalledTimes(1)
    expect(noWait).not.toHaveBeenCalled()
  })

  it('asks canRetry again after the wait, and stops if the run ended in it', async () => {
    let current = true
    const work = jest.fn().mockRejectedValue(lost('40001'))
    const wait = jest.fn(async () => {
      current = false
    })
    await expect(
      retrySerializationFailures(work, { canRetry: () => current, wait })
    ).rejects.toMatchObject({ code: '40001' })
    expect(work).toHaveBeenCalledTimes(1)
    expect(wait).toHaveBeenCalledTimes(1)
  })

  it('stops when canRetry says no', async () => {
    const work = jest.fn().mockRejectedValue(lost('40001'))
    await expect(
      retrySerializationFailures(work, { canRetry: () => false, wait: noWait })
    ).rejects.toMatchObject({ code: '40001' })
    expect(work).toHaveBeenCalledTimes(1)
  })
})

it('isSerializationFailure matches only 40001 and 40P01', () => {
  expect(isSerializationFailure({ code: '40001' })).toBe(true)
  expect(isSerializationFailure({ code: '40P01' })).toBe(true)
  expect(isSerializationFailure({ code: '55P03' })).toBe(false)
  expect(isSerializationFailure(new Error('40001'))).toBe(false)
  expect(isSerializationFailure(null)).toBe(false)
  expect(isSerializationFailure('40001')).toBe(false)
})

it('formatDuration', () => {
  expect(formatDuration(0)).toBe('0s')
  expect(formatDuration(59_400)).toBe('59s')
  expect(formatDuration(60_000)).toBe('1m')
  expect(formatDuration(90_000)).toBe('1m 30s')
  expect(formatDuration(2 * 3600_000)).toBe('2h')
  expect(formatDuration(2 * 3600_000 + 5 * MIN)).toBe('2h 5m')
})
