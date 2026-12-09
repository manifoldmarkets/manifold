import { formatApiCall, formatApiUrlWithParams, unauthedApi } from './api'

const path = 'market/:contractId/liquidity-withdrawal-preview' as const

describe('the URL of a call', () => {
  it("puts the path's params in and leaves the caller's params as they are", () => {
    const params = { contractId: 'market1', amount: 5 }
    const first = formatApiCall(path, params)
    expect(first.url).toMatch(
      /\/market\/market1\/liquidity-withdrawal-preview$/
    )
    expect(first.rest).toEqual({ amount: 5 })
    expect(params).toEqual({ contractId: 'market1', amount: 5 })
    // The same params again (a refresh) make the same URL.
    expect(formatApiCall(path, params).url).toBe(first.url)
    expect(formatApiUrlWithParams(path, params)).toBe(first.url)
  })

  it('carries the id on the first request and on one made again with the same params (the GPT reviewer: the modal)', async () => {
    const urls: string[] = []
    const fetch = jest.fn(async (req: Request) => {
      urls.push(req.url)
      return { ok: true, json: async () => ({}) } as Response
    })
    const saved = global.fetch
    global.fetch = fetch as unknown as typeof global.fetch
    try {
      const params = { contractId: 'market1', amount: 5 }
      await unauthedApi(path, params)
      await unauthedApi(path, params)
    } finally {
      global.fetch = saved
    }
    expect(urls).toHaveLength(2)
    for (const url of urls) {
      expect(url).toMatch(/\/market\/market1\/liquidity-withdrawal-preview\?/)
      expect(url).not.toContain(':contractId')
      expect(new URL(url).searchParams.get('amount')).toBe('5')
      expect(new URL(url).searchParams.get('contractId')).toBeNull()
    }
  })
})
