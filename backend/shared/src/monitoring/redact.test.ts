import { format } from 'node:util'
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
    // Who someone is.
    ['/x?email=ada%40example.com&limit=5', `/x?email=${R}&limit=5`],
    ['/x?phoneNumber=%2B15555550100', `/x?phoneNumber=${R}`],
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

  it.each([
    [
      '/fetch-link-preview',
      'url',
      'https://example.com/unsubscribe?id=u&sig=signature',
    ],
    ['/fetch-link-preview', 'url', 'https://example.com/link/redeemable-slug'],
    [
      '/createcheckoutsession',
      'referer',
      'https://example.com/checkout?token=secret',
    ],
    ['/x', 'other', 'https://user:password@example.com'],
  ])('keeps only the nested origin in %s %s (%s)', (route, name, nested) => {
    const prefix = `${route}?${name}=`
    expect(redactUrl(prefix + encodeURIComponent(nested))).toBe(
      prefix + 'https%3A%2F%2Fexample.com%2F' + R
    )
  })

  it.each([
    'https%3A%2F%2FEXAMPLE.com%3A443',
    'text%20https%3A%2F%2Fexample.com%2Fpath',
    'text%20https://example.com/path%ZZ',
  ])('preserves the original query value %s', (value) => {
    const url = '/fetch-link-preview?url=' + value
    expect(redactUrl(url)).toBe(url)
  })

  it.each([
    'HTTP://[bad-host/private',
    'https://host:invalid-port',
    'https://example.com/path%ZZ',
    'HtTp%3a%2f%2fexample.com%2fprivate%ZZ',
  ])('hides the entire malformed nested URL %s', (value) => {
    expect(redactUrl('/x?%75rl=' + value + '&id=1')).toBe(`/x?%75rl=${R}&id=1`)
  })

  it('keeps currency literals only on leaderboard and txns', () => {
    for (const value of ['MANA', 'CASH', 'LOAN', 'M%24', 'SPICE', 'SHARE']) {
      for (const path of [
        '/v0/leaderboard',
        '/v0/txns',
        'https://example.com/v0/txns',
      ]) {
        const url = `${path}?token=${value}`
        expect(redactUrl(url)).toBe(url)
      }
      expect(redactUrl(`/printfulwebhook?token=${value}`)).toBe(
        `/printfulwebhook?token=${R}`
      )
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

describe('the logger', () => {
  const previousProject = process.env.GOOGLE_CLOUD_PROJECT

  afterEach(() => {
    if (previousProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT
    else process.env.GOOGLE_CLOUD_PROJECT = previousProject
    jest.restoreAllMocks()
  })

  describe.each(['cloud', 'local'])('%s output', (mode) => {
    const capture = (write: (log: typeof import('./log').log) => void) => {
      if (mode === 'cloud') process.env.GOOGLE_CLOUD_PROJECT = 'test-project'
      else delete process.env.GOOGLE_CLOUD_PROJECT
      const output = jest
        .spyOn(console, mode === 'cloud' ? 'log' : 'info')
        .mockImplementation(() => undefined)
      jest.isolateModules(() => {
        write(jest.requireActual<typeof import('./log')>('./log').log)
      })
      expect(output).toHaveBeenCalledTimes(1)
      return String(output.mock.calls[0][0])
    }

    const messageOf = (line: string): string =>
      mode === 'cloud'
        ? JSON.parse(line).message
        : line.slice(line.indexOf(' ') + 1) // skip the local timestamp

    it('uses util.format for a credential-free object argument', () => {
      const obj = {
        deep: { a: { b: { c: 'leaf' } } },
        items: Array.from({ length: 110 }, (_, i) => i),
      }
      const line = capture((log) => log('text', obj))
      expect(messageOf(line)).toBe(format('text', obj))
    })

    it('preserves the stack of an Error argument', () => {
      const error = new Error('upstream failed')
      const line = capture((log) => log('text', error))
      expect(messageOf(line)).toBe(format('text', error))
    })

    it('redacts object arguments before formatting the message', () => {
      const line = capture((log) =>
        log('request', {
          ApiKey: 'outer-key',
          config: { ApiKey: 'inner-key' },
          MerchantID: 'merchant-key',
          userId: 'user123',
        })
      )
      const message = messageOf(line)
      expect(message).toBe(
        format('request', {
          ApiKey: REDACTED,
          config: { ApiKey: REDACTED },
          MerchantID: REDACTED,
          userId: 'user123',
        })
      )
      expect(message).not.toContain('outer-key')
      expect(message).not.toContain('inner-key')
      expect(message).not.toContain('merchant-key')
      expect(message.split(REDACTED)).toHaveLength(4)
    })

    it('preserves JSON object placeholders', () => {
      const line = capture((log) =>
        log('request %j', { ApiKey: 'private-key' })
      )
      expect(messageOf(line)).toBe(format('request %j', { ApiKey: REDACTED }))
    })

    it('preserves %j for a credential-free argument', () => {
      const obj = { error: new Error('upstream failed') }
      const line = capture((log) => log('request %j', obj))
      expect(messageOf(line)).toBe(format('request %j', obj))
    })

    it('preserves util.format output for a credential-free cycle', () => {
      const obj = { self: {} }
      obj.self = obj
      const line = capture((log) => log('cycle', obj))
      expect(messageOf(line)).toBe(format('cycle', obj))
    })

    it('redacts a credential on a cyclic argument', () => {
      const obj = { self: {}, ApiKey: 'cycle-key' }
      obj.self = obj
      const line = capture((log) => log('cycle', obj))
      expect(messageOf(line)).toBe(
        format('cycle', { self: '[Circular]', ApiKey: REDACTED })
      )
      expect(line).not.toContain('cycle-key')
    })

    it('writes the rest of the line when a getter throws', () => {
      const obj = {
        get value() {
          throw new Error('unreadable')
        },
      }
      const line = capture((log) => log('before', obj, 'after'))
      expect(messageOf(line)).toBe('before [unloggable object] after')
    })

    it('prints an object message using String', () => {
      const line = capture((log) => log({ ApiKey: 'object-key' }))
      expect(messageOf(line)).toBe('[object Object]')
    })

    it.each(['argument', 'detail'])(
      'keeps the Error message and stack and redacts its headers as a %s',
      (usage) => {
        const e = Object.assign(new Error('upstream failed'), {
          config: { headers: { Authorization: 'private-auth' } },
        })
        const line = capture((log) => {
          if (usage === 'argument') log('upstream', e)
          else log.info('upstream', { e })
        })
        expect(line).toContain('upstream failed')
        expect(line).toContain('at ')
        expect(line).toContain(REDACTED)
        expect(line).not.toContain('private-auth')
      }
    )

    it('writes cyclic details and redacts sensitive root and nested keys', () => {
      const detail = { ApiKey: 'nested-key', self: {} }
      detail.self = detail
      const line = capture((log) =>
        log.info('cycle', { detail, ApiKey: 'root-key' })
      )
      expect(line).toContain('[Circular]')
      expect(line).toContain(REDACTED)
      expect(line).not.toContain('nested-key')
      expect(line).not.toContain('root-key')
    })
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
