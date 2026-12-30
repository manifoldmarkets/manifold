import { BinaryContract } from './contract'
import { getContractParams, OPTIONAL_PART_TIMEOUT_MS } from './contract-params'
import { getBetPointsAndLatestBetTime, getTotalBetCount } from './bets'
import { getContractMetricsCount } from './supabase/contract-metrics'
import { unauthedApi } from './util/api'
import { getNumContractComments } from 'web/lib/supabase/comments'

// A market page is built from about a dozen reads. These pin which of them it
// can be built without, and that a rebuild of a page that is already up still
// fails as a whole, so that page stays.
jest.mock('web/lib/supabase/comments', () => ({
  getNumContractComments: jest.fn(),
}))
jest.mock('./bets', () => ({
  getBetPointsAndLatestBetTime: jest.fn(),
  getTotalBetCount: jest.fn(),
}))
jest.mock('./util/api', () => ({ unauthedApi: jest.fn() }))
jest.mock('./supabase/contract-metrics', () => ({
  getContractMetricsCount: jest.fn(),
  getTopContractMetrics: jest.fn(async () => []),
}))
jest.mock('./supabase/comments', () => ({
  getRecentTopLevelCommentsAndReplies: jest.fn(async () => [
    { id: 'c1' },
    { id: 'c2' },
  ]),
  getPinnedComments: jest.fn(async () => []),
}))
jest.mock('./supabase/chart-annotations', () => ({
  getChartAnnotations: jest.fn(async () => []),
}))
jest.mock('./supabase/groups', () => ({
  getTopicsOnContract: jest.fn(async () => []),
}))
jest.mock('./supabase/dashboards', () => ({
  getDashboardsToDisplayOnContract: jest.fn(async () => []),
}))
jest.mock('./contract-seo', () => ({ getContractOGProps: () => ({}) }))

const contract = {
  id: 'market',
  slug: 'market',
  question: 'Will it?',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  createdTime: 1_000,
  lastBetTime: 2_000,
  uniqueBettorCount: 2,
  creatorId: 'creator',
} as unknown as BinaryContract

const db = {} as Parameters<typeof getContractParams>[1]
const points = jest.mocked(getBetPointsAndLatestBetTime)
const commentCount = jest.mocked(getNumContractComments)
const holderCount = jest.mocked(getContractMetricsCount)

const build = (allowMissingParts: boolean) =>
  getContractParams({ ...contract }, db, { allowMissingParts })

describe('getContractParams when a read fails', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    points.mockResolvedValue({
      points: [{ x: 2_000, y: 0.6, answerId: undefined as any }],
      latestBetTime: 2_000,
    })
    commentCount.mockResolvedValue(40)
    holderCount.mockResolvedValue(7)
    jest.mocked(getTotalBetCount).mockResolvedValue(3)
    jest
      .mocked(unauthedApi)
      .mockImplementation((async (path: string) =>
        path === 'bets'
          ? [{ createdTime: 2_000 }]
          : { marketsFromEmbeddings: [] }) as any)
  })
  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  test('nothing is missing when every read works', async () => {
    const params = await build(true)
    expect(params.isMissingParts).toBeUndefined()
    expect(params.isMissingPoints).toBeUndefined()
    expect(params.totalComments).toBe(40)
    expect(params.totalCommentsUnknown).toBeUndefined()
    expect(params.totalPositions).toBe(7)
    expect(params.pointsLatestBetTime).toBe(2_000)
    expect(params.pointsString).not.toBe('')
  })

  test('is built without the chart points', async () => {
    points.mockRejectedValue(new Error('An unexpected error occurred.'))
    const params = await build(true)
    expect(params.isMissingParts).toBe(true)
    expect(params.isMissingPoints).toBe(true)
    expect(params.pointsString).toBe('')
    expect(params.pointsLatestBetTime).toBeUndefined()
    expect(params.totalComments).toBe(40)
  })

  test('is built without the counts', async () => {
    commentCount.mockRejectedValue({ message: '' })
    holderCount.mockRejectedValue({ message: '' })
    const params = await build(true)
    expect(params.isMissingParts).toBe(true)
    // The chart is there, so the page may draw it.
    expect(params.isMissingPoints).toBeUndefined()
    expect(params.totalComments).toBe(2)
    expect(params.totalCommentsUnknown).toBe(true)
    expect(params.totalPositions).toBe(0)
  })

  test('a market without a chart is not missing its points', async () => {
    const params = await getContractParams(
      { ...contract, mechanism: 'none', outcomeType: 'POLL' } as any,
      db,
      { allowMissingParts: true }
    )
    expect(params.isMissingPoints).toBeUndefined()
  })

  test('stops waiting for chart points at the time limit', async () => {
    jest.useFakeTimers()
    points.mockReturnValue(new Promise(() => {}))
    const params = build(true)
    jest.advanceTimersByTime(OPTIONAL_PART_TIMEOUT_MS)
    expect((await params).isMissingParts).toBe(true)
  })

  test.each([
    ['chart points', points],
    ['comment count', commentCount],
    ['holder count', holderCount],
  ])('fails on the %s when parts may not be missing', async (_, read) => {
    const error = new Error('timed out')
    read.mockRejectedValue(error)
    await expect(build(false)).rejects.toBe(error)
  })

  test('fails on a read the page needs', async () => {
    jest.mocked(unauthedApi).mockRejectedValue(new Error('down'))
    await expect(build(true)).rejects.toThrow('down')
  })
})
