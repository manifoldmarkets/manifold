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
  planKickoffActions,
  readKickoffModes,
  recordKickoffFailure,
  setKickoffEmergency,
  setKickoffMode,
} from 'shared/sports-kickoff-liquidity'
import { SupabaseDirectClient } from 'shared/supabase/init'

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
    'supabase/migrations/2026112901_sports_kickoff_liquidity.sql'
  ),
  'utf8'
)
const INDEXES = fs
  .readFileSync(
    path.join(
      ROOT,
      'supabase/migrations/2026112902_kickoff_action_key_indexes.sql'
    ),
    'utf8'
  )
  // PGlite runs every statement in one session; the concurrent build is for
  // production.
  .replace(/ concurrently /g, ' ')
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
  question text);
create table answers (id text primary key, contract_id text, pool_yes numeric,
  pool_no numeric, subsidy_pool numeric default 0, p numeric default 0.5);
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
        sportsEventId: `odds:basketball_nba:${id}`,
        sportsMarketType: 'moneyline',
        shouldAnswersSumToOne: true,
        ...(o.books === undefined ? {} : { openingBookCount: o.books }),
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

beforeAll(async () => {
  db = new PGlite()
  await db.exec(SCHEMA)
  await db.exec(MIGRATION)
  await db.exec(MIGRATION)
  await db.exec(INDEXES)
  await run(
    `insert into users (id, balance) values ($1, 250000), ('admin', 0)`,
    [HOUSE]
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
    const write = async (
      contractId: string,
      o: { twice?: boolean; leavePending?: boolean } = {}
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
    const leftAdd = await write('left1', { leavePending: true })
    const q3 = await run(query('q3-reconcile'))
    expect(
      q3.map((r) => `${r.contract_id}/${r.user_id}: ${r.finding}`).sort()
    ).toEqual([
      'twice1/bot: more than one row: ran twice?',
      'twice1/house: more than one row: ran twice?',
    ])
    const q3b = await run(query('q3b-done-results'))
    expect(q3b.map((r) => r.idempotency_key)).toEqual([
      'kickoff:twice1:withdraw:1:1',
    ])
    const q3c = await run(query('q3c-pending-left'))
    expect(q3c.map((r) => `${r.liquidity_id}`)).toEqual([leftAdd])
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
    await market('d1', { kickoff: NOW - MIN, ante: 1000, books: 5 })
    await planKickoffActions(pg, ctx(NOW - 30 * MIN))
    const live = (await rows('live', 'd1'))[0]
    const ante = (await rows('dry-run', 'd1')).find((r) => r.action === 'ante')!
    const due = await findDueKickoffWork(pg, NOW)
    const mine = due.filter((d) => d.id === live.id || d.id === ante.id)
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
        (d) => d.id === ante.id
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
    expect(modes).toEqual(
      expect.arrayContaining([row, { target: 'global', mode: 'dry-run' }])
    )
  })
})
