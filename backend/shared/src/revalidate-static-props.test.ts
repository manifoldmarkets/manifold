// How the API asks the web server to rebuild a static page.

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))

import { revalidateStaticProps } from './utils'

const SECRET = 'revalidate-test&secret=+?#'
const previous = {
  API_SECRET: process.env.API_SECRET,
  NEXT_PUBLIC_FIREBASE_ENV: process.env.NEXT_PUBLIC_FIREBASE_ENV,
}

const restoreEnv = () => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

const mockFetch = (...responses: Response[]) => {
  const fetch = jest.spyOn(globalThis, 'fetch')
  for (const response of responses) fetch.mockResolvedValueOnce(response)
  return fetch
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status })

// Everything the logger wrote, whichever console method it used.
const captureConsole = () => {
  const lines: string[] = []
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
  }
  return lines
}

beforeEach(() => {
  process.env.API_SECRET = SECRET
  process.env.NEXT_PUBLIC_FIREBASE_ENV = 'PROD'
})

afterEach(() => {
  restoreEnv()
  jest.restoreAllMocks()
})

it('sends the secret in a header and keeps it out of the URL', async () => {
  const lines = captureConsole()
  const fetch = mockFetch(json(200, { revalidated: true }))

  await revalidateStaticProps('/Alice/a-market')

  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, init] = fetch.mock.calls[0]
  expect(url).toBe(
    'https://manifold.markets/api/v0/revalidate?pathToRevalidate=%2FAlice%2Fa-market'
  )
  expect(String(url)).not.toContain(SECRET)
  expect(init?.headers).toEqual({ 'x-api-secret': SECRET })
  expect(lines.join('\n')).not.toContain(SECRET)
})

it('falls back to the query form only for a web server that predates the header', async () => {
  const lines = captureConsole()
  // The old endpoint requires `apiSecret` in the query and answers 400 without it.
  const fetch = mockFetch(
    json(400, { details: [{ field: 'apiSecret', error: 'Required' }] }),
    json(200, { revalidated: true })
  )

  await revalidateStaticProps('/Alice/a-market')

  expect(fetch).toHaveBeenCalledTimes(2)
  expect(String(fetch.mock.calls[0][0])).not.toContain(SECRET)
  const retry = new URL(String(fetch.mock.calls[1][0]))
  expect([...retry.searchParams]).toEqual([
    ['pathToRevalidate', '/Alice/a-market'],
    ['apiSecret', SECRET],
  ])
  expect(retry.hash).toBe('')
  const out = lines.join('\n')
  expect(out).not.toContain(SECRET)
  expect(out).toContain('did not accept the secret header')
  expect(out).toContain('Revalidated /Alice/a-market')
})

it.each([
  [
    'unrelated JSON',
    json(400, { details: [{ field: 'pathToRevalidate', error: 'Required' }] }),
  ],
  ['HTML', new Response('<html>Bad Request</html>', { status: 400 })],
] as const)(
  'makes one header request for an unrelated 400 (%s)',
  async (_, response) => {
    const lines = captureConsole()
    const fetch = mockFetch(response)
    await revalidateStaticProps('/Alice/a-market')

    expect(fetch).toHaveBeenCalledTimes(1)
    const [url] = fetch.mock.calls[0]
    expect(new URL(String(url)).searchParams.has('apiSecret')).toBe(false)
    expect(String(url)).not.toContain(encodeURIComponent(SECRET))
    expect(lines.join('\n')).toContain('HTTP 400 revalidating /Alice/a-market')
  }
)

it.each([401, 500, 502])(
  'does not resend the secret in the URL after a %i',
  async (status) => {
    const lines = captureConsole()
    const fetch = mockFetch(json(status, { message: 'nope' }))

    await revalidateStaticProps('/Alice/a-market')

    expect(fetch).toHaveBeenCalledTimes(1)
    const out = lines.join('\n')
    expect(out).not.toContain(SECRET)
    expect(out).toContain(`HTTP ${status} revalidating /Alice/a-market`)
  }
)

it('does nothing outside production', async () => {
  process.env.NEXT_PUBLIC_FIREBASE_ENV = 'DEV'
  const fetch = mockFetch()
  await revalidateStaticProps('/Alice/a-market')
  expect(fetch).not.toHaveBeenCalled()
})

it('refuses to call without a secret', async () => {
  delete process.env.API_SECRET
  const fetch = mockFetch()
  await expect(revalidateStaticProps('/Alice/a-market')).rejects.toThrow(
    'missing API_SECRET'
  )
  expect(fetch).not.toHaveBeenCalled()
})
