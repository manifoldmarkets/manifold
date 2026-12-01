import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'
import type { SupabaseDirectClient } from '../supabase/init'
import { getBdlRequestUsage } from './provider-usage-queries'

jest.setTimeout(30_000)

const pgp = pgPromise()
const table = 'public.sports_provider_request_minutes'
const migration = readFileSync(
  resolve(
    __dirname,
    '../../../supabase/migrations/2026120101_sports_provider_request_minutes.sql'
  ),
  'utf8'
)
let db: PGlite
const rows = async (sql: string, params?: unknown[]) =>
  (await db.query<Record<string, unknown>>(pgp.as.format(sql, params))).rows
const pg = {
  manyOrNone: rows,
  oneOrNone: async (sql: string, params?: unknown[]) =>
    (await rows(sql, params))[0] ?? null,
} as unknown as SupabaseDirectClient

beforeAll(async () => {
  db = new PGlite()
  // Supabase grants new tables to every role by default.
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to public, anon, authenticated, service_role;`)
  await db.exec(
    readFileSync(
      resolve(__dirname, '../../../supabase/sports_provider_request_stats.sql'),
      'utf8'
    )
  )
  await db.exec(migration)
})
beforeEach(async () => {
  await db.exec(`truncate ${table}, public.sports_provider_request_stats`)
})
afterAll(async () => db.close())

const NOW = Date.UTC(2026, 11, 1, 18, 30, 20)
const at = (iso: string) => Date.parse(iso)
type MinuteRow = {
  provider?: string
  minute: string
  league?: string
  role?: string
  requests: number
  throttled?: number
  failed?: number
}
const insertMinutes = (list: MinuteRow[]) =>
  Promise.all(
    list.map((r) =>
      rows(
        `insert into ${table} (provider, minute, league_key, process_role, request_count, rate_limited_count, failure_count)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          r.provider ?? 'bdl',
          r.minute,
          r.league ?? 'nba',
          r.role ?? 'scheduler',
          r.requests,
          r.throttled ?? 0,
          r.failed ?? 0,
        ]
      )
    )
  )
const insertStats = (
  provider: string,
  template: string,
  lastRequest: string,
  limit: number | null,
  remaining: number | null
) =>
  rows(
    `insert into public.sports_provider_request_stats
       (provider, league_key, endpoint_template, process_role, success_count, last_status,
        last_request_at, last_success_at, quota_limit, quota_remaining)
     values ($1, 'nba', $2, 'scheduler', 1, 200, $3, $3, $4, $5)`,
    [provider, template, lastRequest, limit, remaining]
  )

describe('getBdlRequestUsage', () => {
  it('reports the last hour by minute, peaks, 14 UTC days and the league and process split', async () => {
    await insertMinutes([
      { minute: '2026-12-01T18:30:00Z', requests: 3 },
      {
        minute: '2026-12-01T18:29:00Z',
        requests: 40,
        throttled: 2,
        failed: 1,
      },
      {
        minute: '2026-12-01T18:29:00Z',
        league: 'nhl',
        role: 'dev',
        requests: 5,
      },
      // The first of the 60 minutes, and the one just before it.
      { minute: '2026-12-01T17:31:00Z', requests: 7 },
      { minute: '2026-12-01T17:30:00Z', requests: 11 },
      { minute: '2026-12-01T03:00:00Z', requests: 120, throttled: 4 },
      // A writer whose clock runs ahead.
      { minute: '2026-12-01T18:31:00Z', requests: 999 },
      { minute: '2026-11-28T12:00:00Z', role: 'api', requests: 200 },
      { minute: '2026-11-21T08:00:00Z', league: 'mlb', requests: 50 },
      // Fifteen days ago: past the 14 days.
      { minute: '2026-11-17T08:00:00Z', requests: 70 },
      { minute: '2026-12-01T18:29:00Z', provider: 'odds', requests: 500 },
    ])
    await insertStats('bdl', 'v1/games', '2026-12-01T18:29:50Z', 600, 412)
    await insertStats('bdl', 'v1/teams', '2026-12-01T18:00:00Z', 5, 0)
    await insertStats('bdl', 'v1/standings', '2026-12-01T18:30:10Z', null, null)
    await insertStats('odds', 'scores', '2026-12-01T18:30:15Z', 100, 7)

    const usage = await getBdlRequestUsage(pg, NOW)
    expect(usage).toMatchObject({
      provider: 'bdl',
      asOf: NOW,
      limitPerMinute: 600,
      limitObserved: true,
      remaining: { value: 412, at: at('2026-12-01T18:29:50Z') },
      thisMinute: { requests: 3, throttled: 0, failed: 0 },
      lastMinute: { requests: 45, throttled: 2, failed: 1 },
      today: {
        requests: 186,
        throttled: 6,
        failed: 1,
        peak: { requests: 120, at: at('2026-12-01T03:00:00Z') },
      },
      week: {
        requests: 386,
        throttled: 6,
        failed: 1,
        peak: { requests: 200, at: at('2026-11-28T12:00:00Z') },
      },
    })
    expect(usage.minutes).toHaveLength(60)
    expect(usage.minutes[0]).toEqual({
      minute: at('2026-12-01T17:31:00Z'),
      requests: 7,
      throttled: 0,
      failed: 0,
    })
    expect(usage.minutes[59].minute).toBe(at('2026-12-01T18:30:00Z'))
    expect(usage.minutes.filter((m) => m.requests > 0)).toHaveLength(3)

    expect(usage.days.map((d) => d.day)).toEqual([
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
    ])
    expect(usage.days[3]).toEqual({
      day: '2026-11-21',
      requests: 50,
      throttled: 0,
      failed: 0,
      peak: { requests: 50, at: at('2026-11-21T08:00:00Z') },
    })
    expect(usage.days[0]).toEqual({
      day: '2026-11-18',
      requests: 0,
      throttled: 0,
      failed: 0,
      peak: { requests: 0, at: null },
    })

    expect(usage.byLeague).toEqual([
      {
        league: 'nba',
        today: { requests: 181, throttled: 6, failed: 1 },
        week: { requests: 381, throttled: 6, failed: 1 },
      },
      {
        league: 'nhl',
        today: { requests: 5, throttled: 0, failed: 0 },
        week: { requests: 5, throttled: 0, failed: 0 },
      },
    ])
    expect(usage.byRole).toEqual([
      {
        role: 'api',
        today: { requests: 0, throttled: 0, failed: 0 },
        week: { requests: 200, throttled: 0, failed: 0 },
      },
      {
        role: 'scheduler',
        today: { requests: 181, throttled: 6, failed: 1 },
        week: { requests: 181, throttled: 6, failed: 1 },
      },
      {
        role: 'dev',
        today: { requests: 5, throttled: 0, failed: 0 },
        week: { requests: 5, throttled: 0, failed: 0 },
      },
    ])
  })

  it('peaks on the busiest minute across leagues and processes', async () => {
    await insertMinutes([
      { minute: '2026-12-01T10:00:00Z', requests: 30 },
      { minute: '2026-12-01T10:00:00Z', league: 'nhl', requests: 30 },
      { minute: '2026-12-01T11:00:00Z', role: 'dev', requests: 50 },
    ])
    const { today } = await getBdlRequestUsage(pg, NOW)
    expect(today.peak).toEqual({
      requests: 60,
      at: at('2026-12-01T10:00:00Z'),
    })
  })

  it('falls back to 600 a minute with nothing recorded', async () => {
    const usage = await getBdlRequestUsage(pg, NOW)
    expect(usage).toMatchObject({
      limitPerMinute: 600,
      limitObserved: false,
      remaining: null,
      thisMinute: { requests: 0, throttled: 0, failed: 0 },
      lastMinute: { requests: 0, throttled: 0, failed: 0 },
      today: { requests: 0, peak: { requests: 0, at: null } },
      week: { requests: 0, peak: { requests: 0, at: null } },
      byLeague: [],
      byRole: [],
    })
    expect(usage.minutes).toHaveLength(60)
    expect(usage.days).toHaveLength(14)
  })
})

describe('2026120101_sports_provider_request_minutes.sql', () => {
  const good = {
    provider: 'bdl',
    minute: '2026-12-01T18:29:00Z',
    league_key: 'fifa/worldcup',
    process_role: 'scheduler',
    request_count: 3,
    rate_limited_count: 1,
    failure_count: 2,
  }
  const insert = (change: Partial<Record<keyof typeof good, unknown>> = {}) =>
    pgp.helpers.insert({ ...good, ...change }, undefined, {
      schema: 'public',
      table: 'sports_provider_request_minutes',
    })

  it.each([
    ['an unknown provider', { provider: 'fixture' }, '23514'],
    ['a minute with seconds', { minute: '2026-12-01T18:29:30Z' }, '23514'],
    [
      'a minute with milliseconds',
      { minute: '2026-12-01T18:29:00.5Z' },
      '23514',
    ],
    ['an empty league', { league_key: '' }, '23514'],
    ['a league with a query', { league_key: 'nba?x' }, '23514'],
    ['an unknown role', { process_role: 'frontend' }, '23514'],
    [
      'no requests',
      { request_count: 0, rate_limited_count: 0, failure_count: 0 },
      '23514',
    ],
    ['more failures than requests', { failure_count: 3 }, '23514'],
    ['negative 429s', { rate_limited_count: -1 }, '23514'],
    ['a null minute', { minute: null }, '23502'],
  ] as const)('rejects %s', async (_name, change, code) => {
    await expect(db.exec(insert(change))).rejects.toMatchObject({ code })
  })

  it('accepts a whole minute in any session time zone and keeps one row per key', async () => {
    for (const zone of ['UTC', 'Asia/Kolkata', 'Asia/Kathmandu']) {
      await db.exec(`set time zone '${zone}'`)
      await db.exec(
        insert({ process_role: 'api', league_key: zone.length.toString() })
      )
    }
    await db.exec('reset time zone')
    await db.exec(insert())
    await expect(db.exec(insert())).rejects.toMatchObject({ code: '23505' })
  })

  it('reruns without touching the table or its rows, and resets the lock timeout', async () => {
    await db.exec(insert())
    const oid = async () =>
      (await rows(`select '${table}'::regclass::oid::text as oid`))[0].oid
    const before = await oid()
    await db.exec(migration)
    await db.exec(migration)
    expect(await oid()).toBe(before)
    expect(await rows(`select request_count from ${table}`)).toEqual([
      { request_count: 3 },
    ])
    expect(await rows('show lock_timeout')).toEqual([{ lock_timeout: '0' }])
  })

  it('takes no exclusive lock on the busy table when rerun, and keeps row level security on', async () => {
    await db.exec('begin')
    try {
      await db.exec(migration)
      expect(
        await rows(
          `select mode from pg_locks
            where relation = '${table}'::regclass and mode = 'AccessExclusiveLock'`
        )
      ).toEqual([])
    } finally {
      await db.exec('rollback')
    }
    expect(
      await rows(
        `select relrowsecurity as enabled from pg_class where oid = '${table}'::regclass`
      )
    ).toEqual([{ enabled: true }])
  })

  it('serves the last-hour and by-day range reads from its primary key', async () => {
    expect(
      await rows(
        `select pg_get_indexdef(indexrelid) as def from pg_index where indrelid = '${table}'::regclass`
      )
    ).toEqual([
      {
        def: expect.stringMatching(
          /USING btree \(provider, minute, league_key, process_role\)/
        ),
      },
    ])
  })

  it('denies client roles, including truncate, and lets the backend count and prune', async () => {
    const security = await rows(`select relrowsecurity as enabled,
      (select count(*)::int from pg_policy where polrelid = c.oid) as policies
      from pg_class c where oid = '${table}'::regclass`)
    expect(security).toEqual([{ enabled: true, policies: 0 }])
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const granted = await rows(
        `select privilege from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']) as p(privilege)
          where has_table_privilege($1, $2, privilege)`,
        [role, table]
      )
      expect(granted.map((r) => r.privilege)).toEqual(
        role === 'service_role' ? ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] : []
      )
    }
    await db.exec('set role service_role')
    try {
      await db.exec(insert())
      await db.exec(`update ${table} set request_count = request_count + 1`)
      await db.exec(`delete from ${table}`)
      await expect(db.exec(`truncate ${table}`)).rejects.toMatchObject({
        code: '42501',
      })
    } finally {
      await db.exec('reset role')
    }
  })
})
