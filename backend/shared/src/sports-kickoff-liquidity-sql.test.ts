import { PGlite } from '@electric-sql/pglite'
import * as fs from 'fs'
import * as path from 'path'
import * as pgPromise from 'pg-promise'
import {
  WITHDRAW_LEAD_MS,
  KickoffModeRow,
} from 'common/sports-kickoff-liquidity'
import {
  findDueKickoffWork,
  getKickoffRows,
  KICKOFF_OUTSTANDING_SQL,
  KickoffContext,
  kickoffCompetitionFor,
  kickoffModeForRow,
  planKickoffActions,
  readKickoffCreationModeLocked,
  readKickoffCreationPolicyLocked,
  readKickoffModes,
  recordKickoffFailure,
  setKickoffEmergency,
  setKickoffMode,
} from 'shared/sports-kickoff-liquidity'
import { SupabaseDirectClient, SupabaseTransaction } from 'shared/supabase/init'

jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  log: Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  }),
}))

jest.setTimeout(120_000)

// The kickoff liquidity job's SQL on one PGlite connection: the migration,
// the planner and due queries, the guarded failure update, and the
// reconciliation queries with faults planted. Locking, deadlocks and
// SERIALIZABLE retries between sessions need a real Postgres (the
// harness the design names); the executor's money path runs there too.

const ROOT = path.join(__dirname, '..', '..')
const MIGRATION = fs.readFileSync(
  path.join(
    ROOT,
    'supabase/migrations/2026113001_sports_kickoff_liquidity.sql'
  ),
  'utf8'
)
// One file per index, each a single concurrent build, so each runs as its
// own autocommit statement. PGlite has one backend, where a concurrent build
// can't run, so here it is a plain build; the files as written ran on a
// real Postgres (the harness).
const INDEX_FILES = [
  'supabase/migrations/2026113002_contract_liquidity_kickoff_action_key.sql',
  'supabase/migrations/2026113003_txns_kickoff_action_key.sql',
].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'))
const INDEXES = INDEX_FILES.map((sql) => sql.replace(/ concurrently /g, ' '))
const query = (name: string) =>
  fs.readFileSync(
    path.join(ROOT, 'scripts/sports-kickoff-liquidity-queries', `${name}.sql`),
    'utf8'
  )

// The tables the job's SQL reads, with the trigger that fills
// contract_liquidity's columns from its data, as in production.
const SCHEMA = `
create or replace function millis_to_ts(millis bigint) returns timestamptz
  language sql immutable as $$ select to_timestamp(millis / 1000.0) $$;
create table users (id text primary key, balance numeric not null default 0);
create table contracts (id text primary key, creator_id text, token text,
  resolution text, outcome_type text, mechanism text, data jsonb,
  close_time timestamptz, created_time timestamptz default now(),
  question text, resolution_time timestamptz);
create table answers (id text primary key, contract_id text, pool_yes numeric,
  pool_no numeric, subsidy_pool numeric default 0, p numeric default 0.5,
  is_other boolean default false);
create table contract_liquidity (contract_id text not null, data jsonb not null,
  liquidity_id text not null, created_time timestamptz default now(),
  user_id text not null, primary key (contract_id, liquidity_id));
create or replace function contract_liquidity_populate_cols() returns trigger
  language plpgsql as $f$
begin
  if new.data is not null then
    new.user_id := (new.data) ->> 'userId';
    new.created_time := millis_to_ts(((new.data) ->> 'createdTime')::bigint);
  end if;
  return new;
end $f$;
create trigger contract_liquidity_populate before insert or update
  on contract_liquidity for each row
  execute function contract_liquidity_populate_cols();
create table txns (amount numeric not null, category text not null,
  created_time timestamptz default now() not null, data jsonb not null,
  from_id text not null, from_type text not null, id text primary key,
  to_id text not null, to_type text not null, token text default 'M$' not null);
create table contract_bets (bet_id text primary key, contract_id text,
  user_id text, amount numeric, data jsonb, created_time timestamptz,
  is_redemption boolean);
`

const pgp = pgPromise()
let db: PGlite
const run = async (sql: string, params?: unknown) =>
  (await db.query(pgp.as.format(sql, params))).rows as Record<string, unknown>[]

// pg-promise's methods, formatting as in production, on the one connection.
const pg = {
  none: async (sql: string, params?: unknown) => {
    await db.exec(pgp.as.format(sql, params))
  },
  one: async (sql: string, params?: unknown) => (await run(sql, params))[0],
  oneOrNone: async (sql: string, params?: unknown) =>
    (await run(sql, params))[0] ?? null,
  manyOrNone: run,
  any: run,
  map: async (
    sql: string,
    params: unknown,
    cb: (row: Record<string, unknown>) => unknown
  ) => (await run(sql, params)).map((r) => cb(r)),
} as unknown as SupabaseDirectClient

const HOUSE = 'house'
const MIN = 60 * 1000
const HOUR = 60 * MIN
const NOW = Date.UTC(2026, 10, 30, 0, 0)
const ctx = (now = NOW): KickoffContext => ({
  houseId: HOUSE,
  cap: 'live',
  switches: { lpUnitsEnabled: true, linkedPoolWithdrawalEnabled: true },
  now: () => now,
})

let n = 0
const market = async (
  id: string,
  o: {
    kickoff?: number
    ante?: number
    books?: number
    mechanism?: string
    resolution?: string
    sportKey?: string
    competitionId?: string
  } = {}
) => {
  const kickoff = o.kickoff ?? NOW + 2 * HOUR
  await run(
    `insert into contracts (id, creator_id, token, resolution, outcome_type,
       mechanism, data, close_time, question)
     values ($1, $2, 'MANA', $3, 'MULTIPLE_CHOICE', $4, $5, $6, $1)`,
    [
      id,
      HOUSE,
      o.resolution ?? null,
      o.mechanism ?? 'cpmm-multi-2',
      JSON.stringify({
        sportsStartTimestamp: new Date(kickoff).toISOString(),
        sportsEventId: `odds:${o.sportKey ?? 'basketball_nba'}:${id}`,
        sportsMarketType: 'moneyline',
        shouldAnswersSumToOne: true,
        ...(o.books === undefined ? {} : { openingBookCount: o.books }),
        ...(o.competitionId === undefined
          ? {}
          : { sportsCompetitionId: o.competitionId }),
      }),
      new Date(kickoff + 3 * HOUR).toISOString(),
    ]
  )
  await liq(id, { userId: HOUSE, amount: o.ante ?? 2000, isAnte: true })
}
const liq = async (contractId: string, d: object) => {
  const id = `l${++n}`
  await run(
    `insert into contract_liquidity (contract_id, liquidity_id, data, user_id)
     values ($1, $2, $3, 'x')`,
    [contractId, id, JSON.stringify({ id, contractId, createdTime: NOW, ...d })]
  )
  return id
}
const rows = async (kind: 'live' | 'dry-run', contractId: string) =>
  getKickoffRows(pg, kind, { contractIds: [contractId] })

// The competitions' controls, after the first migration.
const CONTROLS = fs.readFileSync(
  path.join(
    ROOT,
    'supabase/migrations/2026113006_sports_kickoff_liquidity_competition_controls.sql'
  ),
  'utf8'
)
// The competitions this file's markets are in, both controls on (at
// Ṁ2,000, leaving Ṁ1,000), as an admin sets them on /admin/sports.
const COMPETITIONS = ['nba-regular-2026-27', 'cfb-cfp-2027', 'cfb-regular-2026']

beforeAll(async () => {
  db = new PGlite()
  await db.exec(SCHEMA)
  await db.exec(MIGRATION)
  await db.exec(MIGRATION)
  await db.exec(CONTROLS)
  await db.exec(CONTROLS)
  for (const statement of INDEXES) await db.exec(statement)
  await run(
    `insert into users (id, balance) values ($1, 250000), ('admin', 0)`,
    [HOUSE]
  )
  for (const id of COMPETITIONS)
    await setKickoffMode(
      pg,
      {
        target: `competition:${id}`,
        mode: 'live',
        autoAdd: true,
        autoWithdraw: true,
      },
      'admin'
    )
})
afterAll(async () => {
  await db.close()
})

describe('the migration', () => {
  it('runs twice, and the dry-run table has the live one’s checks and keys', async () => {
    await market('mig')
    const insert = (table: string, state: string, key: string) =>
      run(
        `insert into ${table} (contract_id, action, state, kickoff_time,
           due_time, give_up_time, idempotency_key)
         values ('mig', 'withdraw', $1, now(), now(), now(), $2)`,
        [state, key]
      )
    for (const table of [
      'sports_kickoff_liquidity_actions',
      'sports_kickoff_liquidity_dry_runs',
    ]) {
      await expect(insert(table, 'running', `${table}:x`)).rejects.toThrow()
      await insert(table, 'planned', `${table}:k`)
      await expect(insert(table, 'planned', `${table}:k`)).rejects.toThrow()
      await expect(
        run(
          `insert into ${table} (contract_id, action, seq, kickoff_time,
             due_time, give_up_time, idempotency_key)
           values ('mig', 'ante', 2, now(), now(), now(), $1)`,
          [`${table}:ante2`]
        )
      ).rejects.toThrow()
    }
    await expect(
      run(
        `insert into sports_kickoff_liquidity_modes (target, mode, updated_by)
         values ('global', 'on', 'admin')`
      )
    ).rejects.toThrow()
  })

  it('builds each key index in a file of its own, one concurrent statement each', () => {
    for (const sql of INDEX_FILES) {
      const code = sql
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith('--'))
        .join(' ')
      expect(code.match(/;/g)).toHaveLength(1)
      expect(code).toMatch(/create index concurrently if not exists/)
    }
  })

  it('has the partial key indexes on the ledger', async () => {
    const found = await run(
      `select indexname from pg_indexes where indexname like '%kickoff_action_key'
       order by 1`
    )
    expect(found.map((r) => r.indexname)).toEqual([
      'contract_liquidity_kickoff_action_key',
      'txns_kickoff_action_key',
    ])
  })

  it('fails fast on a lock rather than queue bets behind its foreign keys and alters (second review, P1)', () => {
    for (const name of [
      '2026113001_sports_kickoff_liquidity',
      '2026113004_sports_kickoff_liquidity_heartbeat',
      '2026113005_sports_kickoff_keep_amount',
      '2026113006_sports_kickoff_liquidity_competition_controls',
    ]) {
      const statements = fs
        .readFileSync(
          path.join(ROOT, `supabase/migrations/${name}.sql`),
          'utf8'
        )
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith('--'))
        .join(' ')
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
      expect([name, statements[0]]).toEqual([name, "set lock_timeout = '5s'"])
      expect([name, statements[statements.length - 1]]).toEqual([
        name,
        'reset lock_timeout',
      ])
    }
  })

  it('creates the heartbeat table in a migration of its own, after a database that ran the first one without it', async () => {
    expect(MIGRATION).not.toMatch(
      /create table if not exists\s+sports_kickoff_liquidity_heartbeat/
    )
    const heartbeat = fs.readFileSync(
      path.join(
        ROOT,
        'supabase/migrations/2026113004_sports_kickoff_liquidity_heartbeat.sql'
      ),
      'utf8'
    )
    await db.exec(heartbeat)
    await db.exec(heartbeat)
    await run(
      `insert into sports_kickoff_liquidity_heartbeat (id, line, switches, mode)
       values ('scheduler', 'x', '{}'::jsonb, 'off')`
    )
    expect(
      await run(`select id, mode from sports_kickoff_liquidity_heartbeat`)
    ).toEqual([{ id: 'scheduler', mode: 'off' }])
  })
})

describe('the reconciliation queries', () => {
  it('all run, with their parameters', async () => {
    const t = new Date(NOW).toISOString()
    const params: { [name: string]: unknown[] } = {
      'q1-slate': [t, t],
      'q2-week': [],
      'q3-reconcile': [],
      'q3b-done-results': [],
      'q3b-retained-results': [],
      'q3c-pending-left': [],
      'q4-funded-markets': [HOUSE],
      'q5-cost-and-volume': [HOUSE, ['mig']],
      'q6-balance': [HOUSE],
      'q6-outstanding': [HOUSE],
      'q6-hypothetical-outstanding': [HOUSE],
      'q6-hypothetical-cash': [HOUSE],
      'q6-games-per-day': [HOUSE],
    }
    for (const [name, p] of Object.entries(params))
      await expect(run(query(name), p)).resolves.toBeDefined()
  })

  it('give the heartbeat its outstanding from the same statement as Q6', () => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
    expect(norm(KICKOFF_OUTSTANDING_SQL)).toBe(norm(query('q6-outstanding')))
  })

  it('find a withdrawal that ran twice and an add that kept its pending, and nothing in a correct one', async () => {
    // pendingRows: what the result says of the add row. 'took' (it gave its
    // 300 back), 'unlisted' (the result doesn't name it), 'lied' (says it
    // took the 300 while the row kept it).
    const write = async (
      contractId: string,
      o: {
        twice?: boolean
        leavePending?: boolean
        pendingRows?: 'took' | 'unlisted'
        // A named amount, its row recorded as left with `after`.
        named?: { after: number }
      } = {}
    ) => {
      await market(contractId, { kickoff: NOW - HOUR })
      const add = await liq(contractId, {
        userId: 'bot',
        amount: 300,
        shares: 0,
        pending: o.leavePending ? 300 : 0,
        createdTime: NOW - 2 * HOUR,
      })
      const key = `kickoff:${contractId}:withdraw:1:1`
      const at = NOW - HOUR - 2 * MIN + 10_000
      const provisionIds: string[] = []
      const txnIds: string[] = []
      for (let i = 0; i < (o.twice ? 2 : 1); i++)
        for (const [user, credit, burn] of [
          [HOUSE, 1000, 1000],
          ['bot', 300, 0],
        ] as const) {
          provisionIds.push(
            await liq(contractId, {
              userId: user,
              amount: -credit,
              shares: -burn,
              kickoffActionKey: key,
              createdTime: at,
            })
          )
          const tid = `t${++n}`
          txnIds.push(tid)
          await run(
            `insert into txns (id, amount, category, data, from_id, from_type,
               to_id, to_type, created_time)
             values ($1, $2, 'REMOVE_SUBSIDY', $3, $4, 'CONTRACT', $5, 'USER', $6)`,
            [
              tid,
              credit,
              JSON.stringify({ data: { kickoffActionKey: key } }),
              contractId,
              user,
              new Date(at).toISOString(),
            ]
          )
        }
      await run(
        `insert into sports_kickoff_liquidity_actions (contract_id, action,
           state, kickoff_time, due_time, give_up_time, idempotency_key,
           result, finished_time, created_time)
         values ($1, 'withdraw', 'done', $2, $3, $4, $5, $6, $7, $8)`,
        [
          contractId,
          new Date(NOW - HOUR).toISOString(),
          new Date(NOW - HOUR - 2 * MIN).toISOString(),
          new Date(NOW + 2 * HOUR).toISOString(),
          key,
          JSON.stringify({
            amount: 1300,
            pendingTaken: 300,
            poolAmount: 1000,
            planned: 1300,
            pendingLeft: 0,
            pendingRows:
              o.pendingRows === 'unlisted'
                ? []
                : [
                    {
                      id: add,
                      userId: 'bot',
                      before: 300,
                      after: o.named?.after ?? 0,
                      returned: 300,
                    },
                  ],
            request: o.named
              ? { amount: 1300 }
              : { allPendingThenPoolsDownTo: 1000 },
            cappedBy: [],
            credits: { [HOUSE]: 1000, bot: 300 },
            burns: { [HOUSE]: 1000, bot: 0 },
            provisionIds: o.twice ? provisionIds.slice(0, 2) : provisionIds,
            txnIds: o.twice ? txnIds.slice(0, 2) : txnIds,
          }),
          new Date(at).toISOString(),
          // Created recently, so the 30-day windows see it.
          new Date(Date.now() - HOUR).toISOString(),
        ]
      )
      return add
    }
    await write('ok1')
    await write('twice1', { twice: true })
    // The result names the row and says it took the 300; the row kept it.
    const leftAdd = await write('left1', { leavePending: true })
    // The result doesn't name the row at all, and adds up: only Q3c, which
    // reads the add rows themselves, finds it.
    const hiddenAdd = await write('hidden1', {
      leavePending: true,
      pendingRows: 'unlisted',
    })
    // A named amount that paid the row's 300 back, whose row kept the 300 and
    // whose result says it was left with 300: arithmetic no row can have
    // (Q3b), and a row holding more than it gave up leaves (Q3c).
    const namedAdd = await write('named1', {
      leavePending: true,
      named: { after: 300 },
    })
    // The same amount written as it was: nothing to find.
    await write('named-ok1', { named: { after: 0 } })
    const q3 = await run(query('q3-reconcile'))
    expect(
      q3.map((r) => `${r.contract_id}/${r.user_id}: ${r.finding}`).sort()
    ).toEqual([
      'twice1/bot: more than one row: ran twice?',
      'twice1/house: more than one row: ran twice?',
    ])
    const q3b = await run(query('q3b-done-results'))
    expect(q3b.map((r) => r.idempotency_key).sort()).toEqual([
      'kickoff:left1:withdraw:1:1',
      'kickoff:named1:withdraw:1:1',
      'kickoff:twice1:withdraw:1:1',
    ])
    const q3c = await run(query('q3c-pending-left'))
    expect(q3c.map((r) => `${r.liquidity_id}`).sort()).toEqual(
      [leftAdd, hiddenAdd, namedAdd].sort()
    )
  })

  it('Q4 reads lateness from the withdrawal that made the first payment, whatever its seq', async () => {
    await market('q4late', { kickoff: NOW - HOUR })
    const action = (seq: number, state: string, result: object) =>
      run(
        `insert into sports_kickoff_liquidity_actions (contract_id, action,
           seq, state, kickoff_time, due_time, give_up_time, idempotency_key,
           result, finished_time, created_time, plan)
         values ('q4late', 'withdraw', $1, $2, $3, $4, $5, $6, $7, $8, $9,
           '{"withdrawTo": 1000, "target": 1000}'::jsonb)`,
        [
          seq,
          state,
          new Date(NOW - HOUR).toISOString(),
          new Date(NOW - HOUR - 2 * MIN).toISOString(),
          new Date(NOW + 2 * HOUR).toISOString(),
          `kickoff:q4late:withdraw:1:${seq}`,
          JSON.stringify(result),
          new Date(NOW - HOUR - MIN).toISOString(),
          new Date(Date.now() - HOUR).toISOString(),
        ]
      )
    // Sequence 1 finished without paying; sequence 2 paid before the seeded
    // kickoff but after a start the provider confirmed earlier.
    await action(1, 'needs_attention', { reason: 'circuit breaker' })
    const at = NOW - HOUR - MIN
    const key = 'kickoff:q4late:withdraw:1:2'
    const provision = await liq('q4late', {
      userId: HOUSE,
      amount: -1000,
      shares: -1000,
      kickoffActionKey: key,
      createdTime: at,
    })
    await action(2, 'done', {
      amount: 1000,
      pendingTaken: 0,
      poolAmount: 1000,
      planned: 1000,
      capped: false,
      shortfall: 0,
      cappedBy: [],
      credits: { [HOUSE]: 1000 },
      provisionIds: [provision],
      incident: true,
      secondsLate: 600,
    })
    const q4 = await run(query('q4-funded-markets'), [HOUSE])
    expect(q4.find((r) => r.contract_id === 'q4late')?.finding).toBe(
      'withdrawal late'
    )
  })
})

describe('the planner', () => {
  it('plans a withdrawal in both plans, and a hypothetical ante only for a good line opened under the budget', async () => {
    await market('good', { ante: 1000, books: 5 })
    await market('thin', { ante: 1000, books: 2 })
    await market('old', { ante: 1000 })
    await market('funded', { ante: 2000, books: 6 })
    await market('v1', { ante: 1000, books: 5, mechanism: 'cpmm-multi-1' })
    const first = await planKickoffActions(pg, ctx())
    expect(first.inserted).toBeGreaterThan(0)
    const actions = async (id: string) => ({
      live: (await rows('live', id)).map((r) => r.action),
      dry: (await rows('dry-run', id)).map((r) => r.action),
    })
    expect(await actions('good')).toEqual({
      live: ['withdraw'],
      dry: ['ante', 'withdraw'],
    })
    expect(await actions('thin')).toEqual({
      live: ['withdraw'],
      dry: ['withdraw'],
    })
    expect(await actions('old')).toEqual({
      live: ['withdraw'],
      dry: ['withdraw'],
    })
    expect(await actions('funded')).toEqual({
      live: ['withdraw'],
      dry: ['withdraw'],
    })
    expect(await actions('v1')).toEqual({ live: [], dry: [] })
    const [w] = await rows('live', 'good')
    expect(w.dueTime).toBe(NOW + 2 * HOUR - WITHDRAW_LEAD_MS)
    expect(w.giveUpTime).toBe(NOW + 5 * HOUR)
    expect(w.idempotencyKey).toBe('kickoff:good:withdraw:1:1')
    expect(w.plan.competitionId).toBe('nba-regular-2026-27')
    const [ante] = (await rows('dry-run', 'good')).filter(
      (r) => r.action === 'ante'
    )
    expect(ante.dueTime).toBe(NOW)
    expect(ante.giveUpTime).toBe(w.dueTime)
    // Planning again adds nothing.
    expect((await planKickoffActions(pg, ctx())).inserted).toBe(0)
  })

  it('plans a market by the competition that created it: a CFP game in bowl season', async () => {
    // 20 Dec: the calendar puts an NCAAF game in Bowl Season (cfb-regular)
    // first, though the CFP window holds it too.
    const kickoff = Date.UTC(2026, 11, 20, 1, 0)
    expect(kickoffCompetitionFor('americanfootball_ncaaf', kickoff)).toBe(
      'cfb-regular-2026'
    )
    const o = {
      kickoff,
      ante: 1000,
      books: 5,
      sportKey: 'americanfootball_ncaaf',
    }
    await market('cfp1', { ...o, competitionId: 'cfb-cfp-2027' })
    await market('bowl1', { ...o, competitionId: 'cfb-regular-2026' })
    // Made before the competition was recorded: the calendar's.
    await market('older1', o)
    await planKickoffActions(pg, ctx())
    const plan = async (id: string) => (await rows('live', id))[0].plan
    expect((await plan('cfp1')).competitionId).toBe('cfb-cfp-2027')
    expect((await plan('bowl1')).competitionId).toBe('cfb-regular-2026')
    expect((await plan('older1')).competitionId).toBe('cfb-regular-2026')
    // The CFP's switch runs the CFP game, and only it.
    const modes: KickoffModeRow[] = [
      { target: 'global', mode: 'live' },
      { target: 'competition:cfb-cfp-2027', mode: 'live' },
      { target: 'competition:cfb-regular-2026', mode: 'off' },
    ]
    const [cfp] = await rows('live', 'cfp1')
    const [bowl] = await rows('live', 'bowl1')
    expect(kickoffModeForRow(ctx(), modes, cfp)).toBe('live')
    expect(kickoffModeForRow(ctx(), modes, bowl)).toBe('off')
  })

  it('keeps the seeded time when the kickoff moves later, and follows it earlier', async () => {
    await market('moved', { ante: 1000, books: 5 })
    await planKickoffActions(pg, ctx())
    const setKickoff = (t: number) =>
      run(
        `update contracts set data = data || $2, close_time = $3 where id = $1`,
        [
          'moved',
          JSON.stringify({ sportsStartTimestamp: new Date(t).toISOString() }),
          new Date(t + 3 * HOUR).toISOString(),
        ]
      )
    await setKickoff(NOW + 26 * HOUR)
    await planKickoffActions(pg, ctx())
    expect((await rows('live', 'moved'))[0].dueTime).toBe(
      NOW + 2 * HOUR - WITHDRAW_LEAD_MS
    )
    await setKickoff(NOW + HOUR)
    await planKickoffActions(pg, ctx())
    const [w] = await rows('live', 'moved')
    expect(w.dueTime).toBe(NOW + HOUR - WITHDRAW_LEAD_MS)
    expect(w.giveUpTime).toBe(NOW + 4 * HOUR)
    const ante = (await rows('dry-run', 'moved')).find(
      (r) => r.action === 'ante'
    )!
    expect(ante.giveUpTime).toBe(NOW + HOUR - WITHDRAW_LEAD_MS)
  })

  it('makes a funded withdrawal due at once on an emergency trigger, and leaves a finished one alone', async () => {
    await market('em', { kickoff: NOW + 20 * MIN })
    await planKickoffActions(pg, ctx())
    expect(
      await setKickoffEmergency(pg, {
        contractId: 'em',
        reason: 'started',
        observedTime: NOW,
        detail: { completed: false },
      })
    ).toBe(2)
    const [w] = await rows('live', 'em')
    expect(w.dueTime).toBe(NOW)
    expect(w.emergencyReason).toBe('started')
    const due = await findDueKickoffWork(pg, NOW)
    expect(due.some((d) => d.kind === 'live' && d.id === w.id)).toBe(true)
    await run(
      `update sports_kickoff_liquidity_actions set state = 'done' where id = $1`,
      [w.id]
    )
    expect(
      await setKickoffEmergency(pg, {
        contractId: 'em',
        reason: 'again',
        observedTime: NOW,
        kinds: ['live'],
      })
    ).toBe(0)
  })
})

describe('the due query and the guarded failure update', () => {
  it('puts funded withdrawals first, respects a backoff, and never overwrites a finished row', async () => {
    // d1's withdrawal is due; so is d2's hypothetical ante (its give-up is
    // its own withdrawal's due time, still ahead).
    await market('d1', { kickoff: NOW - MIN, ante: 1000, books: 5 })
    await market('d2', { kickoff: NOW + 2 * HOUR, ante: 1000, books: 5 })
    await planKickoffActions(pg, ctx(NOW - 30 * MIN))
    const live = (await rows('live', 'd1'))[0]
    const ante = (await rows('dry-run', 'd2')).find((r) => r.action === 'ante')!
    const due = await findDueKickoffWork(pg, NOW)
    // The two tables number their rows apart: match on both.
    const mine = due.filter(
      (d) =>
        (d.kind === 'live' && d.id === live.id) ||
        (d.kind === 'dry-run' && d.id === ante.id)
    )
    expect(mine.map((d) => `${d.kind}:${d.action}`)).toEqual([
      'live:withdraw',
      'dry-run:ante',
    ])
    // A failing ante waits out its backoff.
    await recordKickoffFailure(pg, 'dry-run', ante.id, 'boom', NOW + 2 * MIN)
    expect(
      (await findDueKickoffWork(pg, NOW)).some(
        (d) => d.kind === 'dry-run' && d.id === ante.id
      )
    ).toBe(false)
    const [failed] = await getKickoffRows(pg, 'dry-run', { ids: [ante.id] })
    expect(failed).toMatchObject({
      state: 'failed',
      attempts: 1,
      lastError: 'boom',
    })
    // Finished rows are never overwritten.
    for (const state of ['done', 'retained', 'skipped', 'needs_attention']) {
      await run(
        `update sports_kickoff_liquidity_actions set state = $2 where id = $1`,
        [live.id, state]
      )
      expect(
        await recordKickoffFailure(pg, 'live', live.id, 'late', undefined)
      ).toBeNull()
      const [after] = await getKickoffRows(pg, 'live', { ids: [live.id] })
      expect(after.state).toBe(state)
    }
    // A row past give-up is not due.
    expect(
      (await findDueKickoffWork(pg, NOW + 10 * HOUR)).some(
        (d) => d.kind === 'dry-run' && d.id === ante.id
      )
    ).toBe(false)
  })
})

describe('the attention list', () => {
  it('selects terminal errors and finished withdrawals flagged for attention, in SQL', async () => {
    for (const id of ['att1', 'att2', 'att3'])
      await market(id, { kickoff: NOW - HOUR })
    await planKickoffActions(pg, ctx(NOW - 2 * HOUR))
    const set = async (id: string, state: string, result: object) =>
      run(
        `update sports_kickoff_liquidity_actions set state = $2, result = $3
         where contract_id = $1`,
        [id, state, JSON.stringify(result)]
      )
    await set('att1', 'needs_attention', { reason: 'mismatch' })
    await set('att2', 'done', { attention: true })
    await set('att3', 'done', { attention: false })
    const found = await getKickoffRows(pg, 'live', {
      attentionSince: NOW - 30 * 24 * HOUR,
    })
    expect(
      found
        .map((r) => r.contractId)
        .filter((id) => id.startsWith('att'))
        .sort()
    ).toEqual(['att1', 'att2'])
    // Older than the window: not listed.
    expect(
      (await getKickoffRows(pg, 'live', { attentionSince: NOW })).some((r) =>
        r.contractId.startsWith('att')
      )
    ).toBe(false)
  })
})

describe('the admin switch', () => {
  it('reads back what was set, live window included', async () => {
    const row: KickoffModeRow = {
      target: 'competition:nba-regular-2026-27',
      mode: 'live',
      liveFrom: NOW,
      liveUntil: NOW + HOUR,
    }
    await setKickoffMode(pg, row, 'admin')
    await setKickoffMode(pg, { target: 'global', mode: 'dry-run' }, 'admin')
    const modes = await readKickoffModes(pg)
    // A competition's row carries its controls (here set on at the start).
    expect(modes).toEqual(
      expect.arrayContaining([
        {
          ...row,
          autoAdd: true,
          addAnte: 2000,
          autoWithdraw: true,
          withdrawTo: 1000,
        },
        { target: 'global', mode: 'dry-run' },
      ])
    )
  })

  it('keeps a competition’s controls off at Ṁ2,000 and Ṁ1,000 left until set, and each as set after', async () => {
    const target = 'competition:epl-2026-27'
    const read = async () =>
      (await readKickoffModes(pg)).find((m) => m.target === target)
    await setKickoffMode(pg, { target, mode: 'live' }, 'admin')
    expect(await read()).toEqual({
      target,
      mode: 'live',
      autoAdd: false,
      addAnte: 2000,
      autoWithdraw: false,
      withdrawTo: 1000,
    })
    await setKickoffMode(
      pg,
      { target, mode: 'live', autoAdd: true, addAnte: 2500 },
      'admin'
    )
    await setKickoffMode(
      pg,
      { target, mode: 'dry-run', autoWithdraw: true, withdrawTo: 400 },
      'admin'
    )
    expect(await read()).toEqual({
      target,
      mode: 'dry-run',
      autoAdd: true,
      addAnte: 2500,
      autoWithdraw: true,
      withdrawTo: 400,
    })
    for (const bad of [
      { target: 'global', mode: 'live' as const, autoAdd: true },
      { target: 'game:abc', mode: 'off' as const, withdrawTo: 10 },
      { target, mode: 'live' as const, addAnte: 0 },
      { target, mode: 'live' as const, addAnte: 10_001 },
      { target, mode: 'live' as const, withdrawTo: -1 },
      { target, mode: 'live' as const, withdrawTo: 2.5 },
    ])
      await expect(setKickoffMode(pg, bad, 'admin')).rejects.toThrow()
    // The table refuses them too.
    await expect(
      run(
        `update sports_kickoff_liquidity_modes set withdraw_to = -1
         where target = $1`,
        [target]
      )
    ).rejects.toThrow()
    await expect(
      run(
        `update sports_kickoff_liquidity_modes
         set live_from = now(), live_until = now() - interval '1 hour'
         where target = $1`,
        [target]
      )
    ).rejects.toThrow()
    expect((await read())?.withdrawTo).toBe(400)
  })

  it('refuses a save made from a stale view with 409, and a controls save never touches the mode (second review, P2)', async () => {
    const target = 'competition:mls-2027'
    const read = async () =>
      (await readKickoffModes(pg)).find((m) => m.target === target)
    const updated = async () =>
      Number(
        (
          await run(
            `select floor(extract(epoch from updated_time) * 1000)::bigint as ms
             from sports_kickoff_liquidity_modes where target = $1`,
            [target]
          )
        )[0].ms
      )
    await setKickoffMode(
      pg,
      { target, mode: 'live', autoWithdraw: true, expectedUpdatedTime: 0 },
      'admin'
    )
    const seen = await updated()
    // Another admin switches it off; the first one's view is now stale.
    await setKickoffMode(pg, { target, mode: 'off' }, 'admin')
    await run(
      `update sports_kickoff_liquidity_modes
       set updated_time = updated_time + interval '1 second' where target = $1`,
      [target]
    )
    await expect(
      setKickoffMode(
        pg,
        { target, withdrawTo: 600, expectedUpdatedTime: seen },
        'admin'
      )
    ).rejects.toMatchObject({ code: 409 })
    // As if new: refused too, the row being there.
    await expect(
      setKickoffMode(
        pg,
        { target, withdrawTo: 600, expectedUpdatedTime: 0 },
        'admin'
      )
    ).rejects.toMatchObject({ code: 409 })
    expect(await read()).toMatchObject({ mode: 'off', withdrawTo: 1000 })
    // From a fresh view, only the amount changes: the mode stays off.
    await setKickoffMode(
      pg,
      { target, withdrawTo: 600, expectedUpdatedTime: await updated() },
      'admin'
    )
    expect(await read()).toMatchObject({
      mode: 'off',
      autoWithdraw: true,
      withdrawTo: 600,
    })
  })

  it('gives creation the competition’s auto-add and its ante, under the rows’ share lock', async () => {
    await setKickoffMode(pg, { target: 'global', mode: 'live' }, 'admin')
    await setKickoffMode(
      pg,
      {
        target: 'competition:nfl-2026',
        mode: 'live',
        autoAdd: true,
        addAnte: 3000,
      },
      'admin'
    )
    const tx = pg as unknown as SupabaseTransaction
    const read = (competitionId: string) =>
      readKickoffCreationPolicyLocked(
        tx,
        { cap: 'live' },
        { competitionId, kickoffTime: NOW + 2 * HOUR }
      )
    expect(await read('nfl-2026')).toMatchObject({
      mode: 'live',
      autoAdd: true,
      addAnte: 3000,
    })
    expect(await read('no-such-competition')).toMatchObject({
      mode: 'off',
      autoAdd: false,
    })
    await setKickoffMode(
      pg,
      { target: 'competition:nfl-2026', mode: 'live', autoAdd: false },
      'admin'
    )
    expect(await read('nfl-2026')).toMatchObject({ autoAdd: false })
  })

  it('keeps the window when only the mode changes, and clears it when asked', async () => {
    const target = 'competition:mlb-2027'
    const read = async () =>
      (await readKickoffModes(pg)).find((m) => m.target === target)
    await setKickoffMode(
      pg,
      { target, mode: 'live', liveFrom: NOW, liveUntil: NOW + HOUR },
      'admin'
    )
    await setKickoffMode(pg, { target, mode: 'drain' }, 'admin')
    const off = {
      autoAdd: false,
      addAnte: 2000,
      autoWithdraw: false,
      withdrawTo: 1000,
    }
    expect(await read()).toEqual({
      target,
      mode: 'drain',
      liveFrom: NOW,
      liveUntil: NOW + HOUR,
      ...off,
    })
    await setKickoffMode(
      pg,
      { target, mode: 'live', clearWindow: true },
      'admin'
    )
    expect(await read()).toEqual({ target, mode: 'live', ...off })
  })

  it('refuses a one-sided edit that would leave the window ending before it starts', async () => {
    const target = 'competition:nhl-2026-27'
    const read = async () =>
      (await readKickoffModes(pg)).find((m) => m.target === target)
    await setKickoffMode(
      pg,
      { target, mode: 'live', liveFrom: NOW, liveUntil: NOW + HOUR },
      'admin'
    )
    await expect(
      setKickoffMode(
        pg,
        { target, mode: 'live', liveFrom: NOW + 2 * HOUR },
        'admin'
      )
    ).rejects.toThrow(/before/)
    await expect(
      setKickoffMode(pg, { target, mode: 'live', liveUntil: NOW }, 'admin')
    ).rejects.toThrow(/before/)
    expect(await read()).toMatchObject({
      mode: 'live',
      liveFrom: NOW,
      liveUntil: NOW + HOUR,
    })
  })

  it('gives the creation its mode from the global and competition rows', async () => {
    await setKickoffMode(pg, { target: 'global', mode: 'live' }, 'admin')
    await setKickoffMode(
      pg,
      { target: 'competition:nfl-2026', mode: 'live' },
      'admin'
    )
    const tx = pg as unknown as SupabaseTransaction
    const read = (competitionId: string) =>
      readKickoffCreationModeLocked(
        tx,
        { cap: 'live' },
        {
          competitionId,
          kickoffTime: NOW + 2 * HOUR,
        }
      )
    expect(await read('nfl-2026')).toBe('live')
    expect(await read('no-such-competition')).toBe('off')
    await setKickoffMode(pg, { target: 'global', mode: 'off' }, 'admin')
    expect(await read('nfl-2026')).toBe('off')
    await setKickoffMode(pg, { target: 'global', mode: 'dry-run' }, 'admin')
  })
})
