import { DAY_MS, MINUTE_MS } from 'common/util/time'

jest.mock('./utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))

const LIST = 'https://api.mailgun.net/v3/mg.manifold.markets/bounces'

const page = (addresses: string[], next?: string) =>
  ({
    ok: true,
    json: async () => ({
      items: addresses.map((address) => ({ address })),
      paging: { next },
    }),
  } as Response)

describe('getBouncedEmails', () => {
  const fetchMock = jest.fn()
  let getBouncedEmails: () => Promise<Set<string>>

  beforeEach(() => {
    jest.useFakeTimers()
    fetchMock.mockReset()
    global.fetch = fetchMock
    // The list is kept in the module, so each test starts with a new one.
    jest.isolateModules(() => {
      const fresh = jest.requireActual('./mailgun-bounces')
      getBouncedEmails = fresh.getBouncedEmails
    })
  })
  afterEach(() => jest.useRealTimers())

  it('reads every page, in lower case', async () => {
    fetchMock
      .mockResolvedValueOnce(page(['One@Example.com'], `${LIST}?page=next&a=1`))
      .mockResolvedValueOnce(page(['two@example.com'], `${LIST}?page=next&a=2`))
      .mockResolvedValueOnce(page([], `${LIST}?page=next&a=3`))

    expect([...(await getBouncedEmails())]).toEqual([
      'one@example.com',
      'two@example.com',
    ])
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${LIST}?limit=1000`,
      `${LIST}?page=next&a=1`,
      `${LIST}?page=next&a=2`,
    ])
  })

  it('keeps the list for a day', async () => {
    fetchMock.mockImplementation(async () => page([]))
    await getBouncedEmails()
    await getBouncedEmails()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(DAY_MS)
    await getBouncedEmails()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('skips nobody when Mailgun fails part of the way, and tries again later', async () => {
    fetchMock
      .mockResolvedValueOnce(page(['one@example.com'], `${LIST}?page=next`))
      .mockResolvedValueOnce({ ok: false, status: 500 })
    expect((await getBouncedEmails()).size).toBe(0)
    expect((await getBouncedEmails()).size).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    jest.advanceTimersByTime(10 * MINUTE_MS)
    fetchMock
      .mockResolvedValueOnce(page(['one@example.com'], `${LIST}?page=next`))
      .mockResolvedValueOnce(page([]))
    expect((await getBouncedEmails()).size).toBe(1)
  })

  it('does not send the key to another site', async () => {
    fetchMock.mockResolvedValueOnce(
      page(['one@example.com'], 'https://example.com/bounces')
    )
    expect((await getBouncedEmails()).size).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
