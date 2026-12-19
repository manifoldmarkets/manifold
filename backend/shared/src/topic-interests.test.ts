import { HOUR_MS, MINUTE_MS } from 'common/util/time'

const mockPg = {
  manyOrNone: jest.fn<Promise<{ id: string; topic_score: number }[]>, []>(),
  multi: jest.fn().mockResolvedValue([[], [], []]),
}
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => mockPg,
  pgp: { as: { format: (clause: string) => clause } },
}))
jest.mock('shared/monitoring/log', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('shared/monitoring/metrics', () => ({ metrics: { inc: jest.fn() } }))
jest.mock('shared/redis/cache', () => ({
  cacheMGetJson: async () => [undefined],
  cacheSetManyJson: jest.fn(),
}))

beforeEach(() => {
  jest.resetModules()
  jest.clearAllMocks()
  mockPg.manyOrNone.mockReset()
  jest.useFakeTimers({ doNotFake: ['setImmediate'] })
})
afterEach(() => jest.useRealTimers())

// Cross a real event-loop turn so Jest observes any unhandled rejection.
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

test('serves stale topics and retries one minute after a background failure', async () => {
  const { buildUserInterestsCache } = await import('./topic-interests')
  const { log } = await import('shared/monitoring/log')
  const error = new Error('query timeout')
  let rejectRefresh!: (error: Error) => void
  mockPg.manyOrNone
    .mockResolvedValueOnce([{ id: 'old', topic_score: 1 }])
    .mockImplementationOnce(
      () => new Promise((_, reject) => (rejectRefresh = reject))
    )
    .mockResolvedValueOnce([{ id: 'new', topic_score: 2 }])

  await buildUserInterestsCache(['warm'])
  jest.advanceTimersByTime(HOUR_MS + 1)
  await buildUserInterestsCache(['stale'])
  await buildUserInterestsCache(['concurrent'])
  expect(mockPg.multi).toHaveBeenLastCalledWith(expect.any(String), [
    'concurrent',
    ['old'],
  ])
  expect(mockPg.manyOrNone).toHaveBeenCalledTimes(2)

  jest.advanceTimersByTime(MINUTE_MS)
  rejectRefresh(error)
  await nextTurn()
  expect(log.error).toHaveBeenCalledTimes(1)
  expect(log.error).toHaveBeenCalledWith(expect.any(String), { error })

  jest.advanceTimersByTime(MINUTE_MS - 1)
  await buildUserInterestsCache(['backoff'])
  expect(mockPg.multi).toHaveBeenLastCalledWith(expect.any(String), [
    'backoff',
    ['old'],
  ])
  expect(mockPg.manyOrNone).toHaveBeenCalledTimes(2)

  jest.advanceTimersByTime(1)
  await buildUserInterestsCache(['retry'])
  expect(mockPg.manyOrNone).toHaveBeenCalledTimes(3)
  await nextTurn()
  jest.advanceTimersByTime(HOUR_MS)
  await buildUserInterestsCache(['fresh'])
  expect(mockPg.multi).toHaveBeenLastCalledWith(expect.any(String), [
    'fresh',
    // The refresh adds to the topics already held.
    ['old', 'new'],
  ])
  expect(mockPg.manyOrNone).toHaveBeenCalledTimes(3)
})

test('concurrent first loads share the failure and back off before retrying', async () => {
  const { buildUserInterestsCache } = await import('./topic-interests')
  const error = new Error('initial query timeout')
  mockPg.manyOrNone
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce([{ id: 'new', topic_score: 2 }])

  const results = await Promise.allSettled([
    buildUserInterestsCache(['first']),
    buildUserInterestsCache(['second']),
  ])
  expect(results).toEqual(Array(2).fill({ status: 'rejected', reason: error }))
  await expect(buildUserInterestsCache(['backoff'])).rejects.toBe(error)
  expect(mockPg.manyOrNone).toHaveBeenCalledTimes(1)
  expect(mockPg.multi).not.toHaveBeenCalled()

  jest.advanceTimersByTime(MINUTE_MS)
  await buildUserInterestsCache(['retry'])
  expect(mockPg.manyOrNone).toHaveBeenCalledTimes(2)
  expect(mockPg.multi).toHaveBeenLastCalledWith(expect.any(String), [
    'retry',
    ['new'],
  ])
})
