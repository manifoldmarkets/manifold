jest.mock('./supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))

import { log } from './monitoring/log'
import {
  countLogLine,
  DIGEST_TAG,
  drainLogCounts,
  enableLogCounting,
  logGroupLabel,
  OPS_LOG_COUNTS_TAG,
  prodAlertPolicyFor,
  redactPrivate,
  restoreLogCounts,
  runAsLogCountFlush,
} from './monitoring/log-counts'
import { withMonitoringContext } from './monitoring/context'
import { buildOpsDigest, flushLogCounts, OpsLogCountRow } from './ops-digest'
import { SupabaseDirectClient } from './supabase/init'

const HOUR = 3600_000
const T0 = Date.parse('2026-12-06T10:15:00Z')
const iso = (s: string) => new Date(Date.parse(s)).toISOString()

beforeEach(() => {
  drainLogCounts()
  enableLogCounting(true)
})
afterEach(() => {
  enableLogCounting(false)
  drainLogCounts()
  jest.restoreAllMocks()
})

describe('logGroupLabel', () => {
  it('uses the leading [prefix]', () => {
    expect(logGroupLabel('[sports-bdl-major] settlement failed for x')).toBe(
      '[sports-bdl-major]'
    )
    expect(logGroupLabel('  [oracle-feeds] btc: tick failed\nstack')).toBe(
      '[oracle-feeds]'
    )
  })
  it('otherwise normalises ids, numbers, paths, urls and quoted text', () => {
    expect(logGroupLabel('HTTP 500 POST /v0/market/abc123xyz/bet')).toBe(
      'HTTP N POST /…'
    )
    expect(
      logGroupLabel(
        'pgPromise background error for user zxcv1234qwer: "duplicate key" at https://x.y/z'
      )
    ).toBe('pgPromise background error for user <id>: "…" at <url>')
    expect(logGroupLabel('[not a prefix] x')).toBe('[not a prefix] x')
    expect(logGroupLabel('')).toBe('(empty message)')
    expect(logGroupLabel('x'.repeat(200))).toHaveLength(80)
  })
})

it('prodAlertPolicyFor mirrors the prod email policies', () => {
  expect(prodAlertPolicyFor('[x] Error during job execution.')).toBe(
    'job crashed'
  )
  expect(prodAlertPolicyFor('[sports-odds-resolve] game: failed')).toBe(
    'sports pipeline'
  )
  expect(prodAlertPolicyFor('[the-odds-api] quota low')).toBe('sports pipeline')
  expect(prodAlertPolicyFor('[sports-live] push failed')).toBeUndefined()
  expect(prodAlertPolicyFor('[oracle-feeds] btc: stale')).toBe('oracle feeds')
  expect(
    prodAlertPolicyFor('[oracle-feeds] uk-grid-carbon: stale')
  ).toBeUndefined()
  expect(prodAlertPolicyFor('[update-perps] x')).toBe('update-perps')
  expect(prodAlertPolicyFor('pgPromise background error')).toBeUndefined()
})

describe('countLogLine', () => {
  it('counts nothing until a process enables it', () => {
    enableLogCounting(false)
    countLogLine('error', '[x] boom', {}, T0)
    expect(drainLogCounts()).toEqual([])
  })

  it('counts every ERROR and only digest-tagged WARNINGs, by hour, level, job and label', () => {
    countLogLine('error', '[sports-odds-resolve] a: failed', { job: 'j' }, T0)
    countLogLine(
      'error',
      '[sports-odds-resolve] b: failed',
      { job: 'j' },
      T0 + 60_000
    )
    countLogLine(
      'warn',
      '[sports-odds-resolve] c: slow',
      { job: 'j', ...DIGEST_TAG },
      T0
    )
    countLogLine('warn', '[sports-odds-resolve] untagged', { job: 'j' }, T0)
    countLogLine('info', '[sports-odds-resolve] info', { digest: true }, T0)
    countLogLine(
      'error',
      'HTTP 500 GET /v0/x',
      { baseEndpoint: 'market' },
      T0 + HOUR
    )
    const counts = drainLogCounts()
    expect(counts).toEqual([
      {
        hour: Date.parse('2026-12-06T10:00:00Z'),
        key: 'error|j|[sports-odds-resolve]',
        level: 'error',
        job: 'j',
        label: '[sports-odds-resolve]',
        count: 2,
        alertedCount: 2,
        firstAt: T0,
        lastAt: T0 + 60_000,
        sample: '[sports-odds-resolve] a: failed',
      },
      expect.objectContaining({
        key: 'warn|j|[sports-odds-resolve]',
        count: 1,
        alertedCount: 0,
      }),
      expect.objectContaining({
        hour: Date.parse('2026-12-06T11:00:00Z'),
        key: 'error|market|HTTP N GET /…',
        job: 'market',
        alertedCount: 0,
      }),
    ])
    expect(drainLogCounts()).toEqual([])
  })

  it('counts lines written through the logger, with their monitoring context', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    await withMonitoringContext(
      { job: 'update-oracle-feeds', traceId: 't' },
      async () => {
        log.error('[oracle-feeds] btc: tick failed')
        log.warn('[oracle-feeds] btc: slow', DIGEST_TAG)
        log.warn('[oracle-feeds] not for the digest')
        log.info('[oracle-feeds] fine')
      }
    )
    expect(
      drainLogCounts().map((c) => [c.key, c.count, c.alertedCount])
    ).toEqual([
      ['error|update-oracle-feeds|[oracle-feeds]', 1, 1],
      ['warn|update-oracle-feeds|[oracle-feeds]', 1, 0],
    ])
  })

  it('folds new groups into one (other) group past 1,000', () => {
    for (let i = 0; i < 1000; i++)
      countLogLine('error', `[g${i}] x`, { job: 'j' }, T0)
    countLogLine('error', '[g0] again', { job: 'j' }, T0)
    countLogLine('error', '[new-a] x', { job: 'j' }, T0)
    countLogLine('error', '[new-b] x', { job: 'k' }, T0)
    const counts = drainLogCounts()
    expect(counts).toHaveLength(1001)
    expect(counts.find((c) => c.label === '[g0]')?.count).toBe(2)
    expect(counts.find((c) => c.label === '(other)')).toMatchObject({
      key: 'error||(other)',
      job: '',
      count: 2,
      sample: '[new-a] x',
    })
  })

  it('restoreLogCounts merges unsaved counts back in', () => {
    countLogLine('error', '[x] first', {}, T0)
    const unsaved = drainLogCounts()
    countLogLine('error', '[x] second', {}, T0 + 60_000)
    restoreLogCounts(unsaved)
    expect(drainLogCounts()).toEqual([
      expect.objectContaining({
        key: 'error||[x]',
        count: 2,
        firstAt: T0,
        lastAt: T0 + 60_000,
        sample: '[x] first',
      }),
    ])
  })
})

describe('what a flush can store (Codex #21, #22)', () => {
  it('takes NUL bytes out of the sample, the label and the job', () => {
    countLogLine('error', 'bad\u0000 line\u0000', { job: 'job\u0000-a' }, T0)
    const [e] = drainLogCounts()
    expect(e.sample).toBe('bad line')
    expect(e.label).toBe('bad line')
    expect(e.job).toBe('job-a')
    expect(e.key).not.toContain('\u0000')
  })

  it('caps the job, and labels a huge message from its start, quickly', () => {
    const huge = 'x-1'.repeat(300_000) + ' tail'
    const started = Date.now()
    const label = logGroupLabel(huge)
    expect(Date.now() - started).toBeLessThan(200)
    expect(label.length).toBeLessThanOrEqual(80)
    countLogLine('error', huge, { baseEndpoint: 'e'.repeat(10_000) }, T0)
    const [e] = drainLogCounts()
    expect(e.job.length).toBe(200)
    expect(e.sample.length).toBe(500)
  })
})

describe('private values in samples and labels (round 3)', () => {
  it('keeps tokens, emails, keys and long hex or base64 out of what is stored', () => {
    const fcm =
      'dXyZ0aBcDeFgHiJkLmNoPq:APA91bHun4MxP5egoKMwt2KZFBaFUH-1RYqx9eB7vC3dEfGhIjKlMn'
    const line = [
      'Push to ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx] failed',
      'for tod@example.com',
      `fcm ${fcm}`,
      'Authorization: Bearer sk_live_abcdefghijklmnop',
      'url https://api.example.com/v1?api_key=abcd1234efgh5678&x=1',
      'query /v1?api_key=abcd1234efgh5678&x=1',
      'hash 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      'stripe rk_live_51HxYzAbCdEfGh',
      'kept: contract abcd1234ef and trace 3f2c8a3e-1d2b-4c5d-8e9f-0a1b2c3d4e5f',
      'and /market/will-the-federal-reserve-cut-rates-before-march-2027',
    ].join('\n')
    countLogLine('error', line, {}, T0)
    countLogLine(
      'error',
      'Mailer refused bob.smith+x@corp.example.org now',
      {},
      T0
    )
    const [e, mailer] = drainLogCounts()
    for (const secret of [
      'xxxxxxxxxxxxxxxxxxxxxx',
      'tod@example.com',
      'APA91bHun4MxP5egoKMwt2KZFBaFUH',
      'sk_live_abcdefghijklmnop',
      'abcd1234efgh5678',
      '9f86d081884c7d659a2feaa0c55ad015',
      'rk_live_51HxYzAbCdEfGh',
    ])
      expect(e.sample).not.toContain(secret)
    expect(e.sample).toContain('<push-token>')
    expect(e.sample).toContain('<email>')
    expect(e.sample).toContain('Authorization: <redacted>')
    expect(e.sample).toContain('url https://api.example.com/<path>')
    expect(e.sample).toContain('query /v1?api_key=<redacted>')
    expect(e.sample).toContain('<hex>')
    // IDs a person needs to look anything up stay; UUIDs go (round 8).
    expect(e.sample).toContain('abcd1234ef')
    expect(e.sample).toContain('trace <uuid>')
    expect(e.sample).not.toContain('3f2c8a3e')
    expect(e.sample).toContain(
      'will-the-federal-reserve-cut-rates-before-march-2027'
    )
    expect(e.sample).toContain('<b64>')
    expect(mailer.label).not.toContain('bob.smith')
    expect(mailer.sample).toBe('Mailer refused <email> now')
  })
})

describe('more private values (round 4)', () => {
  const secrets = {
    b64Plus: 'kq3V/8xZp0aN9Qw+Lm2Rt7Yb5Hc1Jd4Fg6Sk8Ue0Wi2Oa=',
    b64Slash: 'kq3V8xZp0aN9QwLm2Rt7/Yb5Hc1Jd4Fg6Sk8Ue0Wi2Oa',
    accessToken: 'ya29a0AfH6SMBx',
    refreshToken: '1//0gAbCdEfGh',
    clientSecret: 'GOCSPX-abc123',
    privateKey: 'MIIEvQIBADAN',
    password: 'hunter22',
    apiKey: 'abcdef123456',
    jsonToken: 'qwerty987654',
    expoSpaces: 'ab cd ef',
    expoOpen: 'unterminated-token-value',
  }
  const cases: [string, string, string][] = [
    [
      'base64 with a + and slashes',
      `blob ${secrets.b64Plus} end`,
      'blob <b64> end',
    ],
    [
      'base64 with slashes only',
      `blob ${secrets.b64Slash} end`,
      'blob <b64> end',
    ],
    [
      'accessToken=',
      `GET /cb?accessToken=${secrets.accessToken}&x=1`,
      'GET /cb?accessToken=<redacted>',
    ],
    [
      'refresh_token=',
      `refresh_token=${secrets.refreshToken} sent`,
      'refresh_token=<redacted>',
    ],
    [
      'clientSecret=',
      `clientSecret=${secrets.clientSecret}`,
      'clientSecret=<redacted>',
    ],
    [
      'privateKey=',
      `privateKey = ${secrets.privateKey}`,
      'privateKey = <redacted>',
    ],
    ['password=', `db password=${secrets.password}`, 'db password=<redacted>'],
    ['x-api-key=', `x-api-key=${secrets.apiKey}`, 'x-api-key=<redacted>'],
    [
      'a quoted JSON token',
      `body {"accessToken":"${secrets.jsonToken}"}`,
      'body {"accessToken":<redacted>',
    ],
    [
      'an Expo token with spaces',
      `to ExponentPushToken[${secrets.expoSpaces}] failed`,
      'to <push-token> failed',
    ],
    [
      'an unterminated Expo token',
      `to ExponentPushToken[${secrets.expoOpen}`,
      'to <push-token>',
    ],
    [
      'an empty Expo token',
      'to ExpoPushToken[] failed',
      'to <push-token> failed',
    ],
  ]
  it.each(cases)('redacts %s', (_name, line, redacted) => {
    expect(redactPrivate(line)).toBe(redacted)
  })
  it('leaves URL paths, slugs and IDs readable', () => {
    for (const kept of [
      'GET api/v0/market/AbCdEf123456/positions/userId failed',
      'GET /Gen/will-the-fed-cut-rates-before-march-2027 failed',
      'revalidate /Gen2026/will-the-fed-cut-rates-before-march-2027',
    ])
      expect(redactPrivate(kept)).toBe(kept)
  })
  it('stores none of them', () => {
    countLogLine('error', cases.map(([, line]) => line).join('\n'), {}, T0)
    const [e] = drainLogCounts()
    for (const secret of Object.values(secrets))
      expect(e.sample).not.toContain(secret)
  })
})

describe('a named credential: everything after its separator, to the end of the line (round 7)', () => {
  const uuid = '3f2c8a3e-1d2b-4c5d-8e9f-0a1b2c3d4e5f'
  // [case, line, as stored, what must not be stored]
  const cases: [string, string, string, string[]][] = [
    [
      'a JSON password with spaces',
      'body {"password":"a sample passphrase"}',
      'body {"password":<redacted>',
      ['sample', 'passphrase'],
    ],
    [
      'a JSON value with an escaped quote',
      String.raw`body {"apiKey": "ab\"cd ef", "user": "u1"}`,
      'body {"apiKey": <redacted>',
      ['ab', 'cd ef', 'u1'],
    ],
    [
      'a quoted name=value with spaces',
      `login password='open sesame' ok`,
      'login password=<redacted>',
      ['open', 'sesame'],
    ],
    [
      'credentials: with a colon',
      'login failed credentials: testonly',
      'login failed credentials: <redacted>',
      ['testonly'],
    ],
    [
      'a camelCase name and a quoted value',
      `refresh failed clientSecret: 'sample phrase' for app`,
      'refresh failed clientSecret: <redacted>',
      ['sample', 'phrase'],
    ],
    [
      'a short Basic credential',
      'upstream refused Authorization: Basic YTpi',
      'upstream refused Authorization: <redacted>',
      ['YTpi'],
    ],
    [
      'the API’s own Key scheme',
      `bot call failed Authorization: Key ${uuid}`,
      'bot call failed Authorization: <redacted>',
      [uuid],
    ],
    [
      'a JSON credentials array',
      'body {"credentials":["alpha","bravo"],"user":"u1"}',
      'body {"credentials":<redacted>',
      ['alpha', 'bravo'],
    ],
    [
      'a nested assignment',
      'invalid credentials: password="sample phrase"',
      'invalid credentials: <redacted>',
      ['sample', 'phrase'],
    ],
    [
      'a dotted JSON name',
      'config {"db.password":"sample phrase"}',
      'config {"db.password":<redacted>',
      ['sample', 'phrase'],
    ],
    [
      'apikey= in a path',
      'GET /cb?apikey=abc&x=1 failed',
      'GET /cb?apikey=<redacted>',
      ['abc', 'x=1'],
    ],
    [
      'accesstoken: in lower case',
      'oauth refused accesstoken: abc',
      'oauth refused accesstoken: <redacted>',
      ['abc'],
    ],
    [
      'an x-api-key header',
      'GET /v0/me x-api-key=abcdef',
      'GET /v0/me x-api-key=<redacted>',
      ['abcdef'],
    ],
    [
      'a value that never closes',
      '{"passwd":"cut off here',
      '{"passwd":<redacted>',
      ['cut off'],
    ],
  ]
  it.each(cases)('redacts %s', (_name, line, redacted) => {
    expect(redactPrivate(line)).toBe(redacted)
  })
  it.each(cases)(
    'stores %s in neither the sample nor the label',
    (_name, line, redacted, secrets) => {
      countLogLine('error', line, {}, T0)
      const [e] = drainLogCounts()
      expect(e.sample).toBe(redacted)
      for (const secret of secrets) {
        expect(e.sample).not.toContain(secret)
        expect(e.label).not.toContain(secret)
      }
    }
  )
  it('stops at the end of the line', () => {
    expect(redactPrivate('token=abc next\nthen this line')).toBe(
      'token=<redacted>\nthen this line'
    )
  })
  it.each([
    'hockey: 3 games',
    'turkey: 2',
    'monkey=1',
    'funding failed for nasdaq100-tokenized-qqq-price-qqqx: retrying',
    'tokens: 5 used',
  ])('leaves %s alone', (line) => {
    expect(redactPrivate(line)).toBe(line)
    countLogLine('error', line, {}, T0)
    const [e] = drainLogCounts()
    expect(e.sample).toBe(line)
    expect(e.label).not.toContain('<redacted>')
  })
})

describe('URLs, the app’s bearer links and UUIDs (round 8)', () => {
  const id = '3f2c8a3e-1d2b-4c5d-8e9f-0a1b2c3d4e5f'
  // [case, line, as stored, what must not be stored]
  const cases: [string, string, string, string[]][] = [
    [
      'a Manalink URL',
      'search failed for "https://manifold.markets/link/AbC123xy": timeout',
      'search failed for "https://manifold.markets/<path>": timeout',
      ['AbC123xy'],
    ],
    [
      'a Manalink with a bare host',
      'search failed for manifold.markets/link/AbC123xy',
      'search failed for manifold.markets/link/<redacted>',
      ['AbC123xy'],
    ],
    [
      'a Manalink path',
      'search failed for /link/AbC123xy now',
      'search failed for /link/<redacted> now',
      ['AbC123xy'],
    ],
    [
      'a dock link URL',
      `search failed for https://manifold.markets/dock?t=${id} now`,
      'search failed for https://manifold.markets/<path> now',
      [id, '3f2c8a3e'],
    ],
    [
      'a dock link with a bare host',
      `search failed for manifold.markets/dock?t=${id} now`,
      'search failed for manifold.markets/dock?t=<redacted> now',
      [id, '3f2c8a3e'],
    ],
    [
      'a dock path',
      `search failed for /dock?t=${id}`,
      'search failed for /dock?t=<redacted>',
      [id, '3f2c8a3e'],
    ],
    [
      'a URL with a path and a query',
      'GET https://api.balldontlie.io/f1/v1/events?season=2026&cursor=9 failed: 503',
      'GET https://api.balldontlie.io/<path> failed: 503',
      ['f1/v1', 'season', 'cursor'],
    ],
    [
      'a URL with user info',
      'connect postgres://app:hunter22@db.example.com:5432/main failed',
      'connect postgres://db.example.com:5432/<path> failed',
      ['hunter22', 'app:'],
    ],
    [
      'a bare UUID, in any case',
      `bot key ${id.toUpperCase()} rejected`,
      'bot key <uuid> rejected',
      [id.toUpperCase(), '3F2C8A3E'],
    ],
    [
      'a UUID next to an underscore',
      `cache miss session_${id}_v2`,
      'cache miss session_<uuid>_v2',
      [id, '3f2c8a3e'],
    ],
  ]
  it.each(cases)('redacts %s', (_name, line, redacted) => {
    expect(redactPrivate(line)).toBe(redacted)
  })
  it.each(cases)(
    'stores %s in neither the sample nor the label',
    (_name, line, redacted, secrets) => {
      countLogLine('error', line, {}, T0)
      const [e] = drainLogCounts()
      expect(e.sample).toBe(redacted)
      for (const secret of secrets) {
        expect(e.sample).not.toContain(secret)
        expect(e.label).not.toContain(secret)
      }
    }
  )
  it('leaves a host-only URL readable', () => {
    const line =
      '[sports-bdl-client] GET https://api.balldontlie.io failed: 503'
    expect(redactPrivate(line)).toBe(line)
    countLogLine('error', line, {}, T0)
    const [e] = drainLogCounts()
    expect(e.sample).toBe(line)
    expect(e.label).toBe('[sports-bdl-client]')
  })
})

describe('the pg error handler during a flush (Codex #17)', () => {
  const actual =
    jest.requireActual<typeof import('./supabase/init')>('./supabase/init')
  const db = actual.pgp('postgres://localhost:1/none')
  // A pool checkout failure: pg-promise passes no ctx, only the connection.
  const checkoutFailed = () =>
    db.$config.options.error?.(new Error('connect ECONNREFUSED'), {
      cn: 'postgres://localhost:1/none',
    } as never)

  it('stays quiet for the flush, which reports it itself', async () => {
    const error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
    await runAsLogCountFlush(async () => {
      await Promise.resolve()
      checkoutFailed()
    })
    expect(error).not.toHaveBeenCalled()
    checkoutFailed()
    expect(error).toHaveBeenCalledWith(
      'pgPromise background error',
      expect.anything()
    )
  })

  it('keeps a deadlock its retry recovers below ERROR, as a serialization failure (round 3)', () => {
    const error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => undefined)
    for (const code of ['40P01', '40001'])
      db.$config.options.error?.(
        Object.assign(new Error('deadlock detected'), { code }),
        { cn: 'postgres://localhost:1/none' } as never
      )
    expect(error).not.toHaveBeenCalled()
    // The deadlock counts in the digest; the routine serialization failure
    // doesn't (round 4).
    expect(warn.mock.calls).toEqual([
      [
        'pg deadlock (retried or reported by its caller): deadlock detected',
        DIGEST_TAG,
      ],
      [
        'pg serialization failure (retried or reported by its caller): deadlock detected',
      ],
    ])
  })
})

describe('flushLogCounts', () => {
  const fakePg = (none: jest.Mock) => {
    const task = jest.fn(
      async (
        _opts: { tag: string },
        work: (t: { none: jest.Mock }) => unknown
      ) => work({ none })
    )
    return { task, pg: { task } as unknown as SupabaseDirectClient }
  }

  it('writes nothing when nothing was counted', async () => {
    const none = jest.fn()
    const { pg } = fakePg(none)
    expect(await flushLogCounts(pg, 'api', T0)).toBe('empty')
    expect(none).not.toHaveBeenCalled()
  })

  it('adds the counts to their hour, service and group, tagged for the pg error handler', async () => {
    countLogLine('error', '[x] boom', { job: 'j' }, T0)
    const none = jest.fn().mockResolvedValue(undefined)
    const { pg, task } = fakePg(none)
    expect(await flushLogCounts(pg, 'scheduler-main', T0)).toBe('saved')
    expect(task.mock.calls[0][0]).toEqual({ tag: OPS_LOG_COUNTS_TAG })
    const [sql, params] = none.mock.calls[0]
    expect(sql).toContain('on conflict (hour, service, key) do update')
    expect(params).toEqual([
      'scheduler-main',
      ['2026-12-06T10:00:00.000Z'],
      ['error|j|[x]'],
      ['error'],
      ['j'],
      ['[x]'],
      [1],
      [0],
      [new Date(T0).toISOString()],
      [new Date(T0).toISOString()],
      ['[x] boom'],
    ])
    expect(drainLogCounts()).toEqual([])
  })

  it('stays quiet without the table: drops the counts, never throws, one INFO line an hour', async () => {
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => undefined)
    const error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
    const info = jest.spyOn(log, 'info').mockImplementation(() => undefined)
    const missing = Object.assign(
      new Error('relation "ops_log_counts" does not exist'),
      { code: '42P01' }
    )
    const none = jest.fn().mockRejectedValue(missing)
    const { pg } = fakePg(none)
    const at = T0 + 10 * HOUR
    countLogLine('error', '[x] boom', {}, at)
    expect(await flushLogCounts(pg, 'api', at)).toBe('missing')
    countLogLine('error', '[x] boom', {}, at)
    expect(await flushLogCounts(pg, 'api', at + 5 * 60_000)).toBe('missing')
    expect(drainLogCounts()).toEqual([])
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0][0]).toContain("ops_log_counts doesn't exist yet")
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('keeps the counts for the next flush after any other failure, with one WARNING an hour', async () => {
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => undefined)
    const error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
    const none = jest
      .fn()
      .mockRejectedValueOnce(new Error('connection terminated'))
      .mockRejectedValueOnce(new Error('connection terminated'))
      .mockResolvedValue(undefined)
    const { pg } = fakePg(none)
    const at = T0 + 20 * HOUR
    countLogLine('error', '[x] boom', {}, at)
    expect(await flushLogCounts(pg, 'api', at)).toBe('failed')
    countLogLine('error', '[x] boom', {}, at + 60_000)
    expect(await flushLogCounts(pg, 'api', at + 5 * 60_000)).toBe('failed')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('connection terminated')
    expect(error).not.toHaveBeenCalled()
    expect(await flushLogCounts(pg, 'api', at + 10 * 60_000)).toBe('saved')
    expect(none.mock.calls[2][1][6]).toEqual([2])
  })
})

describe('buildOpsDigest', () => {
  const row = (r: Partial<OpsLogCountRow>): OpsLogCountRow => ({
    hour: iso('2026-12-06T10:00:00Z'),
    service: 'scheduler-main',
    level: 'error',
    job: '',
    label: '[x]',
    count: 1,
    alerted_count: 0,
    first_at: iso('2026-12-06T10:00:00Z'),
    last_at: iso('2026-12-06T10:00:00Z'),
    sample: '[x] sample',
    ...r,
  })
  const window = {
    start: Date.parse('2026-12-05T20:00:00Z'),
    end: Date.parse('2026-12-06T20:00:00Z'),
  }

  it('groups by job and label across hours and services, in three sections', () => {
    const rows = [
      row({
        hour: iso('2026-12-05T21:00:00Z'),
        job: 'sports-odds-resolve',
        label: '[sports-odds-resolve]',
        count: 2,
        alerted_count: 2,
        first_at: iso('2026-12-05T21:05:00Z'),
        last_at: iso('2026-12-05T21:40:00Z'),
        sample:
          '[sports-odds-resolve] g1: helper rejected; run=1\n    at stack line',
      }),
      row({
        hour: iso('2026-12-06T03:00:00Z'),
        job: 'sports-odds-resolve',
        label: '[sports-odds-resolve]',
        count: 1,
        alerted_count: 1,
        first_at: iso('2026-12-06T03:10:00Z'),
        last_at: iso('2026-12-06T03:10:00Z'),
        sample: '[sports-odds-resolve] later',
      }),
      row({
        hour: iso('2026-12-05T20:00:00Z'),
        level: 'warn',
        job: 'sports-odds-resolve',
        label: '[sports-odds-resolve]',
        count: 5,
        first_at: iso('2026-12-05T20:01:00Z'),
        last_at: iso('2026-12-05T20:59:00Z'),
        sample: '[sports-odds-resolve] a warning, earlier than any error',
      }),
      row({
        service: 'api',
        job: 'placebet',
        label: 'HTTP N POST /…',
        count: 4,
        first_at: iso('2026-12-06T10:00:00Z'),
        last_at: iso('2026-12-06T10:30:00Z'),
        sample: 'HTTP 500 POST /v0/bet',
      }),
      row({
        service: 'api-read',
        job: 'placebet',
        label: 'HTTP N POST /…',
        count: 1,
        first_at: iso('2026-12-06T11:00:00Z'),
        last_at: iso('2026-12-06T11:00:00Z'),
        sample: 'HTTP 503 POST /v0/bet',
      }),
      row({
        service: 'scheduler-perps',
        level: 'warn',
        job: 'update-oracle-feeds',
        label: '[oracle-feeds]',
        count: 7,
        first_at: iso('2026-12-06T16:30:00Z'),
        last_at: iso('2026-12-06T16:40:00Z'),
        sample: '[oracle-feeds] btc: tick failed — Database clock read slow',
      }),
    ]
    const { subject, text, groups } = buildOpsDigest(rows, window)
    expect(groups).toHaveLength(3)
    expect(subject).toBe(
      'Ops digest 6 Dec: 1 emailed group, 8 errors, 12 warnings'
    )
    expect(text).toBe(
      [
        'Errors and digest warnings logged from 5 Dec 20:00 to 6 Dec 20:00 UTC, by api, api-read, scheduler-main, scheduler-perps: 8 errors and 12 warnings in 3 groups.',
        '',
        'Emailed when it happened (1)',
        '',
        '[sports-odds-resolve] · scheduler-main',
        '  3 errors (emailed), 5 warnings, 5 Dec 20:01 to 6 Dec 03:10 UTC',
        '  e.g. [sports-odds-resolve] g1: helper rejected; run=1',
        '',
        "Errors that didn't email (1)",
        '',
        'HTTP N POST /… · placebet · api, api-read',
        '  5 errors, 6 Dec 10:00 to 6 Dec 11:00 UTC',
        '  e.g. HTTP 500 POST /v0/bet',
        '',
        'Warnings only (no email: not failing long enough, or nothing to do) (1)',
        '',
        '[oracle-feeds] · update-oracle-feeds · scheduler-perps',
        '  7 warnings, 6 Dec 16:30 to 6 Dec 16:40 UTC',
        '  e.g. [oracle-feeds] btc: tick failed — Database clock read slow',
      ].join('\n')
    )
  })

  it('says how many of a group emailed when only some did, and a single time when there is one', () => {
    const { text } = buildOpsDigest(
      [
        row({ count: 3, alerted_count: 1 }),
        row({ label: '[y]', sample: 'y'.repeat(400) }),
      ],
      window
    )
    expect(text).toContain('  3 errors (1 emailed), at 6 Dec 10:00 UTC')
    expect(text).toContain(`  e.g. ${'y'.repeat(300)}…`)
  })

  it('lists at most 40 groups a section, then the rest in one line', () => {
    const rows = Array.from({ length: 43 }, (_, i) =>
      row({ label: `[g${String(i).padStart(2, '0')}]`, count: 100 - i })
    )
    const { text } = buildOpsDigest(rows, window)
    expect(text).toContain("Errors that didn't email (43)")
    expect(text).toContain('[g39]')
    expect(text).not.toContain('[g40]')
    expect(text).toMatch(/…and 3 more groups, 177 lines\.$/)
  })

  it('says so when nothing was logged', () => {
    const { subject, text } = buildOpsDigest([], window)
    expect(subject).toBe(
      'Ops digest 6 Dec: 0 emailed groups, 0 errors, 0 warnings'
    )
    expect(text).toMatch(
      /^No errors or digest warnings were logged from 5 Dec 20:00 to 6 Dec 20:00 UTC\./
    )
    expect(text).toContain('2026120601_ops_log_counts.sql')
  })
})
