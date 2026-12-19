import { getWrapped } from 'api/get-wrapped'
import { WrappedStats } from 'common/wrapped'
import { getStoredWrapped } from './wrapped-store'

jest.mock('./wrapped-store', () => ({ getStoredWrapped: jest.fn() }))
jest.mock('./init', () => ({ createSupabaseDirectClient: () => ({}) }))
jest.mock('api/helpers/endpoint', () => ({
  requireSignedInSession: jest.fn(),
  APIError: Error,
}))

const request = () =>
  getWrapped(
    { year: 2026 },
    { uid: 'alice' } as Parameters<typeof getWrapped>[1],
    {} as Parameters<typeof getWrapped>[2]
  )

afterEach(() => {
  jest.useRealTimers()
  jest.clearAllMocks()
})

it('returns pending at eight seconds and awaits the same job after sending', async () => {
  jest.useFakeTimers()
  let finish!: (value: WrappedStats) => void
  const job = new Promise<WrappedStats>((resolve) => {
    finish = resolve
  })
  jest.mocked(getStoredWrapped).mockReturnValueOnce(job)
  const sent = jest.fn()
  const response = request().then((value) => {
    sent()
    return value
  })
  jest.advanceTimersByTime(7999)
  expect(sent).not.toHaveBeenCalled()
  jest.advanceTimersByTime(1)
  const result = await response
  if (!('continue' in result)) throw Error('Missing continuation')
  expect(result.result).toEqual({ status: 'pending' })
  const done = result.continue()
  finish({ year: 2026, ally: null, rival: null } as WrappedStats)
  await done
  expect(getStoredWrapped).toHaveBeenCalledTimes(1)
  expect(getStoredWrapped).toHaveBeenCalledWith({}, 'alice', 2026)
})

it('returns fast results directly and cancels the deadline', async () => {
  jest.useFakeTimers()
  const stats = {
    year: 2026,
    ally: null,
    rival: null,
    favorite: null,
    best: null,
    worst: null,
    longshot: null,
    biggestCreation: null,
  } as WrappedStats
  jest.mocked(getStoredWrapped).mockResolvedValueOnce(stats)
  expect(await request()).toEqual(stats)
  expect(jest.getTimerCount()).toBe(0)
  jest.mocked(getStoredWrapped).mockResolvedValueOnce({ status: 'pending' })
  expect(await request()).toEqual({ status: 'pending' })
})
