jest.mock('./utils', () => ({
  LOCAL_ONLY: true,
  log: { warn: jest.fn(), error: jest.fn() },
  getContract: jest.fn(),
}))
jest.mock('./supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('./social-posts', () => ({
  getSocialRow: jest.fn(),
  limitSocialWrite: jest.fn(),
  socialAuthor: jest.fn(),
}))
jest.mock('./txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))

import { PGlite } from '@electric-sql/pglite'
import { NextFunction, Request, Response } from 'express'
import { readdirSync, readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'
import { API } from 'common/api/schema'
import { ContractComment } from 'common/comment'
import { Contract } from 'common/contract'
import { ENV_CONFIG, MOD_IDS } from 'common/envs/constants'
import { ModReport } from 'common/mod-report'
import { UserReport } from 'common/report'
import { Row } from 'common/supabase/utils'
import { AuthedUser, typedEndpoint } from 'api/helpers/endpoint'
import { getModReports } from 'api/get-mod-reports'
import { getUserReports } from 'api/get-user-reports'
import { report as fileReport } from 'api/report'
import { updateModReport } from 'api/update-mod-report'
import { insertModReport } from './create-mod-report'
import { createSupabaseDirectClient } from './supabase/init'
import { runTxnOutsideBetQueue } from './txn/run-txn'
import { getContract } from './utils'

jest.setTimeout(60_000)

const MOD = MOD_IDS[0]
const ADMIN = ENV_CONFIG.adminIds[0]
const USER = 'ordinary-user'

type DirectClient = ReturnType<typeof createSupabaseDirectClient>
const useClient = (client: object) =>
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(client as unknown as DirectClient)

const readModReports = (uid: string, props: Record<string, unknown>) =>
  getModReports(
    API['get-mod-reports'].props.parse(props),
    { uid } as AuthedUser,
    {} as Request
  )

const readUserReports = (uid: string, props: Record<string, unknown> = {}) =>
  getUserReports(
    API['get-user-reports'].props.parse(props),
    { uid } as AuthedUser,
    {} as Request
  ) as Promise<{ reports: UserReport[] }>

// ---------------------------------------------------------------------------
// A database shaped like production: the Supabase roles, the two tables with
// the grants Supabase gives every public table, and the real migration files.
// ---------------------------------------------------------------------------

const MIGRATIONS = resolve(__dirname, '../../supabase/migrations')
const readMigration = (name: string) =>
  readFileSync(resolve(MIGRATIONS, name), 'utf8')
const MARCH_MIGRATION = readMigration(
  '2026030901_rls_reports_kyc_audit_events.sql'
)
const LOCKDOWN_FILE = '2026120901_reports_mods_only.sql'
const LOCKDOWN_MIGRATION = readMigration(LOCKDOWN_FILE)

test('the reports migration has its own version', () => {
  const [version] = LOCKDOWN_FILE.split('_')
  const matches = readdirSync(MIGRATIONS).filter(
    (name) => name.startsWith(`${version}_`) && name.endsWith('.sql')
  )
  expect(matches).toEqual([LOCKDOWN_FILE])
})

// Where a database can be when the lockdown migration reaches it.
const START_STATES = {
  // Production as the repo's migrations leave it.
  'the March policies': MARCH_MIGRATION,
  // The dev database: the March migration was never applied.
  'no RLS at all': '',
  // Policies renamed or added by hand, on both tables.
  'hand-made policies': `
    alter table reports enable row level security;
    alter table mod_reports enable row level security;
    create policy "Enable read access for all users" on reports for select using (true);
    create policy "signed-in users can do anything" on reports for all
      using (firebase_uid() is not null) with check (firebase_uid() is not null);
    create policy "public read" on mod_reports for select using (true);
    create policy "browser writes" on mod_reports for all to anon, authenticated
      using (true) with check (true);
    create policy "restrictive but open" on mod_reports as restrictive for select using (true);
  `,
}
type StartState = keyof typeof START_STATES

const pgp = pgPromise()

const newDatabase = async (state: StartState) => {
  const db = new PGlite()
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    -- Stands in for Supabase's postgres role: owns the tables, not a superuser.
    create role table_owner nologin;

    create function firebase_uid() returns text language sql stable as $f$
      select nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::text
    $f$;

    create type status_type as enum ('new', 'under review', 'resolved', 'needs admin');

    create table reports (
      content_id text not null,
      content_owner_id text not null,
      content_type text not null,
      created_time timestamp with time zone default now(),
      description text,
      id text default gen_random_uuid()::text not null,
      parent_id text,
      parent_type text,
      user_id text not null,
      dismissed_by_user_id text
    );
    create table mod_reports (
      comment_id text not null,
      contract_id text not null,
      created_time timestamp with time zone default now() not null,
      mod_note text,
      report_id serial not null,
      status status_type default 'new'::status_type not null,
      user_id text not null
    );
    create table txns (category text, to_id text, from_id text, data jsonb);
    -- Only so the March migration file can run as written.
    create table kyc_bonus_rewards (user_id text);
    create table audit_events (id text);
    create table users (id text primary key);
    insert into users (id) values ('${USER}'), ('${MOD}'), ('${ADMIN}');

    alter table reports owner to table_owner;
    alter table mod_reports owner to table_owner;
    alter table txns owner to table_owner;
    alter table users owner to table_owner;
    alter table kyc_bonus_rewards owner to table_owner;
    alter table audit_events owner to table_owner;
    grant all on reports, mod_reports to anon, authenticated, service_role;
    grant all on sequence mod_reports_report_id_seq to anon, authenticated, service_role;

    set role table_owner;
  `)
  if (START_STATES[state]) await db.exec(START_STATES[state])
  return db
}

const applyLockdown = async (db: PGlite) => {
  // Twice: it has to be safe to re-run.
  await db.exec(LOCKDOWN_MIGRATION)
  await db.exec(LOCKDOWN_MIGRATION)
}

// Runs as a browser would reach the table through the REST API: the anon or
// authenticated role, with the signed-in user's id in the JWT claims.
const asBrowser = async <T>(
  db: PGlite,
  role: 'anon' | 'authenticated' | 'service_role',
  uid: string | null,
  run: () => Promise<T>
) => {
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [
    JSON.stringify(uid ? { sub: uid } : {}),
  ])
  await db.exec(`set role ${role}`)
  try {
    return await run()
  } finally {
    await db.exec('set role table_owner')
  }
}

const countRows = async (db: PGlite, table: 'reports' | 'mod_reports') =>
  Number(
    (await db.query<{ n: number }>(`select count(*) as n from ${table}`))
      .rows[0].n
  )

const addReport = (
  db: PGlite,
  id: string,
  createdTime: string | null,
  dismissedBy: string | null = null,
  reporter = 'reporter'
) =>
  db.query(
    `insert into reports (id, user_id, content_owner_id, content_type, content_id, description, created_time, dismissed_by_user_id)
     values ($1, $4, 'owner', 'comment', 'content-' || $1, 'because ' || $1, $2, $3)`,
    [id, createdTime, dismissedBy, reporter]
  )

const addModReport = async (db: PGlite) =>
  (
    await db.query<{ report_id: number }>(
      `insert into mod_reports (comment_id, contract_id, user_id, mod_note)
       values ('comment', 'contract', 'commenter', '') returning report_id`
    )
  ).rows[0].report_id

// The API's direct connection: pg-promise formats the parameters into the
// query text itself, as it does in production; PGlite runs the result as the
// role that owns the tables.
const directClient = (db: PGlite) => {
  const rows = async (sql: string, params?: unknown[]) =>
    (await db.query<Record<string, unknown>>(pgp.as.format(sql, params))).rows
  const client = {
    manyOrNone: rows,
    none: async (sql: string, params?: unknown[]) => {
      await rows(sql, params)
    },
    one: async (sql: string, params?: unknown[]) => {
      const result = await rows(sql, params)
      if (result.length !== 1) throw new Error('expected exactly one row')
      return result[0]
    },
    oneOrNone: async (sql: string, params?: unknown[]) => {
      const result = await rows(sql, params)
      if (result.length > 1) throw new Error('expected at most one row')
      return result[0] ?? null
    },
    tx: async <T>(run: (tx: unknown) => Promise<T>) => run(client),
  }
  return client
}

beforeEach(() => {
  jest.mocked(createSupabaseDirectClient).mockReset()
  jest.mocked(runTxnOutsideBetQueue).mockReset()
  jest.mocked(getContract).mockReset()
})

test('the test accounts are what they claim to be', () => {
  expect(MOD).toBeTruthy()
  expect(ADMIN).toBeTruthy()
  expect(MOD_IDS).not.toContain(USER)
  expect(ENV_CONFIG.adminIds).not.toContain(USER)
})

test('both report reads need a signed-in caller', async () => {
  for (const name of ['get-mod-reports', 'get-user-reports'] as const) {
    expect(API[name].authed).toBe(true)
    const handler = jest.fn()
    const next = jest.fn()
    await typedEndpoint(name, handler)(
      { get: () => undefined } as unknown as Request,
      {} as Response,
      next
    )
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 401 }))
    expect(handler).not.toHaveBeenCalled()
  }
})

describe('get-mod-reports', () => {
  test.each([
    ['a page of reports', { statuses: ['new'] }],
    ['the count', { statuses: ['new'], count: true }],
    ['an empty status list', { statuses: [] }],
  ])('refuses %s to a user who is not a mod or admin', async (_, props) => {
    await expect(readModReports(USER, props)).rejects.toMatchObject({
      code: 403,
    })
    // Refused before any query runs.
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  })

  test.each([
    ['a mod', MOD],
    ['an admin', ADMIN],
  ])('serves the reports and the count to %s', async (_, uid) => {
    const report = { report_id: 7, status: 'new' }
    const manyOrNone = jest.fn(async () => [report])
    const one = jest.fn(async () => ({ count: 3 }))
    useClient({ manyOrNone, one })

    await expect(readModReports(uid, { statuses: ['new'] })).resolves.toEqual({
      status: 'success',
      reports: [report],
    })
    await expect(
      readModReports(uid, { statuses: ['new'], count: true })
    ).resolves.toEqual({ status: 'success', count: 3, reports: [] })
    expect(manyOrNone).toHaveBeenCalledTimes(1)
    expect(one).toHaveBeenCalledTimes(1)
  })
})

describe('paging inputs', () => {
  test('get-user-reports bounds the page size, offset and cursor', () => {
    const { props } = API['get-user-reports']
    expect(props.parse({})).toEqual({ limit: 50, offset: 0, order: 'desc' })
    expect(props.safeParse({ limit: '100', offset: '100000' }).success).toBe(
      true
    )
    for (const bad of [
      { limit: '101' },
      { limit: '0' },
      { limit: '1.5' },
      { offset: '-1' },
      { offset: '1.5' },
      { offset: '100001' },
      // Past what Postgres can take as an offset.
      { offset: '100000000000000000000' },
      { order: 'sideways' },
      { status: 'dismissed' },
    ])
      expect(props.safeParse(bad).success).toBe(false)
  })

  test('get-user-reports takes the cursor time and id together, or neither', () => {
    const { props } = API['get-user-reports']
    const cursorTime = '2026-11-01T10:00:00.123456Z'
    expect(props.safeParse({ cursorTime, cursorId: 'r1' }).success).toBe(true)
    expect(props.safeParse({}).success).toBe(true)
    for (const bad of [
      // Alone, either half would quietly page from somewhere else.
      { cursorId: 'r1' },
      { cursorTime },
      { cursorTime, cursorId: '' },
      // Postgres text cannot hold a NUL character.
      { cursorTime, cursorId: 'r1\u0000' },
      { cursorTime, cursorId: '\u0000' },
      { cursorTime, cursorId: 'x'.repeat(201) },
    ])
      expect([bad, props.safeParse(bad).success]).toEqual([bad, false])
  })

  test('get-user-reports refuses a non-zero offset with a cursor', () => {
    const { props } = API['get-user-reports']
    const cursor = { cursorTime: '2026-11-01T10:00:00.123456Z', cursorId: 'r1' }
    expect(props.safeParse({ ...cursor, offset: '2' }).success).toBe(false)
    expect(props.parse({ ...cursor, offset: '0' }).offset).toBe(0)
    expect(props.parse({ offset: '2' }).offset).toBe(2)
  })

  test.each(['get-user-reports', 'get-mod-reports'] as const)(
    '%s takes only a real date and time as its cursor',
    (name) => {
      const base =
        name === 'get-mod-reports' ? { statuses: ['new'] } : { cursorId: 'r1' }
      const parses = (cursorTime: string) =>
        API[name].props.safeParse({ ...base, cursorTime }).success

      for (const good of [
        // The format both endpoints return.
        '2026-11-01T10:00:00.123456Z',
        // What the web builds from a millisecond time.
        '2026-11-01T10:00:00.123Z',
        '2026-11-01T10:00:00Z',
        '2026-11-01T10:00:00.5+05:30',
        '2024-02-29T23:59:59-08:00',
        '1970-01-01T00:00:00.000000Z',
      ])
        expect([good, parses(good)]).toEqual([good, true])

      for (const bad of [
        'yesterday',
        '2026-11-01',
        '2026-11-01 10:00:00Z',
        '2026-11-01T10:00:00',
        // Not on the calendar or the clock: the database would refuse these.
        '2026-02-30T12:00:00Z',
        '2025-02-29T12:00:00Z',
        '2026-04-31T12:00:00Z',
        '2026-13-01T12:00:00Z',
        '2026-00-10T12:00:00Z',
        '2026-11-00T12:00:00Z',
        '2026-11-01T24:00:00Z',
        '2026-11-01T10:60:00Z',
        '2026-11-01T10:00:60Z',
        '0000-01-01T00:00:00Z',
        '2026-11-01T10:00:00+15:00',
        '2026-11-01T10:00:00+05:60',
        `2026-11-01T10:00:00.${'1'.repeat(40)}Z`,
        "2026-11-01T10:00:00Z'; drop table reports; --",
      ])
        expect([bad, parses(bad)]).toEqual([bad, false])
    }
  )
})

describe.each(Object.keys(START_STATES) as StartState[])(
  'closing the tables to browsers, starting from %s',
  (state) => {
    let db: PGlite
    let modReportId: number

    const browserReads = async (
      role: 'anon' | 'authenticated',
      uid: string | null
    ) =>
      asBrowser(db, role, uid, async () => ({
        reports: await countRows(db, 'reports'),
        mod_reports: await countRows(db, 'mod_reports'),
      }))

    // A write the browser role attempts; true if it changed anything.
    const browserWrites = async (role: 'anon' | 'authenticated', sql: string) =>
      asBrowser(db, role, 'reporter', async () => {
        try {
          return (await db.query(sql)).affectedRows !== 0
        } catch (error) {
          expect(String(error)).toMatch(/row-level security/)
          return false
        }
      })

    beforeAll(async () => {
      db = await newDatabase(state)
      await addReport(db, 'r1', '2026-11-01T10:00:00Z')
      await addReport(db, 'r2', '2026-11-02T10:00:00Z', null, 'someone-else')
      modReportId = await addModReport(db)
    })
    afterAll(() => db.close())

    test("before: a signed-in browser reads other people's reports and the mod reports", async () => {
      expect(await browserReads('anon', 'any-signed-in-user')).toEqual({
        reports: 2,
        mod_reports: 1,
      })
    })

    describe('after the migration, run twice', () => {
      beforeAll(() => applyLockdown(db))

      test('both tables have RLS on and no policies left', async () => {
        const tables = await db.query(
          `select relname, relrowsecurity from pg_class
           where relnamespace = 'public'::regnamespace
             and relname in ('reports', 'mod_reports')
           order by relname`
        )
        expect(tables.rows).toEqual([
          { relname: 'mod_reports', relrowsecurity: true },
          { relname: 'reports', relrowsecurity: true },
        ])
        const policies = await db.query(
          `select tablename, policyname from pg_policies
           where tablename in ('reports', 'mod_reports')`
        )
        expect(policies.rows).toEqual([])
      })

      test.each([
        ['anon', null],
        ['anon', 'reporter'],
        ['anon', MOD],
        ['authenticated', 'reporter'],
        ['authenticated', ADMIN],
      ] as const)(
        'a browser (%s role, user %s) reads nothing from either table',
        async (role, uid) => {
          expect(await browserReads(role, uid)).toEqual({
            reports: 0,
            mod_reports: 0,
          })
        }
      )

      test.each(['anon', 'authenticated'] as const)(
        'a browser (%s role) cannot insert, change or delete rows',
        async (role) => {
          const attempts = [
            // Allowed by the March "own insert" policy until now.
            `insert into reports (id, user_id, content_owner_id, content_type, content_id)
             values ('chosen-id', 'reporter', 'owner', 'comment', 'c')`,
            `update reports set dismissed_by_user_id = 'reporter'`,
            `delete from reports`,
            `insert into mod_reports (comment_id, contract_id, user_id) values ('c', 'k', 'reporter')`,
            `update mod_reports set status = 'resolved', mod_note = 'nothing to see'`,
            `delete from mod_reports`,
          ]
          for (const sql of attempts)
            expect([sql, await browserWrites(role, sql)]).toEqual([sql, false])

          expect(await countRows(db, 'reports')).toBe(2)
          expect(await countRows(db, 'mod_reports')).toBe(1)
          const untouched = await db.query(
            `select
               (select count(*) from reports where dismissed_by_user_id is not null)::int as dismissed,
               (select count(*) from mod_reports where status <> 'new')::int as resolved`
          )
          expect(untouched.rows[0]).toEqual({ dismissed: 0, resolved: 0 })
        }
      )

      test('the service role still reads everything', async () => {
        expect(
          await asBrowser(db, 'service_role', null, async () => ({
            reports: await countRows(db, 'reports'),
            mod_reports: await countRows(db, 'mod_reports'),
          }))
        ).toEqual({ reports: 2, mod_reports: 1 })
      })

      test("the API's own connection still reads and writes both tables", async () => {
        useClient(directClient(db))

        const { reports } = await readUserReports(MOD)
        expect(reports.map((r) => r.id)).toEqual(['r2', 'r1'])

        const updated = (await updateModReport(
          { reportId: modReportId, updates: { mod_note: 'seen' } },
          { uid: MOD } as AuthedUser,
          {} as Request
        )) as { report: ModReport }
        expect(updated.report.mod_note).toBe('seen')

        jest
          .mocked(getContract)
          .mockResolvedValue({ creatorUsername: 'creator' } as Contract)
        await insertModReport({
          id: 'another-comment',
          contractId: 'contract',
          userId: 'commenter',
        } as ContractComment)
        expect(await countRows(db, 'mod_reports')).toBe(2)
      })
    })
  }
)

test('the migration closes the public tables even when same-named tables come first in the search path', async () => {
  const db = await newDatabase('no RLS at all')
  try {
    await addReport(db, 'r1', '2026-11-01T10:00:00Z')
    await addModReport(db)
    await db.exec(`
      reset role;
      create schema maintenance;
      grant all on schema maintenance to table_owner;
      set role table_owner;
      create table maintenance.reports (id text);
      create table maintenance.mod_reports (id text);
      set search_path = maintenance, public;
    `)
    await applyLockdown(db)

    const tables = await db.query(
      `select n.nspname as schema, c.relname, c.relrowsecurity
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relname in ('reports', 'mod_reports')
       order by 1, 2`
    )
    expect(tables.rows).toEqual([
      { schema: 'maintenance', relname: 'mod_reports', relrowsecurity: false },
      { schema: 'maintenance', relname: 'reports', relrowsecurity: false },
      { schema: 'public', relname: 'mod_reports', relrowsecurity: true },
      { schema: 'public', relname: 'reports', relrowsecurity: true },
    ])
    const seen = await asBrowser(db, 'anon', 'any-signed-in-user', async () =>
      db.query<{ reports: number; mod_reports: number }>(
        `select
           (select count(*) from public.reports)::int as reports,
           (select count(*) from public.mod_reports)::int as mod_reports`
      )
    )
    expect(seen.rows[0]).toEqual({ reports: 0, mod_reports: 0 })
  } finally {
    await db.close()
  }
})

// The handlers, run as the API's own connection against a database in its
// final state (March policies, then the lockdown migration).
describe('against the closed database', () => {
  let db: PGlite

  beforeAll(async () => {
    db = await newDatabase('the March policies')
    await applyLockdown(db)
  })
  afterAll(() => db.close())
  beforeEach(async () => {
    await db.exec('truncate reports, mod_reports, txns restart identity')
    useClient(directClient(db))
  })

  describe('get-user-reports', () => {
    test('refuses a user who is not a mod or admin', async () => {
      jest.mocked(createSupabaseDirectClient).mockReset()
      await expect(readUserReports(USER)).rejects.toMatchObject({ code: 403 })
      expect(createSupabaseDirectClient).not.toHaveBeenCalled()
    })

    const NEWEST_FIRST = ['f', 'e', 'd', 'c', 'b', 'a', 'n2', 'n1']
    const OLDEST_FIRST = ['n1', 'n2', 'a', 'b', 'c', 'd', 'e', 'f']

    beforeEach(async () => {
      await addReport(db, 'a', '2026-11-01T10:00:00.000001Z')
      // Same instant as c, d and the dismissed x: the id breaks the tie.
      await addReport(db, 'b', '2026-11-01T10:00:00.000002Z')
      await addReport(db, 'c', '2026-11-01T10:00:00.000002Z')
      await addReport(db, 'x', '2026-11-01T10:00:00.000002Z', 'some-mod')
      await addReport(db, 'd', '2026-11-01T10:00:00.000002Z')
      // One microsecond later: lost if the cursor were rounded to milliseconds.
      await addReport(db, 'e', '2026-11-01T10:00:00.000003Z')
      await addReport(db, 'y', '2026-11-02T00:00:00Z', 'some-mod')
      await addReport(db, 'f', '2026-11-03T00:00:00Z')
      // The column allows a missing time. These sort as the oldest.
      await addReport(db, 'n1', null)
      await addReport(db, 'n2', null)
      await addReport(db, 'nx', null, 'some-mod')
    })

    // Pages the way the report pages do: the sort_time and id of the last row
    // of a full page are the cursor for the next one.
    const readAll = async (order: 'asc' | 'desc', limit: number) => {
      const ids: string[] = []
      let cursor: { cursorTime?: string; cursorId?: string } = {}
      for (let page = 0; page < 20; page++) {
        const { reports } = await readUserReports(MOD, {
          order,
          limit,
          ...cursor,
        })
        ids.push(...reports.map((r) => r.id))
        const last = reports.at(-1)
        if (reports.length < limit || !last) return ids
        cursor = { cursorTime: last.sort_time, cursorId: last.id }
      }
      throw new Error('paging did not end')
    }

    test('returns whole report rows, newest first, without dismissed ones', async () => {
      const { reports } = await readUserReports(ADMIN)
      expect(reports.map((r) => r.id)).toEqual(NEWEST_FIRST)
      expect(reports[0]).toEqual({
        id: 'f',
        user_id: 'reporter',
        content_owner_id: 'owner',
        content_type: 'comment',
        content_id: 'content-f',
        description: 'because f',
        parent_id: null,
        parent_type: null,
        dismissed_by_user_id: null,
        created_time: '2026-11-03T00:00:00.000000Z',
        sort_time: '2026-11-03T00:00:00.000000Z',
      })
      // Microseconds survive, so the cursor can tell neighbouring rows apart.
      expect(reports[1].created_time).toBe('2026-11-01T10:00:00.000003Z')
      expect(reports[1].sort_time).toBe('2026-11-01T10:00:00.000003Z')
    })

    test('a report with no time keeps a null time, and sorts and pages as the epoch', async () => {
      const { reports } = await readUserReports(MOD, { order: 'asc' })
      expect(reports.map((r) => r.id)).toEqual(OLDEST_FIRST)
      for (const report of reports.slice(0, 2)) {
        // Nothing to show: the pages render no date for it.
        expect(report.created_time).toBeNull()
        expect(report.sort_time).toBe('1970-01-01T00:00:00.000000Z')
        // Its cursor is one the endpoint accepts.
        expect(
          API['get-user-reports'].props.safeParse({
            cursorTime: report.sort_time,
            cursorId: report.id,
          }).success
        ).toBe(true)
      }
      // A dated report's two times are the same.
      expect(reports[2].created_time).toBe(reports[2].sort_time)
    })

    test.each([1, 2, 3, 7, 8, 100])(
      'pages through every open report exactly once, with or without a time (page size %i)',
      async (limit) => {
        expect(await readAll('desc', limit)).toEqual(NEWEST_FIRST)
        expect(await readAll('asc', limit)).toEqual(OLDEST_FIRST)
      }
    )

    test('supports offset paging, and a cursor inside a run of equal times', async () => {
      const page = await readUserReports(MOD, { limit: 2, offset: 2 })
      expect(page.reports.map((r) => r.id)).toEqual(['d', 'c'])

      // b, c and d share one instant; the cursor sits on c.
      const cursor = {
        cursorTime: '2026-11-01T10:00:00.000002Z',
        cursorId: 'c',
      }
      const older = await readUserReports(MOD, cursor)
      expect(older.reports.map((r) => r.id)).toEqual(['b', 'a', 'n2', 'n1'])
      const newer = await readUserReports(MOD, { order: 'asc', ...cursor })
      expect(newer.reports.map((r) => r.id)).toEqual(['d', 'e', 'f'])
    })

    test('treats the cursor id as data, not as query text', async () => {
      const { reports } = await readUserReports(MOD, {
        cursorTime: '2026-11-04T00:00:00Z',
        cursorId: `'; drop table reports; --`,
      })
      expect(reports).toHaveLength(8)
      expect((await readUserReports(MOD)).reports).toHaveLength(8)
    })
  })

  describe('filing a report (report)', () => {
    type Handler = (req: Request, res: Response, next: NextFunction) => unknown
    const file = async (uid: string | undefined, body: object) => {
      const json = jest.fn()
      const next = jest.fn()
      await (fileReport as Handler)(
        {
          get: (header: string) =>
            header === 'X-Local-User' ? uid : undefined,
          body,
        } as unknown as Request,
        { status: () => ({ json }) } as unknown as Response,
        next
      )
      const error = next.mock.calls[0]?.[0] as { code?: number } | undefined
      return { ok: json.mock.calls.length === 1 && !error, code: error?.code }
    }

    test('stores the report as the caller, with a database-made id and time', async () => {
      expect(
        await file(USER, {
          contentOwnerId: 'author',
          contentType: 'comment',
          contentId: 'comment-1',
          description: 'spam',
          parentId: 'market-1',
          parentType: 'contract',
        })
      ).toEqual({ ok: true })
      expect(
        await file(USER, {
          contentOwnerId: 'author',
          contentType: 'user',
          contentId: 'author',
        })
      ).toEqual({ ok: true })

      const { rows } = await db.query<Row<'reports'>>(
        `select * from reports order by content_type`
      )
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({
        user_id: USER,
        content_owner_id: 'author',
        content_type: 'comment',
        content_id: 'comment-1',
        description: 'spam',
        parent_id: 'market-1',
        parent_type: 'contract',
        dismissed_by_user_id: null,
      })
      expect(rows[1]).toMatchObject({
        user_id: USER,
        content_type: 'user',
        description: null,
        parent_id: null,
        parent_type: null,
      })
      for (const row of rows) {
        expect(row.id).toMatch(/^[0-9a-f-]{36}$/)
        expect(row.created_time).not.toBeNull()
      }
      expect(rows[0].id).not.toBe(rows[1].id)
    })

    test('the caller cannot choose the id, the time or the reporter', async () => {
      for (const extra of [
        { id: 'chosen-id' },
        { created_time: '2020-01-01T00:00:00Z' },
        { user_id: 'someone-else' },
        { dismissed_by_user_id: MOD },
      ])
        expect(
          await file(USER, {
            contentOwnerId: 'author',
            contentType: 'comment',
            contentId: 'comment-1',
            ...extra,
          })
        ).toEqual({ ok: false, code: 400 })
      expect(await countRows(db, 'reports')).toBe(0)
    })

    test('a signed-out caller is refused', async () => {
      expect(
        await file(undefined, {
          contentOwnerId: 'author',
          contentType: 'comment',
          contentId: 'comment-1',
        })
      ).toEqual({ ok: false, code: 401 })
      expect(await countRows(db, 'reports')).toBe(0)
    })
  })

  describe('mod reports', () => {
    const update = (
      uid: string,
      reportId: number,
      updates: { status?: string; mod_note?: string }
    ) =>
      updateModReport(
        API['update-mod-report'].props.parse({ reportId, updates }),
        { uid } as AuthedUser,
        {} as Request
      ) as Promise<{ status: string; report: ModReport }>

    const getModReport = async (reportId: number) =>
      (
        await db.query<{ status: string; mod_note: string }>(
          `select status, mod_note from mod_reports where report_id = $1`,
          [reportId]
        )
      ).rows[0]

    test('a comment that calls the mods is stored as a new report', async () => {
      jest
        .mocked(getContract)
        .mockResolvedValue({ creatorUsername: 'creator' } as Contract)
      await insertModReport({
        id: 'comment-1',
        contractId: 'market-1',
        userId: 'commenter',
      } as ContractComment)

      const { rows } = await db.query(
        `select comment_id, contract_id, user_id, status, mod_note,
           created_time is not null as has_time
         from mod_reports`
      )
      expect(rows).toEqual([
        {
          comment_id: 'comment-1',
          contract_id: 'market-1',
          user_id: 'commenter',
          status: 'new',
          mod_note: '',
          has_time: true,
        },
      ])
    })

    test('nothing is stored when the market cannot be found', async () => {
      jest.mocked(getContract).mockResolvedValue(undefined)
      await expect(
        insertModReport({
          id: 'comment-1',
          contractId: 'missing',
          userId: 'commenter',
        } as ContractComment)
      ).rejects.toMatchObject({ code: 404 })
      expect(await countRows(db, 'mod_reports')).toBe(0)
    })

    test('a user who is not a mod or admin cannot update one', async () => {
      const id = await addModReport(db)
      await expect(
        update(USER, id, { status: 'resolved', mod_note: 'mine now' })
      ).rejects.toMatchObject({ code: 403 })
      expect(await getModReport(id)).toEqual({ status: 'new', mod_note: '' })
      expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
    })

    test('a mod changes the note and the status independently', async () => {
      const id = await addModReport(db)
      const other = await addModReport(db)

      const noted = await update(MOD, id, { mod_note: 'looking into it' })
      expect(noted.status).toBe('success')
      expect(noted.report).toMatchObject({
        report_id: id,
        comment_id: 'comment',
        contract_id: 'contract',
        user_id: 'commenter',
        status: 'new',
        mod_note: 'looking into it',
      })
      expect(noted.report.created_time).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
      )

      await update(ADMIN, id, { status: 'needs admin' })
      expect(await getModReport(id)).toEqual({
        status: 'needs admin',
        mod_note: 'looking into it',
      })

      // An empty note clears it; an empty update changes nothing.
      await update(MOD, id, { mod_note: '' })
      await update(MOD, id, {})
      expect(await getModReport(id)).toEqual({
        status: 'needs admin',
        mod_note: '',
      })

      expect(await getModReport(other)).toEqual({ status: 'new', mod_note: '' })
      // None of these statuses pays the mod.
      expect(runTxnOutsideBetQueue).not.toHaveBeenCalled()
    })

    test('a report that does not exist is a 404', async () => {
      await expect(update(MOD, 12345, { mod_note: 'x' })).rejects.toMatchObject(
        { code: 404 }
      )
    })

    test('picking up or resolving a report pays the mod once', async () => {
      const id = await addModReport(db)

      await update(MOD, id, { status: 'under review' })
      expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)
      expect(jest.mocked(runTxnOutsideBetQueue).mock.calls[0][1]).toMatchObject(
        {
          toId: MOD,
          amount: 10,
          category: 'ADMIN_REWARD',
          data: { reportId: id, updateType: 'under review' },
        }
      )

      // The payment is on record: the same step is not paid twice.
      await db.query(
        `insert into txns (category, to_id, from_id, data)
         values ('ADMIN_REWARD', $1, 'BANK', $2)`,
        [MOD, { data: { reportId: id, updateType: 'under review' } }]
      )
      await update(MOD, id, { status: 'under review' })
      expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(1)

      await update(MOD, id, { status: 'resolved' })
      expect(runTxnOutsideBetQueue).toHaveBeenCalledTimes(2)
      expect(jest.mocked(runTxnOutsideBetQueue).mock.calls[1][1]).toMatchObject(
        { amount: 15, data: { reportId: id, updateType: 'resolved' } }
      )
      expect(await getModReport(id)).toMatchObject({ status: 'resolved' })
    })
  })
})
