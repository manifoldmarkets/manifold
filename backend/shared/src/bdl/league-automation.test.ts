import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'
import {
  AUTOMATION_SCOPES,
  isAutomationLeague,
} from 'common/bdl/league-automation'
import { calendarPhaseKey, getSportsCalendar } from 'common/sports-calendar'
import { getCreationSwitches } from '../supabase/sports-competition-switches'
import type { SupabaseDirectClient } from '../supabase/init'
import { readLeagueAutomation, saveLeagueAutomation } from './league-automation'
jest.setTimeout(30000)

const ddl = (name: string) =>
  readFileSync(resolve(__dirname, '../../../supabase', name), 'utf8')
const pgp = pgPromise()
let db: PGlite
const rows = async (sql: string, params?: unknown[]) =>
  (await db.query(pgp.as.format(sql, params))).rows
const pg = {
  manyOrNone: rows,
  map: async (sql: string, params: unknown[], fn: (row: unknown) => unknown) =>
    (await rows(sql, params)).map(fn),
  tx: async (fn: (tx: unknown) => Promise<void>) =>
    db.transaction(async (tx) => {
      const query = async (sql: string, params?: unknown[]) =>
        (await tx.query(pgp.as.format(sql, params))).rows
      return fn({ manyOrNone: query, one: query, none: query })
    }),
} as unknown as SupabaseDirectClient
const master = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
beforeAll(async () => {
  db = new PGlite()
  await db.exec(
    'create role anon; create role authenticated; create role service_role bypassrls; create table users(id text primary key);'
  )
  await db.exec(ddl('sports_competition_switches.sql'))
  await db.exec(ddl('migrations/2026112102_sports_creation_settings.sql'))
  await db.exec(ddl('migrations/2026112901_optional_sports_ante_caps.sql'))
  await db.exec(`insert into sports_creation_settings(scope,base_ante,ante_cap,group_slugs,starts_on,updated_by)
    values ('nba',125,850,array['nba'],'2027-01-01','previous');
    insert into sports_creation_settings(scope,ante_cap,updated_by) values('global',0,'previous');`)
  await db.exec(ddl('migrations/2026112903_sports_league_automation.sql'))
  await db.exec(ddl('migrations/2026112906_esports_tournament_allowlists.sql'))
})
beforeEach(() => {
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
})
afterEach(() => {
  if (master === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = master
})
afterAll(async () => db.close())
it('loads all automatic leagues, defaults newly provisioned leagues off and uncapped, and preserves existing money settings', async () => {
  const settings = await readLeagueAutomation(pg)
  expect(settings.map((r) => r.scope).sort()).toEqual(
    [...AUTOMATION_SCOPES].sort()
  )
  for (const row of settings) {
    expect(row.enabled).toBe(false)
    if (row.scope === 'nba')
      expect(row).toMatchObject({ baseAnte: 125, cap: 850 })
    else if (row.scope === 'global')
      expect(row).toMatchObject({ baseAnte: null, cap: 0 })
    else
      expect(row).toMatchObject({
        baseAnte: isAutomationLeague(row.scope) ? 100 : null,
        cap: null,
      })
  }
})
it('saves settings together and rejects a stale multi-scope edit or a disabled master before any row changes', async () => {
  const [global] = await readLeagueAutomation(pg, ['global'])
  const [wave] = await readLeagueAutomation(pg, ['wave:4'])
  const [cs] = await readLeagueAutomation(pg, ['cs'])
  const csOn = { ...cs, enabled: true, baseAnte: 130, cap: 0 }
  const waveCapped = { ...wave, cap: 500 }
  await expect(
    saveLeagueAutomation(pg, [{ expected: cs, next: csOn }], 'admin')
  ).rejects.toMatchObject({ code: 409 })
  await expect(
    saveLeagueAutomation(
      pg,
      [
        { expected: cs, next: csOn },
        { expected: wave, next: waveCapped },
        { expected: { ...global, cap: null }, next: global },
      ],
      'admin'
    )
  ).rejects.toMatchObject({ code: 409 })
  await saveLeagueAutomation(
    pg,
    [
      { expected: cs, next: csOn },
      { expected: global, next: global },
      { expected: wave, next: waveCapped },
    ],
    'admin'
  )
  expect(await readLeagueAutomation(pg, ['cs', 'wave:4'])).toEqual([
    csOn,
    waveCapped,
  ])
  await expect(
    saveLeagueAutomation(
      pg,
      [
        { expected: csOn, next: cs },
        { expected: wave, next: waveCapped },
      ],
      'second'
    )
  ).rejects.toMatchObject({ code: 409 })
  expect(
    await rows(
      "select updated_by from sports_creation_settings where scope='global'"
    )
  ).toEqual([{ updated_by: 'previous' }])
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  await expect(
    saveLeagueAutomation(pg, [{ expected: csOn, next: cs }], 'second')
  ).rejects.toMatchObject({ code: 404 })
  expect(await readLeagueAutomation(pg, ['cs', 'wave:4'])).toEqual([
    csOn,
    waveCapped,
  ])
  expect(
    await rows(
      "select updated_by from sports_creation_settings where scope='cs'"
    )
  ).toEqual([{ updated_by: 'admin' }])
  expect(
    await rows(
      "select starts_on::text as date,group_slugs from sports_creation_settings where scope='nba'"
    )
  ).toEqual([{ date: '2027-01-01', group_slugs: ['nba'] }])
})
it('uses the league switch for every NBA phase while ignoring a stale phase switch and preserving the legacy Odds switch', async () => {
  const phases = getSportsCalendar().filter((p) => p.bdlLeagueKey === 'nba')
  expect(phases.length).toBeGreaterThan(1)
  const odds = getSportsCalendar().find(
    (p) => p.oddsKey && p.competitionId === phases[0].competitionId
  )!
  await db.exec("insert into users values('admin')")
  for (const phase of [phases[0], odds]) {
    await db.query(
      'insert into sports_competition_switches(competition_id,phase,enabled,updated_by) values($1,$2,true,$3)',
      [phase.competitionId, phase.phase, 'admin']
    )
  }
  const off = await getCreationSwitches(pg)
  expect(phases.every((p) => off[calendarPhaseKey(p)] === false)).toBe(true)
  const [nba] = await readLeagueAutomation(pg, ['nba'])
  const caps = await readLeagueAutomation(pg, ['wave:1', 'global'])
  await saveLeagueAutomation(
    pg,
    [
      { expected: nba, next: { ...nba, enabled: true } },
      ...caps.map((row) => ({ expected: row, next: row })),
    ],
    'admin'
  )
  const on = await getCreationSwitches(pg)
  expect(phases.every((p) => on[calendarPhaseKey(p)] === true)).toBe(true)
  expect(on[calendarPhaseKey(odds)]).toBe(true)
})

it('retains an explicit empty tournament list and rejects stale changes to it', async () => {
  const [dota] = await readLeagueAutomation(pg, ['dota'])
  expect(dota.esportsTournaments).toContain('The International')
  const none = { ...dota, esportsTournaments: [] }
  await saveLeagueAutomation(pg, [{ expected: dota, next: none }], 'editor')
  expect(await readLeagueAutomation(pg, ['dota'])).toEqual([none])
  await expect(
    saveLeagueAutomation(
      pg,
      [{ expected: dota, next: { ...dota, cap: 0 } }],
      'stale'
    )
  ).rejects.toMatchObject({ code: 409 })
})
