import { isSportsBdlEnabled } from 'common/bdl/rollout'
jest.mock('common/bdl/rollout', () => ({
  isSportsBdlEnabled: jest.fn(() => true),
}))
jest.mock('./bdl/dev-admission', () => ({
  sendDevBdlRequest: jest.fn(
    async (
      _league: string,
      enabled: () => Promise<boolean>,
      send: () => Promise<unknown>
    ) => {
      if (!(await enabled()))
        throw new Error('[sports-bdl-client] League disabled')
      return send()
    }
  ),
}))
import { isProd } from 'shared/utils'
import { getCompetitionSwitches } from './supabase/sports-competition-switches'
import { calendarPhaseKey, SPORTS_CALENDAR } from 'common/sports-calendar'
jest.mock('./supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('./supabase/sports-competition-switches', () => ({
  getCompetitionSwitches: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  isProd: jest.fn(() => true),
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))

import {
  getF1DriverStandings,
  getF1Events,
  getF1SessionResults,
  getF1Sessions,
  getF1ClientStatus,
} from './balldontlie-f1-client'
import {
  countLogLine,
  drainLogCounts,
  enableLogCounting,
} from './monitoring/log-counts'

type Call = { url: URL; headers: Record<string, string> }

const calls = (): Call[] =>
  jest.mocked(global.fetch).mock.calls.map(([url, init]) => ({
    url: new URL(url as string),
    headers: (init as RequestInit).headers as Record<string, string>,
  }))

const page = (data: unknown[], next_cursor?: string | number | null) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => ({ data, meta: { per_page: 100, next_cursor } }),
})

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(isProd).mockReturnValue(true)
  jest.mocked(isSportsBdlEnabled).mockReturnValue(true)
  process.env.BALLDONTLIE_API_KEY = 'test-key'
  global.fetch = jest
    .fn()
    .mockResolvedValue(page([])) as unknown as typeof fetch
})

it('sends the key as a bare Authorization header and asks for full pages', async () => {
  await getF1Events(2026)
  const [call] = calls()
  expect(call.url.origin + call.url.pathname).toBe(
    'https://api.balldontlie.io/f1/v1/events'
  )
  expect(call.url.searchParams.get('season')).toBe('2026')
  expect(call.url.searchParams.get('per_page')).toBe('100')
  expect(call.headers.Authorization).toBe('test-key')
})

it('follows the cursor until the last page and concatenates the data', async () => {
  jest
    .mocked(global.fetch)
    .mockResolvedValueOnce(page([{ id: 1 }, { id: 2 }], 'c2') as Response)
    .mockResolvedValueOnce(page([{ id: 3 }], 77) as Response)
    .mockResolvedValueOnce(page([{ id: 4 }], null) as Response)
  const standings = await getF1DriverStandings(2026)
  expect(standings.map((s) => s.id)).toEqual([1, 2, 3, 4])
  const cursors = calls().map((c) => c.url.searchParams.get('cursor'))
  expect(cursors).toEqual([null, 'c2', '77'])
})

it('passes array filters the way the API reads them', async () => {
  await getF1Sessions([42, 43])
  expect(calls()[0].url.searchParams.getAll('event_ids[]')).toEqual([
    '42',
    '43',
  ])
  await getF1SessionResults(420)
  expect(calls()[1].url.pathname).toBe('/f1/v1/session_results')
  expect(calls()[1].url.searchParams.getAll('session_ids[]')).toEqual(['420'])
})

it('asks for no sessions without event ids', async () => {
  expect(await getF1Sessions([])).toEqual([])
  expect(global.fetch).not.toHaveBeenCalled()
})

it('explains a 401 as a key or plan problem', async () => {
  jest.mocked(global.fetch).mockResolvedValueOnce({
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
  } as Response)
  await expect(getF1SessionResults(420)).rejects.toThrow(
    /401.*plan without this endpoint/
  )
})

it('refuses a response without a data array', async () => {
  jest.mocked(global.fetch).mockResolvedValueOnce({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ error: 'nope' }),
  } as Response)
  await expect(getF1Events(2026)).rejects.toThrow('no data array')
})

it('stops a runaway cursor', async () => {
  jest
    .mocked(global.fetch)
    .mockResolvedValue(page([{ id: 1 }], 'again') as Response)
  await expect(getF1Events(2026)).rejects.toThrow('more than 10 pages')
  expect(global.fetch).toHaveBeenCalledTimes(10)
})

it('reports whether a key is configured without throwing', () => {
  expect(getF1ClientStatus()).toBe('ready')
  delete process.env.BALLDONTLIE_API_KEY
  expect(getF1ClientStatus()).toBe('missing-key')
})

it('keeps prod F1 available while blocking dev transport with the rollout or F1 phases off', async () => {
  jest.mocked(isSportsBdlEnabled).mockReturnValue(false)
  expect(getF1ClientStatus()).toBe('ready')
  await getF1Events(2026)
  jest.mocked(isProd).mockReturnValue(false)
  expect(getF1ClientStatus()).toBe('rollout-disabled')
  await expect(getF1Events(2026)).rejects.toThrow('League disabled')
  expect(getCompetitionSwitches).not.toHaveBeenCalled()
  jest.mocked(isSportsBdlEnabled).mockReturnValue(true)
  jest.mocked(getCompetitionSwitches).mockResolvedValue({})
  await expect(getF1Events(2026)).rejects.toThrow('League disabled')
  expect(global.fetch).toHaveBeenCalledTimes(1)
})
it('rechecks explicit F1 authorization across pages on dev', async () => {
  jest.mocked(isProd).mockReturnValue(false)
  const f1 = SPORTS_CALENDAR.find((e) => e.provider === 'bdl-f1')!
  jest
    .mocked(getCompetitionSwitches)
    .mockResolvedValueOnce({ [calendarPhaseKey(f1)]: true })
    .mockResolvedValue({})
  jest.mocked(global.fetch).mockResolvedValue(page([], 10) as Response)
  await expect(getF1Events(2026)).rejects.toThrow('League disabled')
  expect(global.fetch).toHaveBeenCalledTimes(1)
})

it('prevents a redirect from spending a second dev slot and preserves legacy prod options', async () => {
  const f1 = SPORTS_CALENDAR.find((e) => e.provider === 'bdl-f1')!
  jest
    .mocked(getCompetitionSwitches)
    .mockResolvedValue({ [calendarPhaseKey(f1)]: true })
  await getF1Events(2026)
  jest.mocked(isProd).mockReturnValue(false)
  await getF1Events(2026)
  const requests = jest.mocked(global.fetch).mock.calls
  expect(requests).toHaveLength(2)
  expect(requests[0][1]).not.toHaveProperty('redirect')
  expect(requests[1][1]).toMatchObject({ redirect: 'error' })
})

it('trims a key stored with a trailing newline, as fetch does, and still sends it', async () => {
  process.env.BALLDONTLIE_API_KEY = ' test-key\r\n'
  await getF1Events(2026)
  expect(calls()[0].headers.Authorization).toBe('test-key')
})

it('still sends a key with a tab inside, which fetch accepts', async () => {
  process.env.BALLDONTLIE_API_KEY = 'test\tkey'
  await getF1Events(2026)
  expect(calls()[0].headers.Authorization).toBe('test\tkey')
})

it('refuses a key with a newline before fetch, naming only the variable (round 8)', async () => {
  const id = '3f2c8a3e-1d2b-4c5d-8e9f-0a1b2c3d4e5f'
  const key = `${id}\nrotated 12/06`
  process.env.BALLDONTLIE_API_KEY = key
  const thrown = await getF1Events(2026).catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Error)
  const message = (thrown as Error).message
  expect(message).toBe(
    'BALLDONTLIE_API_KEY env var has a control character or a non-Latin-1 character'
  )
  expect(global.fetch).not.toHaveBeenCalled()
  // fetch's own error, had the key reached it, repeats the key whole.
  let fetchError = ''
  try {
    new Headers({ Authorization: key })
  } catch (e) {
    fetchError = (e as Error).message
  }
  expect(fetchError).toContain(id)
  // Neither, logged as the F1 job logs it, keeps the key in the digest.
  enableLogCounting()
  try {
    for (const [job, why] of [
      ['ours', message],
      ['fetch', fetchError],
    ])
      countLogLine(
        'error',
        `[sports-f1-resolve] couldn't check session times: ${why}`,
        { job }
      )
    const entries = drainLogCounts()
    expect(entries).toHaveLength(2)
    for (const e of entries) {
      expect(e.sample).not.toContain(id)
      expect(e.label).not.toContain(id)
    }
  } finally {
    enableLogCounting(false)
  }
})
