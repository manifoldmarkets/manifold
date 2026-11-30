// The kickoff liquidity job's executor end to end on PGlite, on one
// connection with real transactions: the planner, the executor, the run and
// the shared withdrawal core as they are, writing the ledger rows (the
// provisions through insertLiquidity, the answers and the market through
// their own update helpers) that the reconciliation queries then read. Stood
// in for: the market read (getContract, the stored row and its answers),
// the credits (a txn row and the balance, as runTxn writes them) and the
// announcements. Races between sessions (locks, SERIALIZABLE retries) need
// several connections: they run in the real-Postgres harness, outside CI.
import { PGlite } from '@electric-sql/pglite'
import * as fs from 'fs'
import * as path from 'path'

jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  getContract: jest.fn(),
  getUser: jest.fn(),
  log: Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  }),
}))
jest.mock('shared/monitoring/log', () => ({
  ...jest.requireActual('shared/monitoring/log'),
  log: Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  }),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/supabase/users', () => ({ broadcastUserUpdates: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewSubsidy: jest.fn(),
  broadcastUpdatedAnswers: jest.fn(),
  broadcastUpdatedContract: jest.fn(),
}))
jest.mock(
  'shared/notifications/create-liquidity-returned-notifications',
  () => ({ createLiquidityReturnedNotifications: jest.fn() })
)
// The withdrawal's own plan, as it is, unless a test makes it refuse once.
jest.mock('common/liquidity-withdrawal', () => {
  const actual = jest.requireActual('common/liquidity-withdrawal')
  return {
    ...actual,
    getLiquidityWithdrawalPlan: jest.fn(actual.getLiquidityWithdrawalPlan),
  }
})

import * as pgPromise from 'pg-promise'
import { cpmmMulti2SumToOneCreationPools } from 'common/calculate-cpmm'
import { Contract } from 'common/contract'
import { getLiquidityWithdrawalPlan } from 'common/liquidity-withdrawal'
import {
  KICKOFF_BUDGET,
  kickoffGameTarget,
  WITHDRAW_LEAD_MS,
} from 'common/sports-kickoff-liquidity'
import { kickoffCompetitionTarget } from 'common/sports-kickoff-liquidity'
import { convertAnswer } from 'common/supabase/contracts'
import { Row } from 'common/supabase/utils'
import {
  addKickoffFollowUp,
  executeKickoffAction,
  getKickoffRows,
  KickoffContext,
  planKickoffActions,
  newKickoffProviderState,
  runKickoffLiquidity,
  setKickoffEmergency,
  setKickoffMode,
} from 'shared/sports-kickoff-liquidity'
import { SupabaseDirectClient, SupabaseTransaction } from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { getContract, getUser, log } from 'shared/utils'

jest.setTimeout(300_000)

const ROOT = path.join(__dirname, '..', '..')
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')
const MIGRATIONS = [
  'supabase/migrations/2026113001_sports_kickoff_liquidity.sql',
  'supabase/migrations/2026113004_sports_kickoff_liquidity_heartbeat.sql',
  'supabase/migrations/2026113006_sports_kickoff_liquidity_competition_controls.sql',
].map(read)
const QUERY = (name: string) =>
  read(`scripts/sports-kickoff-liquidity-queries/${name}.sql`)

// The tables the job, the core and the queries read, with production's
// column names; contract_liquidity's columns from its data, as in
// production.
const SCHEMA = `
create or replace function millis_to_ts(millis bigint) returns timestamptz
  language sql immutable as $$ select to_timestamp(millis / 1000.0) $$;
create table users (id text primary key, balance numeric not null default 0);
create table contracts (id text primary key, creator_id text, token text,
  resolution text, outcome_type text, mechanism text, data jsonb not null,
  close_time timestamptz, created_time timestamptz default now(),
  question text, resolution_time timestamptz, importance_score numeric,
  visibility text default 'public');
create table answers (id text primary key, index int, contract_id text,
  user_id text, text text, color text, pool_yes numeric, pool_no numeric,
  p numeric, prob numeric, total_liquidity numeric,
  subsidy_pool numeric default 0, created_time timestamptz default now(),
  is_other boolean default false, resolution text,
  resolution_time timestamptz, resolution_probability numeric,
  resolver_id text, prob_change_day numeric, prob_change_week numeric,
  prob_change_month numeric, image_url text, short_text text,
  midpoint numeric, volume numeric);
create table contract_liquidity (contract_id text not null, data jsonb not null,
  liquidity_id text not null, created_time timestamptz default now(),
  user_id text not null, answer_id text,
  primary key (contract_id, liquidity_id));
create or replace function contract_liquidity_populate_cols() returns trigger
  language plpgsql as $f$
begin
  if new.data is not null then
    new.user_id := (new.data) ->> 'userId';
    new.answer_id := (new.data) ->> 'answerId';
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
  answer_id text, user_id text, amount numeric, prob_before numeric,
  data jsonb, created_time timestamptz, is_redemption boolean);
create table user_contract_metrics (contract_id text, user_id text,
  total_shares_yes numeric, total_shares_no numeric, loan numeric default 0,
  margin_loan numeric default 0, data jsonb);
create table user_contract_loans (contract_id text, user_id text,
  loan_day_integral numeric);
create table sports_creation_settings (scope text primary key,
  kickoff_withdraw_pct integer not null default 0);
`

type Rec = Record<string, unknown>
const pgp = pgPromise()
let db: PGlite
const rows = async (sql: string, params?: unknown) =>
  (await db.query<Rec>(pgp.as.format(sql, params))).rows

// pg-promise's methods on the one connection, formatting as in production,
// with transactions (BEGIN at the mode asked for, COMMIT or ROLLBACK) and
// tasks.
type Mapper = (row: Rec) => unknown
const client = {
  none: async (sql: string, params?: unknown) => {
    await db.exec(pgp.as.format(sql, params))
    return null
  },
  one: async (sql: string, params?: unknown, map?: Mapper) => {
    const result = await rows(sql, params)
    if (result.length !== 1) throw new Error('One row was expected.')
    return map ? map(result[0]) : result[0]
  },
  oneOrNone: async (sql: string, params?: unknown, map?: Mapper) => {
    const [row] = await rows(sql, params)
    return row === undefined ? null : map ? map(row) : row
  },
  manyOrNone: rows,
  any: rows,
  map: async (sql: string, params: unknown, map: Mapper) =>
    (await rows(sql, params)).map((row) => map(row)),
  tx: async (
    a: { mode?: { begin?: () => string } } | ((t: unknown) => unknown),
    b?: (t: unknown) => unknown
  ) => {
    const fn = typeof a === 'function' ? a : b
    if (!fn) throw new Error('no transaction callback')
    const mode = typeof a === 'function' ? undefined : a.mode
    await db.exec(typeof mode?.begin === 'function' ? mode.begin() : 'begin')
    try {
      const result = await fn(client)
      await db.exec('commit')
      return result
    } catch (e) {
      await db.exec('rollback')
      throw e
    }
  },
  task: async (fn: (t: unknown) => unknown) => fn(client),
}
const pg = client as unknown as SupabaseDirectClient

const HOUSE = 'house'
const MIN = 60_000
const HOUR = 60 * MIN
const ON = { lpUnitsEnabled: true, linkedPoolWithdrawalEnabled: true }
const NBA = 'nba-regular-2026-27'

// The clock the job reads: real time plus an offset, so the database's
// now() and the job's agree up to the offset.
let offset = 0
const ctx = (o: Partial<KickoffContext> = {}): KickoffContext => ({
  houseId: HOUSE,
  cap: 'live',
  switches: ON,
  now: () => Date.now() + offset,
  ...o,
})

let txnCount = 0
type Payment = {
  fromType: string
  fromId: string
  toType: string
  toId: string
  category: string
  amount: number
  token: string
  data?: unknown
}

beforeAll(async () => {
  db = new PGlite({ parsers: { 1700: parseFloat, 20: Number } })
  await db.exec(SCHEMA)
  for (const migration of MIGRATIONS) await db.exec(migration)
})
afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  jest.clearAllMocks()
  offset = 0
  await db.exec(`
    truncate users, contracts, answers, contract_liquidity, txns,
      contract_bets, user_contract_metrics, user_contract_loans,
      sports_kickoff_liquidity_actions, sports_kickoff_liquidity_dry_runs,
      sports_kickoff_liquidity_carried, sports_kickoff_liquidity_modes,
      sports_kickoff_liquidity_heartbeat, sports_creation_settings;
    insert into users (id, balance) values ('house', 1000000), ('bot', 0);
    insert into sports_creation_settings (scope) values ('nba'), ('epl');
  `)
  jest
    .mocked(getUser)
    .mockImplementation(
      async (id: string) => ({ id } as Awaited<ReturnType<typeof getUser>>)
    )
  // The market as stored, with its answers, as the API reads it.
  jest.mocked(getContract).mockImplementation(async (_pg, id) => {
    const [c] = await rows(`select data from contracts where id = $1`, [id])
    if (!c) return undefined
    const answers = await rows(
      `select * from answers where contract_id = $1 order by index`,
      [id]
    )
    return {
      ...(c.data as object),
      answers: answers.map((a) => convertAnswer(a as Row<'answers'>)),
    } as Contract
  })
  // A credit: the txn row and the balance, in the caller's transaction.
  jest.mocked(runTxnOutsideBetQueue).mockImplementation((async (
    t: SupabaseTransaction,
    p: Payment
  ) => {
    const id = `txn${++txnCount}`
    await t.none(
      `insert into txns (id, amount, category, data, from_id, from_type,
           to_id, to_type, token)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        p.amount,
        p.category,
        JSON.stringify({ id, ...p }),
        p.fromId,
        p.fromType,
        p.toId,
        p.toType,
        p.token,
      ]
    )
    await t.none(`update users set balance = balance + $1 where id = $2`, [
      p.amount,
      p.toId,
    ])
    return { id, ...p }
  }) as never)
  await setKickoffMode(pg, { target: 'global', mode: 'live' }, HOUSE)
  // The NBA competition with both of its controls on, at their defaults:
  // a good line opens at Ṁ2,000, and kickoff takes back 50% of the opening
  // ante (Ṁ2,000 down to a Ṁ1,000 worst case).
  await setKickoffMode(
    pg,
    {
      target: `competition:${NBA}`,
      mode: 'live',
      autoAdd: true,
      autoWithdraw: true,
    },
    HOUSE
  )
})

// A game market as creation opens it, kicking off `inMinutes` from now: a
// legacy Odds market, or a BALLDONTLIE one in a league.
const game = async (
  id: string,
  o: {
    ante?: number
    inMinutes?: number
    books?: number
    bdlLeague?: string
  } = {}
) => {
  const ante = o.ante ?? KICKOFF_BUDGET
  const now = Date.now() + offset
  const kickoff = now + (o.inMinutes ?? 60) * MIN
  const answerIds = [`${id}-a`, `${id}-b`]
  await rows(
    `insert into contracts (id, creator_id, token, resolution, outcome_type,
       mechanism, data, close_time, question)
     values ($1, $2, 'MANA', null, 'MULTIPLE_CHOICE', 'cpmm-multi-2', $3, $4, $1)`,
    [
      id,
      HOUSE,
      JSON.stringify({
        id,
        slug: id,
        question: id,
        creatorId: HOUSE,
        mechanism: 'cpmm-multi-2',
        outcomeType: 'MULTIPLE_CHOICE',
        shouldAnswersSumToOne: true,
        addAnswersMode: 'DISABLED',
        visibility: 'public',
        token: 'MANA',
        createdTime: now - HOUR,
        closeTime: kickoff + 3 * HOUR,
        isResolved: false,
        collectedFees: { creatorFee: 0, platformFee: 0, liquidityFee: 0 },
        totalLiquidity: ante,
        subsidyPool: 0,
        uniqueBettorCount: 0,
        sportsStartTimestamp: new Date(kickoff).toISOString(),
        sportsMarketType: 'moneyline',
        openingBookCount: o.books ?? 5,
        ...(o.bdlLeague
          ? {
              sportsEventId: `bdl:${o.bdlLeague}:${id}`,
              sportsProvider: 'bdl',
              sportsLeagueKey: o.bdlLeague,
              sportsCompetitionId: `${o.bdlLeague}-2026`,
              sportsStartKnown: true,
            }
          : { sportsEventId: `odds:basketball_nba:${id}` }),
      }),
      new Date(kickoff + 3 * HOUR).toISOString(),
    ]
  )
  const pools = cpmmMulti2SumToOneCreationPools([0.5, 0.5], ante)
  for (const [index, answerId] of answerIds.entries()) {
    const { poolYes, poolNo, p, prob } = pools[index]
    await rows(
      `insert into answers (id, index, contract_id, user_id, text, pool_yes,
         pool_no, p, prob, total_liquidity, subsidy_pool)
       values ($1, $2, $3, $4, $1, $5, $6, $7, $8, $9, 0)`,
      [answerId, index, id, HOUSE, poolYes, poolNo, p, prob, ante / 2]
    )
  }
  await insertLiquidity(pg, {
    userId: HOUSE,
    contractId: id,
    createdTime: now - HOUR,
    isAnte: true,
    amount: ante,
  })
  await rows(`update users set balance = balance - $1 where id = $2`, [
    ante,
    HOUSE,
  ])
  return { id, kickoff }
}

const live = (contractId: string) =>
  getKickoffRows(pg, 'live', { contractIds: [contractId] })
const dry = (contractId: string) =>
  getKickoffRows(pg, 'dry-run', { contractIds: [contractId] })
const balance = async (id: string) =>
  Number(
    (await rows(`select balance from users where id = $1`, [id]))[0].balance
  )
const keyed = async (contractId: string) => ({
  provisions: await rows(
    `select * from contract_liquidity
     where contract_id = $1 and data ? 'kickoffActionKey'`,
    [contractId]
  ),
  txns: await rows(
    `select * from txns
     where from_id = $1 and data -> 'data' ? 'kickoffActionKey'`,
    [contractId]
  ),
})
const marketState = async (contractId: string) => ({
  contract: (
    await rows(`select data from contracts where id = $1`, [contractId])
  )[0].data,
  answers: await rows(
    `select id, pool_yes, pool_no, p, total_liquidity, subsidy_pool
     from answers where contract_id = $1 order by id`,
    [contractId]
  ),
})
const findings = async () => ({
  q3: await rows(QUERY('q3-reconcile')),
  q3b: await rows(QUERY('q3b-done-results')),
  q3bRetained: await rows(QUERY('q3b-retained-results')),
  q3c: await rows(QUERY('q3c-pending-left')),
})
const NONE = { q3: [], q3b: [], q3bRetained: [], q3c: [] }

// Plans, and moves the clock past the withdrawal's due time.
const dueWithdrawal = async (contractId: string, c = ctx()) => {
  await planKickoffActions(pg, c)
  const row = (await live(contractId)).find((r) => r.action === 'withdraw')!
  offset = Math.max(offset, row.dueTime - Date.now() + 1000)
  return {
    row,
    work: { kind: 'live' as const, id: row.id, action: row.action },
  }
}

describe('a live withdrawal through the real executor and core', () => {
  it('pays the house once, writes one keyed provision and txn a provider, and reconciles clean', async () => {
    await game('g1')
    const { work } = await dueWithdrawal('g1')
    const before = await balance(HOUSE)
    const outcome = await executeKickoffAction(pg, ctx(), work)
    expect(outcome.state).toBe('done')
    const [row] = await live('g1')
    expect(row.state).toBe('done')
    const result = row.result as {
      amount: number
      credits: Record<string, number>
      provisionIds: string[]
      txnIds: string[]
      pendingRows: unknown[]
      request: unknown
    }
    expect(result.amount).toBeGreaterThanOrEqual(50)
    expect(await balance(HOUSE)).toBeCloseTo(before + result.amount, 6)
    const written = await keyed('g1')
    expect(written.provisions.map((p) => p.liquidity_id).sort()).toEqual(
      [...result.provisionIds].sort()
    )
    expect(written.txns.map((t) => t.id).sort()).toEqual(
      [...result.txnIds].sort()
    )
    expect(Array.isArray(result.pendingRows)).toBe(true)
    expect(result.request).toBeDefined()
    // The market's liquidity is down by what was paid.
    const after = await marketState('g1')
    expect(
      (after.contract as { totalLiquidity: number }).totalLiquidity
    ).toBeCloseTo(KICKOFF_BUDGET - result.amount, 6)
    expect(await findings()).toEqual(NONE)
    // Run again: nothing more is paid.
    const again = await executeKickoffAction(pg, ctx(), work)
    expect(again.state).not.toBe('done')
    expect(await balance(HOUSE)).toBeCloseTo(before + result.amount, 6)
    expect((await keyed('g1')).provisions).toHaveLength(
      written.provisions.length
    )
  })

  it("returns a provider's own pending first, and the add rows show it (Q3c reads them)", async () => {
    await game('gp')
    // Bot's Ṁ300 add, still pending on the market.
    const now = Date.now()
    await insertLiquidity(pg, {
      userId: 'bot',
      contractId: 'gp',
      createdTime: now - HOUR / 2,
      amount: 300,
      shares: 0,
      pending: 300,
    })
    await rows(
      `update contracts set data = data || '{"subsidyPool": 300}'::jsonb
         || jsonb_build_object('totalLiquidity', (data ->> 'totalLiquidity')::numeric + 300)
       where id = 'gp'`
    )
    const { work } = await dueWithdrawal('gp')
    expect((await executeKickoffAction(pg, ctx(), work)).state).toBe('done')
    const result = (await live('gp'))[0].result as {
      credits: Record<string, number>
      pendingTaken: number
      pendingRows: { id: string; before: number; after: number }[]
    }
    expect(result.credits.bot).toBeCloseTo(300, 6)
    expect(result.pendingTaken).toBeCloseTo(300, 6)
    expect(result.pendingRows).toEqual([
      expect.objectContaining({ before: 300, after: 0 }),
    ])
    expect(await balance('bot')).toBeCloseTo(300, 6)
    const [pending] = await rows(
      `select (data ->> 'pending')::numeric as pending from contract_liquidity
       where contract_id = 'gp' and user_id = 'bot'
         and not data ? 'kickoffActionKey'`
    )
    expect(pending.pending).toBe(0)
    expect(await findings()).toEqual(NONE)
    // Had the row kept its pending, Q3c would say so whatever the result
    // says.
    await rows(
      `update contract_liquidity set data = data || '{"pending": 300}'::jsonb
       where contract_id = 'gp' and user_id = 'bot'
         and not data ? 'kickoffActionKey'`
    )
    expect(
      (await rows(QUERY('q3c-pending-left'))).map((r) => r.user_id)
    ).toEqual(['bot'])
  })

  it('writes nothing when its transaction rolls back, and pays once on the retry', async () => {
    await game('g2')
    const { work } = await dueWithdrawal('g2')
    const before = await balance(HOUSE)
    const market = await marketState('g2')
    const failing = ctx({
      hooks: {
        beforeCommit: async () => {
          throw new Error('stopped before the commit')
        },
      },
    })
    const outcome = await executeKickoffAction(pg, failing, work)
    expect(outcome.state).toBe('failed')
    expect(await balance(HOUSE)).toBe(before)
    expect(await keyed('g2')).toEqual({ provisions: [], txns: [] })
    expect(await marketState('g2')).toEqual(market)
    const [failed] = await live('g2')
    expect(failed).toMatchObject({
      state: 'failed',
      attempts: 1,
      lastError: 'stopped before the commit',
    })
    expect(failed.result).toBeNull()
    const retry = await executeKickoffAction(pg, ctx(), work)
    expect(retry.state).toBe('done')
    const [done] = await live('g2')
    const result = done.result as { amount: number; provisionIds: string[] }
    expect(await balance(HOUSE)).toBeCloseTo(before + result.amount, 6)
    expect((await keyed('g2')).provisions).toHaveLength(
      result.provisionIds.length
    )
    expect(await findings()).toEqual(NONE)
  })

  it('is found by the reconciliation when the ledger and the result disagree', async () => {
    await game('g3')
    const { work } = await dueWithdrawal('g3')
    expect((await executeKickoffAction(pg, ctx(), work)).state).toBe('done')
    expect(await findings()).toEqual(NONE)
    // A second provision with the same key, as if it ran twice.
    const [p] = (await keyed('g3')).provisions
    await rows(
      `insert into contract_liquidity (contract_id, liquidity_id, data)
       values ($1, $2, $3)`,
      ['g3', 'copy', JSON.stringify({ ...(p.data as object), id: 'copy' })]
    )
    const q3 = await rows(QUERY('q3-reconcile'))
    expect(q3.map((r) => r.finding)).toContain('more than one row: ran twice?')
    // A result that claims more than was paid.
    await rows(
      `update sports_kickoff_liquidity_actions
       set result = jsonb_set(result, '{amount}',
         to_jsonb((result ->> 'amount')::numeric + 1))
       where contract_id = 'g3'`
    )
    const q3b = await rows(QUERY('q3b-done-results'))
    expect(q3b.map((r) => r.idempotency_key)).toEqual([
      'kickoff:g3:withdraw:1:1',
    ])
  })

  it('moves nothing under a dry-run cap or mode, both code switches on (P1-1)', async () => {
    await game('g4')
    const { work } = await dueWithdrawal('g4')
    const before = await balance(HOUSE)
    const market = await marketState('g4')
    const capped = await executeKickoffAction(pg, ctx({ cap: 'dry-run' }), work)
    expect(capped.state).toBe('held')
    expect(capped.detail).toMatch(/dry-run: only live or drain moves mana/)
    await setKickoffMode(pg, { target: 'global', mode: 'dry-run' }, HOUSE)
    const moded = await executeKickoffAction(pg, ctx(), work)
    expect(moded.state).toBe('held')
    expect(await balance(HOUSE)).toBe(before)
    expect(await keyed('g4')).toEqual({ provisions: [], txns: [] })
    expect(await marketState('g4')).toEqual(market)
    expect((await live('g4'))[0].state).toBe('planned')
    // Drain recovers it.
    await setKickoffMode(pg, { target: 'global', mode: 'drain' }, HOUSE)
    expect((await executeKickoffAction(pg, ctx(), work)).state).toBe('done')
  })

  it('marks a payment after the known start an incident, by the completion clock (P2-6)', async () => {
    const { kickoff } = await game('g5')
    const { work } = await dueWithdrawal('g5')
    // Two minutes after kickoff, inside the give-up window.
    offset = kickoff + 2 * MIN - Date.now()
    const outcome = await executeKickoffAction(pg, ctx(), work)
    expect(outcome.state).toBe('done')
    const result = (await live('g5'))[0].result as {
      incident?: boolean
      secondsLate?: number
    }
    expect(result.incident).toBe(true)
    expect(result.secondsLate).toBeGreaterThanOrEqual(115)
    expect(result.secondsLate).toBeLessThanOrEqual(125)
    expect(jest.mocked(log.error).mock.calls.map((c) => String(c[0]))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/incident: live withdrawal of g5/),
      ])
    )
  })
})

describe('a follow-up withdrawal (P2-7)', () => {
  it('needs its predecessor finished, and a retry returns the one already made', async () => {
    await game('f1')
    const { work } = await dueWithdrawal('f1')
    await expect(addKickoffFollowUp(pg, 'f1', 1, ctx().now())).rejects.toThrow()
    expect((await executeKickoffAction(pg, ctx(), work)).state).toBe('done')
    const first = await addKickoffFollowUp(pg, 'f1', 1, ctx().now())
    expect(first).toEqual({ key: 'kickoff:f1:withdraw:1:2', created: true })
    const again = await addKickoffFollowUp(pg, 'f1', 1, ctx().now())
    expect(again).toEqual({ key: 'kickoff:f1:withdraw:1:2', created: false })
    expect((await live('f1')).map((r) => r.seq)).toEqual([1, 2])
    // Not after one that hasn't finished.
    await expect(addKickoffFollowUp(pg, 'f1', 2, ctx().now())).rejects.toThrow()
  })
})

describe('a run with held work (P1-3)', () => {
  it('pays a funded withdrawal due after 50 held ones', async () => {
    for (let i = 0; i < 50; i++) {
      await game(`held${i}`)
      await setKickoffMode(
        pg,
        { target: kickoffGameTarget(`held${i}`), mode: 'off' },
        HOUSE
      )
    }
    await game('later', { inMinutes: 61 })
    await planKickoffActions(pg, ctx())
    const [row] = await live('later')
    offset = row.dueTime - Date.now() + 1000
    const run = await runKickoffLiquidity(pg, ctx())
    expect((await live('later'))[0].state).toBe('done')
    expect(run.counts.done).toBe(1)
    expect(run.counts.held).toBe(50)
    expect((await live('held0'))[0].state).toBe('planned')
  })

  it('runs an eleventh hypothetical ante behind ten held ones', async () => {
    for (let i = 0; i < 10; i++) {
      await game(`a${i}`, { ante: 1000 })
      await setKickoffMode(
        pg,
        { target: kickoffGameTarget(`a${i}`), mode: 'off' },
        HOUSE
      )
    }
    await planKickoffActions(pg, ctx())
    offset += 1000
    // The eleventh game is in dry-run, the one mode a hypothetical ante
    // runs in.
    await game('a10', { ante: 1000 })
    await setKickoffMode(
      pg,
      { target: kickoffGameTarget('a10'), mode: 'dry-run' },
      HOUSE
    )
    await planKickoffActions(pg, ctx())
    offset += 1000
    const ante = (id: string) =>
      dry(id).then((r) => r.find((x) => x.action === 'ante')!)
    expect((await ante('a0')).dueTime).toBeLessThan((await ante('a10')).dueTime)
    const run = await runKickoffLiquidity(pg, ctx())
    expect((await ante('a10')).state).toBe('done')
    expect(run.counts.dryRun).toBe(1)
    for (let i = 0; i < 10; i++)
      expect((await ante(`a${i}`)).state).toBe('planned')
  })
})

describe('the dry run of a market funded for real (P2-11)', () => {
  const dryWithdraw = async (contractId: string) => {
    await planKickoffActions(pg, ctx())
    const w = (await dry(contractId)).find((r) => r.action === 'withdraw')!
    offset = Math.max(offset, w.dueTime - Date.now() + 1000)
    return {
      outcome: await executeKickoffAction(pg, ctx(), {
        kind: 'dry-run',
        id: w.id,
        action: 'withdraw',
      }),
      row: (await dry(contractId)).find((r) => r.action === 'withdraw')!,
    }
  }

  it('records and returns the state its reading gives, and moves nothing', async () => {
    // Pools already at the target: a live withdrawal would retain it.
    await game('dr1')
    const pools = cpmmMulti2SumToOneCreationPools([0.5, 0.5], 1000)
    for (const [i, a] of ['dr1-a', 'dr1-b'].entries())
      await rows(
        `update answers set pool_yes = $2, pool_no = $3, p = $4, prob = $5
         where id = $1`,
        [a, pools[i].poolYes, pools[i].poolNo, pools[i].p, pools[i].prob]
      )
    await game('dr2')
    const before = await balance(HOUSE)
    const retained = await dryWithdraw('dr1')
    expect(retained.outcome.state).toBe('retained')
    expect(retained.row.state).toBe('retained')
    expect(retained.row.result).toMatchObject({
      fundedLive: true,
      realMarket: { kind: 'retained' },
      switchesOff: [],
    })
    const withdrawn = await dryWithdraw('dr2')
    expect(withdrawn.outcome.state).toBe('done')
    expect(withdrawn.row.state).toBe('done')
    expect(withdrawn.row.result).toMatchObject({
      realMarket: { kind: 'withdraw' },
    })
    expect(await balance(HOUSE)).toBe(before)
    expect(await keyed('dr1')).toEqual({ provisions: [], txns: [] })
    expect(await keyed('dr2')).toEqual({ provisions: [], txns: [] })
  })

  it('stores a refusal that may pass next time as failed, and runs it again', async () => {
    await game('dr3')
    jest.mocked(getLiquidityWithdrawalPlan).mockImplementationOnce(
      () =>
        ({
          ok: false,
          code: 'share-shift',
          status: 500,
          message: 'the rows written would move a share',
          mostWithdrawable: 900,
        } as never)
    )
    const first = await dryWithdraw('dr3')
    expect(first.outcome.state).toBe('failed')
    expect(first.row.state).toBe('failed')
    expect(first.row.lastError).toMatch(/share-shift/)
    const again = await executeKickoffAction(pg, ctx(), {
      kind: 'dry-run',
      id: first.row.id,
      action: 'withdraw',
    })
    expect(again.state).toBe('done')
  })
})

// Everything that would show mana moving: balances, every txn, the keyed
// ledger rows and the market itself.
const manaSnapshot = async (contractId: string) => ({
  house: await balance(HOUSE),
  bot: await balance('bot'),
  txns: (await rows(`select count(*)::int as n from txns`))[0].n,
  provisions: (
    await rows(`select count(*)::int as n from contract_liquidity`)
  )[0].n,
  keyed: await keyed(contractId),
  market: await marketState(contractId),
})
const moveKickoff = (contractId: string, kickoff: number) =>
  rows(
    `update contracts set data = data
       || jsonb_build_object('sportsStartTimestamp', $2::text)
     where id = $1`,
    [contractId, new Date(kickoff).toISOString()]
  )

describe('authorizing a withdrawal against the kickoff it follows (P1-1)', () => {
  it('moves no mana when the kickoff moved earlier, outside its live window, in either plan', async () => {
    const { kickoff } = await game('mv1')
    await setKickoffMode(
      pg,
      {
        target: `competition:${NBA}`,
        mode: 'live',
        liveFrom: kickoff - 10 * MIN,
        liveUntil: kickoff + 10 * MIN,
      },
      HOUSE
    )
    await planKickoffActions(pg, ctx())
    // Thirty minutes earlier: outside the window the competition is live in.
    const moved = kickoff - 30 * MIN
    await moveKickoff('mv1', moved)
    await planKickoffActions(pg, ctx())
    const [row] = await live('mv1')
    expect(row.dueTime).toBe(moved - WITHDRAW_LEAD_MS)
    offset = row.dueTime - Date.now() + 1000
    const before = await manaSnapshot('mv1')
    const outcome = await executeKickoffAction(pg, ctx(), {
      kind: 'live',
      id: row.id,
      action: 'withdraw',
    })
    expect(outcome.state).toBe('held')
    expect(outcome.detail).toMatch(/dry-run: only live or drain moves mana/)
    expect((await live('mv1'))[0].state).toBe('planned')
    // The dry run of the same game reads and records; it moves nothing.
    const w = (await dry('mv1')).find((r) => r.action === 'withdraw')!
    const read = await executeKickoffAction(pg, ctx(), {
      kind: 'dry-run',
      id: w.id,
      action: 'withdraw',
    })
    expect(read.state).toBe('done')
    expect(await manaSnapshot('mv1')).toEqual(before)
  })
})

describe('the switch and a withdrawal in flight (P1, snapshot)', () => {
  it('locks the switch table before its snapshot, so a change commits first or waits for it', async () => {
    await game('snap1')
    const { work } = await dueWithdrawal('snap1')
    const query = jest.spyOn(db, 'query')
    const exec = jest.spyOn(db, 'exec')
    try {
      expect((await executeKickoffAction(pg, ctx(), work)).state).toBe('done')
      const sent = [
        ...query.mock.calls.map((c, i) => ({
          at: query.mock.invocationCallOrder[i],
          sql: String(c[0]),
        })),
        ...exec.mock.calls.map((c, i) => ({
          at: exec.mock.invocationCallOrder[i],
          sql: String(c[0]),
        })),
      ]
        .sort((a, b) => a.at - b.at)
        .map((s) => s.sql.trim().toLowerCase())
      const begin = sent.findIndex((s) =>
        s.startsWith('begin isolation level serializable')
      )
      expect(begin).toBeGreaterThanOrEqual(0)
      // The first statement after BEGIN that is not a SET takes the
      // snapshot: it is the lock on the switch's table.
      const first = sent.slice(begin + 1).find((s) => !s.startsWith('set '))
      expect(first).toMatch(
        /^lock table sports_kickoff_liquidity_modes\b.* in share mode/
      )
    } finally {
      query.mockRestore()
      exec.mockRestore()
    }
  })
})

describe('a run whose oldest work keeps failing (P1-3)', () => {
  it('reaches a funded withdrawal behind nine that wait out their lock timeouts, on the next run', async () => {
    for (let i = 0; i < 9; i++) await game(`slow${i}`)
    await game('behind', { inMinutes: 61 })
    await planKickoffActions(pg, ctx())
    const slow = new Set<number>()
    for (let i = 0; i < 9; i++) slow.add((await live(`slow${i}`))[0].id)
    const [row] = await live('behind')
    offset = row.dueTime - Date.now() + 1000
    // Each of the nine waits 5 s for a lock and gives up.
    const c = ctx({
      hooks: {
        afterLocks: async (kind, id) => {
          if (kind === 'live' && slow.has(id)) {
            offset += 5000
            throw new Error('canceling statement due to lock timeout')
          }
        },
      },
    })
    await runKickoffLiquidity(pg, c)
    expect((await live('behind'))[0].state).toBe('planned')
    await runKickoffLiquidity(pg, c)
    expect((await live('behind'))[0].state).toBe('done')
  })
})

describe('the run deadline (P2-5)', () => {
  const nothingWritten = async (contractId: string) => {
    expect(await live(contractId)).toEqual([])
    expect(await dry(contractId)).toEqual([])
    expect(
      await rows(`select * from sports_kickoff_liquidity_heartbeat`)
    ).toEqual([])
  }

  it('plans nothing and saves no heartbeat once abandoned', async () => {
    await game('ab1')
    const run = await runKickoffLiquidity(pg, ctx(), { isCurrent: () => false })
    expect(run.heartbeat).toBe('')
    await nothingWritten('ab1')
  })

  it('plans nothing, sweeps nothing and saves no heartbeat past its deadline', async () => {
    await game('ab2')
    const run = await runKickoffLiquidity(pg, ctx({ deadline: Date.now() - 1 }))
    expect(run.heartbeat).toBe('')
    await nothingWritten('ab2')
  })

  it('rolls back what its planner wrote once the run was abandoned meanwhile', async () => {
    await game('ab3')
    let current = true
    const original = db.query.bind(db)
    const query = jest.spyOn(db, 'query').mockImplementation((async (
      sql: string,
      ...rest: unknown[]
    ) => {
      // The planner is released after the run was given up.
      if (/^\s*insert into sports_kickoff_liquidity_/.test(sql)) current = false
      return (original as (...a: unknown[]) => unknown)(sql, ...rest)
    }) as never)
    try {
      await runKickoffLiquidity(pg, ctx(), { isCurrent: () => current })
    } finally {
      query.mockRestore()
    }
    await nothingWritten('ab3')
  })
})

describe('lateness across follow-ups (P2-6)', () => {
  it('carries a start the provider confirmed to a follow-up, whose payment is an incident too', async () => {
    const { kickoff } = await game('lt1')
    await planKickoffActions(pg, ctx())
    // The provider showed the game started 20 minutes early.
    const observed = kickoff - 20 * MIN
    await setKickoffEmergency(pg, {
      contractId: 'lt1',
      reason: 'started',
      observedTime: observed,
      kinds: ['live'],
    })
    offset = observed + MIN - Date.now()
    const [first] = await live('lt1')
    expect(
      (
        await executeKickoffAction(pg, ctx(), {
          kind: 'live',
          id: first.id,
          action: 'withdraw',
        })
      ).state
    ).toBe('done')
    expect((await live('lt1'))[0].result).toMatchObject({ incident: true })
    // A bot's Ṁ300 add afterwards, which the follow-up returns.
    await insertLiquidity(pg, {
      userId: 'bot',
      contractId: 'lt1',
      createdTime: ctx().now(),
      amount: 300,
      shares: 0,
      pending: 300,
    })
    await rows(
      `update contracts set data = data || '{"subsidyPool": 300}'::jsonb
         || jsonb_build_object('totalLiquidity', (data ->> 'totalLiquidity')::numeric + 300)
       where id = 'lt1'`
    )
    await addKickoffFollowUp(pg, 'lt1', 1, ctx().now())
    offset += MIN
    const second = (await live('lt1')).find((r) => r.seq === 2)!
    expect(
      (
        await executeKickoffAction(pg, ctx(), {
          kind: 'live',
          id: second.id,
          action: 'withdraw',
        })
      ).state
    ).toBe('done')
    const result = (await live('lt1')).find((r) => r.seq === 2)!.result
    expect(result).toMatchObject({ incident: true, credits: { bot: 300 } })
  })

  it('pages a withdrawal still out five minutes after the kickoff it follows', async () => {
    const { kickoff } = await game('lt2')
    await setKickoffMode(
      pg,
      { target: kickoffGameTarget('lt2'), mode: 'off' },
      HOUSE
    )
    await planKickoffActions(pg, ctx())
    const moved = kickoff - 30 * MIN
    await moveKickoff('lt2', moved)
    offset = moved + 6 * MIN - Date.now()
    const run = await runKickoffLiquidity(pg, ctx())
    expect(run.counts.incidents).toBe(1)
    expect(jest.mocked(log.error).mock.calls.map((c) => String(c[0]))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/withdrawal missed kickoff on lt2/),
      ])
    )
  })
})

describe('the give-up sweep (P3-21)', () => {
  it('records the build’s switches on what it finishes, as every other outcome does', async () => {
    await game('gu1')
    await setKickoffMode(
      pg,
      { target: kickoffGameTarget('gu1'), mode: 'off' },
      HOUSE
    )
    const off = { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled: false }
    await planKickoffActions(pg, ctx({ switches: off }))
    const w = (await dry('gu1')).find((r) => r.action === 'withdraw')!
    offset = w.giveUpTime - Date.now() + MIN
    await runKickoffLiquidity(pg, ctx({ switches: off }))
    const finished = (await dry('gu1')).find((r) => r.action === 'withdraw')!
    expect(finished.state).toBe('needs_attention')
    expect(finished.result).toMatchObject({
      reason: 'past give-up time',
      switchesOff: ['LP_UNITS_ENABLED', 'LINKED_MULTI_POOL_WITHDRAWAL_ENABLED'],
    })
  })
})

describe('a reply lost after the commit (P2-18)', () => {
  it('reports the stored outcome; a replay is not runnable and pays nothing more', async () => {
    await game('lost1')
    const { work } = await dueWithdrawal('lost1')
    const before = await balance(HOUSE)
    // The COMMIT goes through; its reply never comes back.
    let lose = true
    const lossy = {
      ...client,
      tx: async (...args: Parameters<typeof client.tx>) => {
        const result = await client.tx(...args)
        if (lose) {
          lose = false
          throw new Error('Connection terminated unexpectedly')
        }
        return result
      },
    } as unknown as SupabaseDirectClient
    const outcome = await executeKickoffAction(lossy, ctx(), work)
    const [row] = await live('lost1')
    expect(row.state).toBe('done')
    expect(outcome.state).toBe('done')
    expect(outcome.detail).toMatch(/reply/)
    const result = row.result as { amount: number; provisionIds: string[] }
    expect(await balance(HOUSE)).toBeCloseTo(before + result.amount, 6)
    const replay = await executeKickoffAction(pg, ctx(), work)
    expect(replay.state).toBe('not-runnable')
    expect(await balance(HOUSE)).toBeCloseTo(before + result.amount, 6)
    expect((await keyed('lost1')).provisions).toHaveLength(
      result.provisionIds.length
    )
    expect(await findings()).toEqual(NONE)
  })
})

// ─── The product owner's controls (Tod, 29–30 Nov) ───────────────────────────

const leaguePct = (league: string, pct: number) =>
  rows(
    `update sports_creation_settings set kickoff_withdraw_pct = $2
     where scope = $1`,
    [league, pct]
  )
const runDue = async (contractId: string, c = ctx()) => {
  await planKickoffActions(pg, c)
  const w = (await live(contractId)).find((r) => r.action === 'withdraw')
  if (!w) return undefined
  offset = Math.max(offset, w.dueTime - Date.now() + 1000)
  return executeKickoffAction(pg, c, {
    kind: 'live',
    id: w.id,
    action: 'withdraw',
  })
}
type Paid = {
  target: number
  budget: number
  withdrawPct: number
  openingAnte: number
  houseCredit: number
  amount: number
  mostWithdrawable: number
  worstCase: { before: number; after: number }
}
const paid = async (contractId: string) =>
  (await live(contractId)).find((r) => r.action === 'withdraw')!.result as Paid

describe('BALLDONTLIE moneylines (B4)', () => {
  it('withdraw the league’s share of the opening ante, with no global row and no Odds API call', async () => {
    await rows(`delete from sports_kickoff_liquidity_modes`)
    await leaguePct('nba', 50)
    await game('b1', { ante: 1000, bdlLeague: 'nba' })
    const getScores = jest.fn(async () => [])
    const c = ctx({ getScores })
    await planKickoffActions(pg, c)
    const [w] = await live('b1')
    expect(w.plan).toMatchObject({
      provider: 'bdl',
      leagueKey: 'nba',
      openingAnte: 1000,
      withdrawPct: 50,
      target: 500,
    })
    offset = w.dueTime - Date.now() + 1000
    const run = await runKickoffLiquidity(pg, c, {
      providers: newKickoffProviderState(),
    })
    expect(run.counts.done).toBe(1)
    expect(getScores).not.toHaveBeenCalled()
    const result = await paid('b1')
    expect(result).toMatchObject({
      target: 500,
      budget: 1000,
      withdrawPct: 50,
      openingAnte: 1000,
    })
    expect(result.houseCredit).toBeCloseTo(500, 6)
    expect(result.worstCase.after).toBeCloseTo(500, 6)
    expect(await findings()).toEqual(NONE)
  })

  it('take no part at 0%, and a share set to 0 before the withdrawal skips it', async () => {
    await game('b2', { ante: 1000, bdlLeague: 'nba' })
    await planKickoffActions(pg, ctx())
    expect(await live('b2')).toEqual([])
    expect(await dry('b2')).toEqual([])
    await leaguePct('nba', 50)
    await planKickoffActions(pg, ctx())
    const [w] = await live('b2')
    await leaguePct('nba', 0)
    offset = w.dueTime - Date.now() + 1000
    const before = await manaSnapshot('b2')
    const outcome = await executeKickoffAction(pg, ctx(), {
      kind: 'live',
      id: w.id,
      action: 'withdraw',
    })
    expect(outcome).toMatchObject({
      state: 'skipped',
      detail: 'withdraw at kickoff is off',
    })
    expect(await manaSnapshot('b2')).toEqual(before)
  })

  it('are lowered by a global or game row, never by a competition row', async () => {
    await leaguePct('nba', 50)
    await game('b3', { ante: 1000, bdlLeague: 'nba' })
    await setKickoffMode(pg, { target: 'global', mode: 'dry-run' }, HOUSE)
    const before = await manaSnapshot('b3')
    expect(await runDue('b3')).toMatchObject({ state: 'held' })
    await setKickoffMode(pg, { target: 'global', mode: 'live' }, HOUSE)
    await setKickoffMode(
      pg,
      { target: kickoffGameTarget('b3'), mode: 'off' },
      HOUSE
    )
    expect(await runDue('b3')).toMatchObject({ state: 'held' })
    expect(await manaSnapshot('b3')).toEqual(before)
    await rows(`delete from sports_kickoff_liquidity_modes where target = $1`, [
      kickoffGameTarget('b3'),
    ])
    await setKickoffMode(
      pg,
      { target: kickoffCompetitionTarget('nba-2026'), mode: 'off' },
      HOUSE
    )
    expect(await runDue('b3')).toMatchObject({ state: 'done' })
  })

  it('take all of the house’s withdrawable part at 100%, read from the opening ante, not the setting now', async () => {
    await leaguePct('nba', 100)
    await game('b4', { ante: 1000, bdlLeague: 'nba' })
    // A third party's Ṁ400 add: no part of the house's opening ante.
    await insertLiquidity(pg, {
      userId: 'bot',
      contractId: 'b4',
      createdTime: ctx().now(),
      amount: 400,
      shares: 0,
      pending: 400,
    })
    await rows(
      `update contracts set data = data || '{"subsidyPool": 400}'::jsonb
         || jsonb_build_object('totalLiquidity', (data ->> 'totalLiquidity')::numeric + 400)
       where id = 'b4'`
    )
    expect(await runDue('b4')).toMatchObject({ state: 'done' })
    const result = await paid('b4')
    expect(result).toMatchObject({ target: 0, budget: 1000, openingAnte: 1000 })
    expect(result.amount).toBeCloseTo(result.mostWithdrawable, 2)
    expect(result.houseCredit).toBeLessThanOrEqual(1000)
    expect(await balance('bot')).toBeCloseTo(400, 6)
  })
})

describe('a legacy Odds competition’s controls (B5)', () => {
  const controls = (o: {
    autoAdd?: boolean
    addAnte?: number
    autoWithdraw?: boolean
    withdrawPct?: number
    mode?: 'live' | 'dry-run'
  }) =>
    setKickoffMode(
      pg,
      { target: `competition:${NBA}`, mode: o.mode ?? 'live', ...o },
      HOUSE
    )

  it('auto-withdraws from a market opened at the tier’s Ṁ1,000 without auto-add: a Ṁ500 worst case at 50%', async () => {
    await controls({ autoAdd: false })
    await game('o1', { ante: 1000 })
    expect(await runDue('o1')).toMatchObject({ state: 'done' })
    const result = await paid('o1')
    expect(result).toMatchObject({ target: 500, budget: 1000, withdrawPct: 50 })
    expect(result.worstCase.after).toBeCloseTo(500, 6)
    expect(result.houseCredit).toBeCloseTo(500, 6)
    // No hypothetical ante with auto-add off.
    expect((await dry('o1')).map((r) => r.action)).toEqual(['withdraw'])
  })

  it('plans nothing to withdraw with auto-withdraw off, whatever the market opened at', async () => {
    await controls({ autoWithdraw: false })
    await game('o2')
    await planKickoffActions(pg, ctx())
    expect(await live('o2')).toEqual([])
    expect((await dry('o2')).map((r) => r.action)).toEqual([])
  })

  it('withdraws a Ṁ2,000 opening at 25% to a Ṁ1,500 worst case', async () => {
    await controls({ withdrawPct: 25 })
    await game('o3')
    expect(await runDue('o3')).toMatchObject({ state: 'done' })
    const result = await paid('o3')
    expect(result).toMatchObject({ target: 1500, withdrawPct: 25 })
    expect(result.worstCase.after).toBeCloseTo(1500, 6)
  })

  it('carries a Ṁ3,000 auto-add ante in the dry run: Ṁ2,000 more, down to Ṁ1,500 at 50%', async () => {
    await controls({ addAnte: 3000, mode: 'dry-run' })
    await game('o4', { ante: 1000 })
    await planKickoffActions(pg, ctx())
    offset += 1000
    const before = await manaSnapshot('o4')
    const ante = (await dry('o4')).find((r) => r.action === 'ante')!
    expect(ante.plan.addAnte).toBe(3000)
    expect(
      (
        await executeKickoffAction(pg, ctx(), {
          kind: 'dry-run',
          id: ante.id,
          action: 'ante',
        })
      ).state
    ).toBe('done')
    expect(
      (await dry('o4')).find((r) => r.action === 'ante')!.plannedAmount
    ).toBe(2000)
    const w = (await dry('o4')).find((r) => r.action === 'withdraw')!
    offset = Math.max(offset, w.dueTime - Date.now() + 1000)
    expect(
      (
        await executeKickoffAction(pg, ctx(), {
          kind: 'dry-run',
          id: w.id,
          action: 'withdraw',
        })
      ).state
    ).toBe('done')
    const result = (await dry('o4')).find((r) => r.action === 'withdraw')!
      .result as Paid & { cashAfter: number }
    expect(result).toMatchObject({ target: 1500, budget: 3000 })
    expect(result.worstCase.after).toBeCloseTo(1500, 6)
    expect(result.houseCredit).toBeCloseTo(1500, 6)
    // The live plan's own withdrawal of the real market is held in dry-run.
    expect(await runDue('o4')).toMatchObject({ state: 'held' })
    expect(await manaSnapshot('o4')).toEqual(before)
  })
})

describe('dry runs never move mana (B1)', () => {
  it('a whole run in dry-run: hypothetical antes, carried and read-only withdrawals, Odds and BALLDONTLIE', async () => {
    await setKickoffMode(pg, { target: 'global', mode: 'dry-run' }, HOUSE)
    await leaguePct('nba', 50)
    await game('d1', { ante: 1000 })
    await game('d2')
    await game('d3', { ante: 1000, bdlLeague: 'nba' })
    const ids = ['d1', 'd2', 'd3']
    await planKickoffActions(pg, ctx())
    const before = await Promise.all(ids.map(manaSnapshot))
    // The antes, then past every withdrawal's due time.
    offset += 1000
    await runKickoffLiquidity(pg, ctx())
    const due = Math.max(
      ...(await Promise.all(ids.map(live))).flat().map((r) => r.dueTime)
    )
    offset = due - Date.now() + 1000
    const run = await runKickoffLiquidity(pg, ctx())
    expect(run.counts.done).toBe(0)
    expect(run.counts.held).toBe(3)
    for (const id of ids) {
      const w = (await dry(id)).find((r) => r.action === 'withdraw')!
      expect(['done', 'retained']).toContain(w.state)
    }
    expect(await Promise.all(ids.map(manaSnapshot))).toEqual(before)
    expect(await rows(`select * from txns`)).toEqual([])
  })
})
