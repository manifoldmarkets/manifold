import {
  isSensitiveHeaderName,
  isSensitiveParamName,
  REDACTED,
  redactUrl,
} from './redact'

const R = REDACTED

describe('redactUrl', () => {
  it.each([
    // The Printful webhook: the token is the only credential it has.
    ['/printfulwebhook?token=pf-secret', `/printfulwebhook?token=${R}`],
    // A signed unsubscribe link: id and type stay readable, the signature goes.
    [
      '/unsubscribe?id=user1&type=trending_markets&sig=v1.abcDEF_-',
      `/unsubscribe?id=user1&type=trending_markets&sig=${R}`,
    ],
    // The old revalidate form.
    [
      '/api/v0/revalidate?pathToRevalidate=/Alice/a-market&apiSecret=hunter2',
      `/api/v0/revalidate?pathToRevalidate=/Alice/a-market&apiSecret=${R}`,
    ],
    ['/x?key=abc', `/x?key=${R}`],
    ['/x?apiKey=abc&limit=3', `/x?apiKey=${R}&limit=3`],
    ['/x?api_key=abc', `/x?api_key=${R}`],
    ['/x?API-KEY=abc', `/x?API-KEY=${R}`],
    ['/x?x-api-key=abc', `/x?x-api-key=${R}`],
    ['/x?secret=abc', `/x?secret=${R}`],
    ['/x?client_secret=abc', `/x?client_secret=${R}`],
    ['/x?signature=abc', `/x?signature=${R}`],
    ['/x?password=abc', `/x?password=${R}`],
    ['/x?access_token=abc', `/x?access_token=${R}`],
    ['/x?pushToken=abc', `/x?pushToken=${R}`],
    ['/x?authorization=Bearer%20abc', `/x?authorization=${R}`],
    ['/x?jwt=a.b.c', `/x?jwt=${R}`],
    // Every occurrence, wherever it sits.
    ['/x?a=1&token=abc&b=2&token=def', `/x?a=1&token=${R}&b=2&token=${R}`],
    // Array and nested spellings reach the handler under the same name.
    ['/x?token[]=abc', `/x?token[]=${R}`],
    ['/x?token%5B%5D=abc', `/x?token%5B%5D=${R}`],
    ['/x?auth[token]=abc', `/x?auth[token]=${R}`],
    // An encoded name is still the same name.
    ['/x?%74oken=abc', `/x?%74oken=${R}`],
    // A value with '=' in it is one value.
    ['/x?token=abc=def==', `/x?token=${R}`],
    // An empty value still reads as redacted, never as the secret.
    ['/x?token=', `/x?token=${R}`],
    // Full URLs, and a fragment after the query.
    [
      'https://example.com/a/b?key=abc&q=1#frag',
      `https://example.com/a/b?key=${R}&q=1#frag`,
    ],
  ])('%s', (url, expected) => {
    expect(redactUrl(url)).toBe(expected)
  })

  it.each([
    '/v0/markets',
    '/v0/markets?limit=10&sort=created-time',
    '/v0/search-markets?term=will%20the%20token%20launch',
    // Names that only contain a listed word are left alone.
    '/x?keys[]=a:b&keys[]=c:d',
    '/x?sortKey=score&monkey=1&tokens=5',
    // A bare name has no value to hide.
    '/x?token',
    // Malformed escapes are passed through, not thrown on.
    '/x?a=%E0%A4%A&b=%',
    '/path/with/token=in-the-path',
    '',
  ])('leaves %s unchanged', (url) => {
    expect(redactUrl(url)).toBe(url)
  })

  it('keeps the public currency values of `token`, and nothing else', () => {
    for (const value of ['MANA', 'CASH', 'LOAN', 'M%24', 'SPICE']) {
      const url = `/v0/leaderboard?kind=profit&token=${value}`
      expect(redactUrl(url)).toBe(url)
    }
    expect(redactUrl('/v0/txns?token=mana')).toBe(`/v0/txns?token=${R}`)
    expect(redactUrl('/v0/txns?token=MANA1')).toBe(`/v0/txns?token=${R}`)
    // Only the parameter named exactly `token` has public values.
    expect(redactUrl('/x?pushToken=MANA')).toBe(`/x?pushToken=${R}`)
  })

  it('never returns the secret for a hostile query string', () => {
    const secret = 'S3CR3T-value'
    for (const url of [
      `/x?token=${secret}&token=${secret}`,
      `/x?&&token=${secret}&`,
      `/x?TOKEN=${secret}`,
      `/x?to%6Ben=${secret}`,
      `/x?token=${secret}#token=other`,
    ]) {
      expect(redactUrl(url)).not.toContain(secret)
    }
  })
})

describe('names', () => {
  it('matches parameter names by exact word or listed ending', () => {
    for (const name of ['token', 'Key', 'sig', 'apiSecret', 'id_token'])
      expect(isSensitiveParamName(name)).toBe(true)
    for (const name of ['id', 'type', 'term', 'keys', 'limit', 'tokens'])
      expect(isSensitiveParamName(name)).toBe(false)
  })

  it('matches credential headers exactly, in any case', () => {
    for (const name of [
      'Authorization',
      'authorization',
      'Cookie',
      'X-API-Key',
      'x-api-secret',
    ])
      expect(isSensitiveHeaderName(name)).toBe(true)
    for (const name of ['content-type', 'user-agent', 'key', 'token', 'x'])
      expect(isSensitiveHeaderName(name)).toBe(false)
  })
})

describe('the structured (GCP) logger', () => {
  const previousProject = process.env.GOOGLE_CLOUD_PROJECT

  afterEach(() => {
    if (previousProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT
    else process.env.GOOGLE_CLOUD_PROJECT = previousProject
    jest.restoreAllMocks()
  })

  it('replaces credential headers wherever they appear in a log entry', () => {
    process.env.GOOGLE_CLOUD_PROJECT = 'test-project'
    const lines: string[] = []
    jest.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line))
    })
    jest.isolateModules(() => {
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const { log } = require('./log') as typeof import('./log')
      log.error('upstream call failed', {
        headers: {
          Authorization: 'Bearer abc.def.ghi',
          'X-API-Key': 'k-123',
          cookie: 'session=s-456',
          'content-type': 'application/json',
        },
        // An HTTP client error that carries the request it made.
        error: Object.assign(new Error('boom'), {
          config: { headers: { authorization: 'Basic dXNlcjpwYXNz' } },
        }),
        status: 502,
      })
    })

    expect(lines).toHaveLength(1)
    for (const secret of ['abc.def.ghi', 'k-123', 's-456', 'dXNlcjpwYXNz'])
      expect(lines[0]).not.toContain(secret)
    const entry = JSON.parse(lines[0])
    expect(entry.headers).toEqual({
      Authorization: REDACTED,
      'X-API-Key': REDACTED,
      cookie: REDACTED,
      'content-type': 'application/json',
    })
    expect(entry.error.config.headers.authorization).toBe(REDACTED)
    // Everything else is written as before.
    expect(entry.message).toBe('upstream call failed')
    expect(entry.severity).toBe('ERROR')
    expect(entry.status).toBe(502)
    expect(entry.error.message).toBe('boom')
  })
})
