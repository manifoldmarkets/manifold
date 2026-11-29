// Converting a market to cpmm-multi-2, against an in-memory PostgreSQL with
// the contracts table's own trigger (the one that fills contracts.mechanism
// from the row's data), read from backend/supabase/contracts.sql.
//
// One connection, so nothing here can show the lock holding another
// transaction off: that is checked against a real PostgreSQL (see
// dev-docs/cpmm-multi-2-conversion.md). What is checked here is that the lock
// is asked for, in the right order, before the screens read anything.
import { PGlite } from '@electric-sql/pglite'
import * as fs from 'fs'
import * as path from 'path'
import * as pgPromise from 'pg-promise'

jest.mock('shared/helpers/openai-utils', () => ({}))
jest.mock('shared/helpers/prompt-ai', () => ({}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedContract: jest.fn(),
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

import {
  getCpmmProbability,
  getInitialAnswerPools,
  cpmmMulti2SumToOneCreationPools,
} from 'common/calculate-cpmm'
import { range } from 'lodash'
import { SupabaseDirectClientTimeout } from 'shared/supabase/init'
import * as utils from 'shared/utils'
import { broadcastUpdatedContract } from 'shared/websockets/helpers'
import {
  CONVERSION_AUDIT_EVENT,
  ConversionInvariantError,
  ConversionReport,
  convertMarketToCpmmMulti2,
} from './convert'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import {
  announceConversion,
  checkApplyPreconditions,
  conversionTarget,
  formatMarketOutcome,
  parseAllowlist,
  parseConversionArgs,
  resolveMarketKeys,
  runConversionCommand,
  runConversionWave,
} from './run'
import { ConversionRefusalCode } from './screens'

jest.setTimeout(120_000)

const OPERATOR = 'admin-operator'
const DAY = 24 * 60 * 60 * 1000

// contracts as in backend/supabase/contracts.sql, without its generated
// full-text columns; answers as in answers.sql, without its own.
const TABLES = `
create function millis_to_ts(millis bigint) returns timestamptz
  language sql immutable as $$ select to_timestamp(millis / 1000.0) $$;
create function jsonb_array_to_text_array(_js jsonb) returns text[]
  language sql immutable as
  $$ select array(select jsonb_array_elements_text(_js)) $$;

create table contracts (
  close_time timestamptz,
  conversion_score numeric default 0 not null,
  created_time timestamptz,
  creator_id text,
  daily_score numeric default 0 not null,
  data jsonb not null,
  deleted boolean default false,
  freshness_score numeric default 0 not null,
  group_slugs text[],
  home_page_score_adjustment numeric,
  home_page_score_adjustment_expires_at timestamptz,
  id text primary key not null,
  importance_score numeric default 0 not null,
  is_spice_payout boolean default false,
  last_bet_time timestamptz,
  last_comment_time timestamptz,
  last_updated_time timestamptz,
  mechanism text,
  outcome_type text,
  popularity_score numeric default 0 not null,
  question text,
  resolution text,
  resolution_probability numeric,
  resolution_time timestamptz,
  slug text,
  token text default 'MANA' not null,
  unique_bettor_count bigint default 0 not null,
  view_count bigint default 0 not null,
  visibility text,
  boosted boolean default false not null
);
create index contracts_slug on contracts (slug);

create table answers (
  color text,
  contract_id text,
  created_time timestamptz default now(),
  id text primary key not null,
  image_url text,
  index integer,
  is_other boolean default false not null,
  pool_no numeric,
  pool_yes numeric,
  prob numeric,
  prob_change_day numeric default 0,
  prob_change_month numeric default 0,
  prob_change_week numeric default 0,
  resolution text,
  resolution_probability numeric,
  resolution_time timestamptz,
  resolver_id text,
  short_text text,
  subsidy_pool numeric default 0,
  text text,
  total_liquidity numeric default 0,
  user_id text,
  midpoint numeric,
  volume numeric default 0,
  p numeric default 0.5 not null
);
create index answer_contract_id on answers (contract_id);

create table contract_bets (
  bet_id text primary key,
  contract_id text not null,
  user_id text not null default 'trader',
  answer_id text,
  data jsonb not null default '{}',
  created_time timestamptz default now() not null,
  is_filled boolean,
  is_cancelled boolean,
  is_redemption boolean,
  expires_at timestamptz
);
create index contract_bets_contract_limit_orders on contract_bets
  (contract_id, is_filled, is_cancelled, is_redemption, created_time desc);

create table audit_events (
  comment_id text,
  contract_id text,
  bet_id text,
  created_time timestamptz default now() not null,
  data jsonb,
  id bigint primary key generated always as identity not null,
  name text not null,
  user_id text not null
);

create table users (
  id text primary key not null,
  data jsonb not null default '{}'
);
`

// The trigger that fills contracts.mechanism (and the other columns) from
// data, as production has it.
const contractsTrigger = () => {
  const sql = fs
    .readFileSync(
      path.join(__dirname, '../../../supabase/contracts.sql'),
      'utf8'
    )
    .replace(/\r\n/g, '\n')
  const fn = sql.match(
    /create\s+or replace function public\.contract_populate_cols[\s\S]*?\$function\$;/
  )
  const trigger = sql.match(/create trigger contract_populate[\s\S]*?;/)
  if (!fn || !trigger)
    throw new Error('contract_populate_cols not found in contracts.sql')
  return `${fn[0]}\n${trigger[0]}`
}

const pgp = pgPromise()
let db: PGlite
// Every statement the code under test ran, in order.
let statements: string[] = []
// Fails the next statement that matches, once, as PostgreSQL reports a
// deadlock or a failure to serialize.
let failNext: { pattern: RegExp; code: string } | undefined
// Holds the next statement that matches back for a while, once, as a lock
// another transaction holds would.
let delayNext: { pattern: RegExp; ms: number } | undefined

const query = async (sql: string, params?: unknown) => {
  const text = params === undefined ? sql : pgp.as.format(sql, params)
  statements.push(text)
  if (failNext && failNext.pattern.test(text)) {
    const { code } = failNext
    failNext = undefined
    throw Object.assign(new Error(`simulated ${code}`), { code })
  }
  if (delayNext && delayNext.pattern.test(text)) {
    const { ms } = delayNext
    delayNext = undefined
    await new Promise((resolve) => setTimeout(resolve, ms))
  }
  return (await db.query<Record<string, unknown>>(text)).rows
}

// pg-promise formats the values as in production; PGlite runs the result.
const client = {
  manyOrNone: query,
  none: async (sql: string, params?: unknown) => {
    await query(sql, params)
  },
  one: async (sql: string, params?: unknown) => {
    const rows = await query(sql, params)
    if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`)
    return rows[0]
  },
  oneOrNone: async (sql: string, params?: unknown) => {
    const rows = await query(sql, params)
    if (rows.length > 1)
      throw new Error(`Expected 0 or 1 rows, got ${rows.length}`)
    return rows[0] ?? null
  },
  map: async (
    sql: string,
    params: unknown,
    cb: (row: Record<string, unknown>) => unknown
  ) => (await query(sql, params)).map(cb),
  tx: async (...args: unknown[]) => {
    const fn = args[args.length - 1] as (tx: unknown) => Promise<unknown>
    const options = (args.length > 1 ? args[0] : undefined) as
      | { mode?: { begin: (cap?: boolean) => string } }
      | undefined
    await query(options?.mode ? options.mode.begin() : 'begin')
    try {
      const result = await fn(client)
      await query('commit')
      return result
    } catch (e) {
      await db.query('rollback')
      statements.push('rollback')
      throw e
    }
  },
} as unknown as SupabaseDirectClientTimeout

const rows = async <T = Record<string, unknown>>(sql: string) =>
  (await db.query<T>(sql)).rows

type Seed = {
  probs?: number[]
  // Merged into the market's data.
  data?: Record<string, unknown>
  // Merged into each answer's row, by index.
  answers?: { [index: number]: Record<string, unknown> }
  // Columns the trigger doesn't fill.
  token?: string
}

const NOW = Date.now()

const seedMarket = async (id: string, seed: Seed = {}) => {
  const probs = seed.probs ?? [0.5, 0.3, 0.2]
  const ante = 1000
  const data = {
    id,
    slug: `slug-of-${id}`,
    question: `Question ${id}?`,
    creatorId: 'creator',
    creatorUsername: 'creator',
    visibility: 'public',
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    addAnswersMode: 'DISABLED',
    createdTime: NOW - 60 * DAY,
    closeTime: NOW + 60 * DAY,
    lastBetTime: NOW - DAY,
    lastUpdatedTime: NOW - DAY,
    isResolved: false,
    uniqueBettorCount: 7,
    totalLiquidity: ante,
    subsidyPool: 0,
    volume: 1234.5,
    // The cached copy of the answers, written before answers had a p.
    answers: probs.map((prob, index) => ({
      id: `${id}-${index}`,
      index,
      prob,
    })),
    ...seed.data,
  }
  await db.query(
    pgp.as.format(
      `insert into contracts (id, data, token) values ($1, $2, $3)`,
      [id, data, seed.token ?? 'MANA']
    )
  )
  const pools = getInitialAnswerPools(probs, ante, true)
  for (const [index, pool] of pools.entries()) {
    const row: Record<string, unknown> = {
      id: `${id}-${index}`,
      contract_id: id,
      index,
      text: `Answer ${index}`,
      user_id: 'creator',
      pool_yes: pool.YES,
      pool_no: pool.NO,
      prob: getCpmmProbability(pool, 0.5),
      total_liquidity: ante / probs.length,
      subsidy_pool: 0,
      ...seed.answers?.[index],
    }
    const columns = Object.keys(row)
    await db.query(
      pgp.as.format(
        `insert into answers (${columns.join(', ')}) values ($1:csv)`,
        [columns.map((c) => row[c])]
      )
    )
  }
}

const order = (
  contractId: string,
  betId: string,
  o: { filled?: boolean; cancelled?: boolean; expires?: string } = {}
) =>
  db.query(
    pgp.as.format(
      `insert into contract_bets
        (bet_id, contract_id, answer_id, is_filled, is_cancelled, is_redemption, expires_at)
      values ($1, $2, $3, $4, $5, false, $6)`,
      [
        betId,
        contractId,
        `${contractId}-0`,
        o.filled ?? false,
        o.cancelled ?? false,
        o.expires ?? null,
      ]
    )
  )

// Everything stored about a market: its row, its answers' rows, and the audit
// events about it.
const stored = async (id: string) => ({
  market: (await rows(`select * from contracts where id = '${id}'`))[0],
  answers: await rows(
    `select * from answers where contract_id = '${id}' order by index`
  ),
  audits: await rows(
    `select * from audit_events where contract_id = '${id}' order by id`
  ),
})

const mechanismOf = async (id: string) => {
  const [row] = await rows<{ mechanism: string; data_mechanism: string }>(
    `select mechanism, data->>'mechanism' as data_mechanism
    from contracts where id = '${id}'`
  )
  return row
}

const apply = (id: string) =>
  convertMarketToCpmmMulti2(client, id, { apply: true, operatorId: OPERATOR })
const dryRun = (id: string) =>
  convertMarketToCpmmMulti2(client, id, { apply: false })

beforeAll(async () => {
  db = new PGlite({
    parsers: {
      20: (v: string) => parseInt(v, 10),
      1700: (v: string) => parseFloat(v),
      1114: (v: string) => v,
      1184: (v: string) => v,
    },
  })
  await db.exec(TABLES)
  await db.exec(contractsTrigger())
})

afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  jest.clearAllMocks()
  failNext = undefined
  delayNext = undefined
  await db.exec(`
    drop trigger if exists meddle on contracts;
    truncate contracts; truncate answers; truncate contract_bets;
    truncate audit_events restart identity; truncate users;
  `)
  statements = []
})

describe('converting a market', () => {
  it('changes its mechanism, in the column and in its data, and nothing else', async () => {
    await seedMarket('m1', { data: { subsidyPool: 321.25 } })
    const before = await stored('m1')
    expect(await mechanismOf('m1')).toEqual({
      mechanism: 'cpmm-multi-1',
      data_mechanism: 'cpmm-multi-1',
    })

    const report = await apply('m1')

    expect(report.status).toBe('converted')
    expect(report.refusals).toEqual([])
    expect(await mechanismOf('m1')).toEqual({
      mechanism: 'cpmm-multi-2',
      data_mechanism: 'cpmm-multi-2',
    })
    const after = await stored('m1')
    // The answers' rows are untouched, to the last column.
    expect(after.answers).toEqual(before.answers)
    // So is the market's row, but for the mechanism in both places.
    const {
      mechanism: _c1,
      data: dataBefore,
      ...columnsBefore
    } = before.market as { mechanism: string; data: Record<string, unknown> }
    const {
      mechanism: _c2,
      data: dataAfter,
      ...columnsAfter
    } = after.market as { mechanism: string; data: Record<string, unknown> }
    expect(columnsAfter).toEqual(columnsBefore)
    expect(dataAfter).toEqual({ ...dataBefore, mechanism: 'cpmm-multi-2' })
  })

  it('reports the same pools, probabilities, payouts and pending liquidity before and after', async () => {
    await seedMarket('m1', { data: { subsidyPool: 321.25 } })
    const report = await apply('m1')
    const { before, after, conservation, liquidityProbe, market } = report
    expect(conservation).toEqual({
      conserved: true,
      differences: [],
      maxProbDifference: 0,
      maxPoolPayoutDifference: 0,
      pendingSubsidyDifference: 0,
    })
    expect(after).toEqual(before)
    expect(before?.answers.map((a) => a.prob)).toEqual([
      expect.closeTo(0.5, 12),
      expect.closeTo(0.3, 12),
      expect.closeTo(0.2, 12),
    ])
    expect(before?.probSum).toBeCloseTo(1, 12)
    expect(before?.pendingSubsidy).toEqual({
      market: 321.25,
      answers: 0,
      total: 321.25,
    })
    // Each answer's YES side and the other answers' NO sides.
    const pools = getInitialAnswerPools([0.5, 0.3, 0.2], 1000, true)
    expect(before?.poolPayoutIfWins['m1-0']).toBeCloseTo(
      pools[0].YES + pools[1].NO + pools[2].NO,
      9
    )
    // The check adds what is pending, as the drizzle will.
    expect(liquidityProbe).toMatchObject({ amount: 321.25, sound: true })
    expect(liquidityProbe?.minPayoutIncrease).toBeCloseTo(321.25, 9)
    expect(market).toMatchObject({
      slug: 'slug-of-m1',
      mechanism: 'cpmm-multi-1',
      answerCount: 3,
      uniqueBettorCount: 7,
      restingOrders: 0,
      hasOtherAnswer: false,
      totalLiquidity: 1000,
    })
    expect(report.mechanismAfter).toBe('cpmm-multi-2')
  })

  it('writes one audit event, naming the operator and holding the market as it was', async () => {
    await seedMarket('m1')
    const report = await apply('m1')
    const { audits } = await stored('m1')
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      id: report.auditEventId,
      name: CONVERSION_AUDIT_EVENT,
      user_id: OPERATOR,
      contract_id: 'm1',
    })
    const data = audits[0].data as Record<string, unknown>
    expect(data).toMatchObject({
      mechanismBefore: 'cpmm-multi-1',
      mechanismAfter: 'cpmm-multi-2',
      restingOrders: 0,
      conservation: { conserved: true },
    })
    // Stored as JSON, so equal after the same round trip.
    expect(data.before).toEqual(JSON.parse(JSON.stringify(report.before)))
    expect(data.liquidityProbe).toMatchObject({ amount: 1000, sound: true })
  })

  it('is refused without an operator', async () => {
    await seedMarket('m1')
    await expect(
      convertMarketToCpmmMulti2(client, 'm1', { apply: true })
    ).rejects.toThrow(/needs the id of the admin/)
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
  })

  it('converts a market with 50 answers and one with two', async () => {
    await seedMarket('fifty', { probs: range(50).map(() => 1 / 50) })
    await seedMarket('two', { probs: [0.75, 0.25] })
    expect((await apply('fifty')).status).toBe('converted')
    expect((await apply('two')).status).toBe('converted')
  })
})

describe('converting it again', () => {
  it('reports it as already converted, and writes nothing', async () => {
    await seedMarket('m1')
    expect((await apply('m1')).status).toBe('converted')
    const first = await stored('m1')

    statements = []
    const again = await apply('m1')
    expect(again).toMatchObject({
      status: 'already_converted',
      refusals: [],
      mechanismAfter: 'cpmm-multi-2',
    })
    expect(again.auditEventId).toBeUndefined()
    expect(await stored('m1')).toEqual(first)
    expect(statements.some((s) => /^\s*(update|insert)/i.test(s))).toBe(false)
    expect((await dryRun('m1')).status).toBe('already_converted')
  })

  it('leaves a market created as cpmm-multi-2 alone, at whatever p its answers hold', async () => {
    const probs = [0.6, 0.3, 0.1]
    await seedMarket('native', { probs, data: { mechanism: 'cpmm-multi-2' } })
    const created = cpmmMulti2SumToOneCreationPools(probs, 1000)
    for (const [index, { poolYes, poolNo, p, prob }] of created.entries())
      await db.query(
        pgp.as.format(
          `update answers set pool_yes = $1, pool_no = $2, p = $3, prob = $4
          where id = $5`,
          [poolYes, poolNo, p, prob, `native-${index}`]
        )
      )
    const before = await stored('native')
    expect((await apply('native')).status).toBe('already_converted')
    expect(await stored('native')).toEqual(before)
  })
})

describe('a dry run', () => {
  it('says the market would convert, in a read-only transaction, and writes nothing', async () => {
    await seedMarket('m1')
    const before = await stored('m1')
    const report = await dryRun('m1')
    expect(report).toMatchObject({
      status: 'eligible',
      apply: false,
      refusals: [],
      mechanismAfter: 'cpmm-multi-2',
      conservation: { conserved: true },
    })
    expect(report.after).toEqual(report.before)
    expect(report.auditEventId).toBeUndefined()
    expect(await stored('m1')).toEqual(before)
    expect(statements[0]).toMatch(/repeatable read read only/i)
    expect(statements.join('\n')).not.toMatch(/for update/i)
    expect(statements.some((s) => /^\s*(update|insert)/i.test(s))).toBe(false)
  })

  it('needs no operator', async () => {
    await seedMarket('m1')
    await expect(dryRun('m1')).resolves.toMatchObject({ status: 'eligible' })
  })
})

describe('the lock', () => {
  it("is taken on the market's row, then its answers' rows, before the orders are counted or anything is written", async () => {
    await seedMarket('m1')
    await apply('m1')
    const at = (pattern: RegExp) => statements.findIndex((s) => pattern.test(s))
    const begin = at(/^begin/i)
    const timeout = at(/^set local lock_timeout = '10s'$/)
    const market = at(/from contracts\s+where id = 'm1'\s+for update/)
    const answers = at(
      /from answers\s+where contract_id = 'm1'[\s\S]*for update/
    )
    const orders = at(/from contract_bets/)
    const write = at(/^\s*update contracts/i)
    const audit = at(/insert into audit_events/)
    const commit = at(/^commit/)
    expect(begin).toBe(0)
    // READ COMMITTED: every statement after the lock sees what committed
    // before it.
    expect(statements[begin]).toBe('begin')
    // It gives up rather than wait long for a lock while it holds another.
    expect(timeout).toBe(1)
    expect(market).toBe(2)
    expect(answers).toBeGreaterThan(market)
    expect(orders).toBeGreaterThan(answers)
    expect(write).toBeGreaterThan(orders)
    expect(audit).toBeGreaterThan(write)
    expect(commit).toBe(statements.length - 1)
  })

  it('is taken again, and the market converted once, when the first attempt deadlocks', async () => {
    await seedMarket('m1')
    failNext = { pattern: /from answers[\s\S]*for update/, code: '40P01' }
    const report = await apply('m1')
    expect(report.status).toBe('converted')
    expect(statements.filter((s) => /^begin/.test(s))).toHaveLength(2)
    expect(statements.filter((s) => s === 'rollback')).toHaveLength(1)
    expect((await stored('m1')).audits).toHaveLength(1)
  })

  it('gives up, leaving the market as it was, when every attempt fails to serialize', async () => {
    await seedMarket('m1')
    const before = await stored('m1')
    const stub = client as unknown as { oneOrNone: unknown }
    const original = stub.oneOrNone
    stub.oneOrNone = async () => {
      throw Object.assign(new Error('could not serialize'), { code: '40001' })
    }
    try {
      await expect(apply('m1')).rejects.toMatchObject({ code: '40001' })
    } finally {
      stub.oneOrNone = original
    }
    expect(await stored('m1')).toEqual(before)
  })

  it('refuses a market that closed while it waited for the lock', async () => {
    // Closes 300 ms from now; the lock is held for 600.
    await seedMarket('m1', { data: { closeTime: Date.now() + 300 } })
    const before = await stored('m1')
    delayNext = {
      pattern: /from contracts\s+where id = 'm1'\s+for update/,
      ms: 600,
    }
    const report = await apply('m1')
    expect(report.status).toBe('refused')
    expect(report.refusals.map((r) => r.code)).toEqual(['closed'])
    expect(await stored('m1')).toEqual(before)
  })
})

// Each screen, on rows in the database: refused, and nothing written.
const REFUSED_ROWS: [
  ConversionRefusalCode,
  string,
  (id: string) => Promise<unknown>
][] = [
  [
    'numeric_or_date',
    'a numeric market',
    (id) => seedMarket(id, { data: { outcomeType: 'NUMBER' } }),
  ],
  [
    'numeric_or_date',
    'a date market',
    (id) => seedMarket(id, { data: { outcomeType: 'DATE' } }),
  ],
  [
    'numeric_or_date',
    'a multi-numeric market',
    (id) => seedMarket(id, { data: { outcomeType: 'MULTI_NUMERIC' } }),
  ],
  [
    'not_multiple_choice',
    'a binary market',
    (id) =>
      seedMarket(id, { data: { outcomeType: 'BINARY', mechanism: 'cpmm-1' } }),
  ],
  [
    'not_cpmm_multi_1',
    'a market with no mechanism',
    (id) => seedMarket(id, { data: { mechanism: 'none' } }),
  ],
  [
    'deleted',
    'a deleted market',
    (id) => seedMarket(id, { data: { deleted: true } }),
  ],
  [
    'resolved',
    'a resolved market',
    (id) =>
      seedMarket(id, {
        data: {
          isResolved: true,
          resolution: `${id}-0`,
          resolutionTime: NOW - DAY,
        },
      }),
  ],
  [
    'resolved',
    'a market with a resolution time and nothing else',
    (id) => seedMarket(id, { data: { resolutionTime: NOW - DAY } }),
  ],
  [
    'closed',
    'a closed market',
    (id) => seedMarket(id, { data: { closeTime: NOW - DAY } }),
  ],
  [
    'not_mana',
    'a sweepstakes market',
    (id) => seedMarket(id, { token: 'CASH' }),
  ],
  [
    'has_sweepstakes_twin',
    'a mana market with a sweepstakes twin',
    (id) => seedMarket(id, { data: { siblingContractId: `${id}-cash` } }),
  ],
  [
    'not_sum_to_one',
    'a market of independent answers',
    (id) => seedMarket(id, { data: { shouldAnswersSumToOne: false } }),
  ],
  [
    'not_sum_to_one',
    'a market that does not say',
    async (id) => {
      await seedMarket(id)
      await db.query(
        `update contracts set data = data - 'shouldAnswersSumToOne' where id = '${id}'`
      )
    },
  ],
  [
    'too_many_answers',
    '51 answers',
    (id) => seedMarket(id, { probs: range(51).map(() => 1 / 51) }),
  ],
  ['too_few_answers', 'one answer', (id) => seedMarket(id, { probs: [0.5] })],
  [
    'answer_resolved',
    'a resolved answer',
    (id) =>
      seedMarket(id, {
        answers: { 2: { resolution: 'NO', resolution_time: '2026-11-01' } },
      }),
  ],
  [
    'pool_not_positive',
    'an empty pool side',
    (id) => seedMarket(id, { answers: { 1: { pool_no: 0 } } }),
  ],
  [
    'pool_not_positive',
    'a missing pool side',
    (id) => seedMarket(id, { answers: { 1: { pool_yes: null } } }),
  ],
  [
    'answer_p_not_half',
    'an answer with p = 0.7',
    (id) => seedMarket(id, { answers: { 0: { p: 0.7 } } }),
  ],
  [
    'price_would_change',
    'an answer with p = 0.7',
    (id) => seedMarket(id, { answers: { 0: { p: 0.7 } } }),
  ],
  [
    'answer_prob_out_of_range',
    'an answer at 0.005%',
    (id) => seedMarket(id, { probs: [0.6, 0.39995, 0.00005] }),
  ],
  [
    'probabilities_do_not_sum_to_one',
    'answers summing to 75%, as a market that lost an answer does',
    async (id) => {
      await seedMarket(id, { probs: [0.25, 0.25, 0.25, 0.25] })
      await db.query(`delete from answers where id = '${id}-3'`)
    },
  ],
  [
    'stored_prob_mismatch',
    'a stored probability that is not the pool price',
    (id) => seedMarket(id, { answers: { 1: { prob: 0.35 } } }),
  ],
  [
    'subsidy_pool_missing',
    'a market whose data has no subsidyPool',
    async (id) => {
      await seedMarket(id)
      await db.query(
        `update contracts set data = data - 'subsidyPool' where id = '${id}'`
      )
    },
  ],
  [
    'subsidy_not_finite',
    'negative pending liquidity',
    (id) => seedMarket(id, { data: { subsidyPool: -3 } }),
  ],
  [
    'resting_orders',
    'a resting limit order',
    async (id) => {
      await seedMarket(id)
      await order(id, `${id}-order`)
    },
  ],
  [
    'resting_orders',
    'a limit order that expired and has not been cancelled',
    async (id) => {
      await seedMarket(id)
      await order(id, `${id}-order`, { expires: '2026-01-01' })
    },
  ],
  [
    'no_answer_takes_liquidity',
    'both answers outside 1%-99%',
    (id) => seedMarket(id, { probs: [0.995, 0.005] }),
  ],
]

describe('a market that fails a screen', () => {
  it.each(REFUSED_ROWS)(
    'is refused and left as it was (%s: %s)',
    async (code, _what, seed) => {
      await seed('m1')
      const before = await stored('m1')
      for (const convert of [dryRun, apply]) {
        const report = await convert('m1')
        expect(report.status).toBe('refused')
        expect(report.refusals.map((r) => r.code)).toContain(code)
        expect(report.auditEventId).toBeUndefined()
        expect(await stored('m1')).toEqual(before)
      }
      expect(statements.some((s) => /^\s*(update|insert)/i.test(s))).toBe(false)
    }
  )

  it("is not refused for orders that are filled or cancelled, or for another market's", async () => {
    await seedMarket('m1')
    await seedMarket('m2')
    await order('m1', 'filled', { filled: true })
    await order('m1', 'cancelled', { cancelled: true })
    await order('m2', 'elsewhere')
    expect((await apply('m1')).status).toBe('converted')
    expect(await apply('m2')).toMatchObject({
      status: 'refused',
      market: { restingOrders: 1, expiredRestingOrders: 0 },
    })
  })

  it('counts the orders that expired among those resting', async () => {
    await seedMarket('m1')
    await order('m1', 'live')
    await order('m1', 'expired', { expires: '2026-01-01' })
    await order('m1', 'not-yet', { expires: '2999-01-01' })
    expect((await dryRun('m1')).market).toMatchObject({
      restingOrders: 3,
      expiredRestingOrders: 1,
    })
  })

  it('reports a market that is not there', async () => {
    expect(await apply('nothing')).toEqual({
      contractId: 'nothing',
      status: 'not_found',
      apply: true,
      refusals: [],
    })
  })
})

describe('a conversion that changes more than the mechanism', () => {
  const meddle = (body: string, timing: 'before' | 'after') =>
    db.exec(`
      create or replace function meddle() returns trigger language plpgsql as $$
      begin
        if new.data->>'mechanism' = 'cpmm-multi-2'
          and old.data->>'mechanism' <> 'cpmm-multi-2' then
          ${body}
        end if;
        return new;
      end $$;
      create trigger meddle ${timing} update on contracts
        for each row execute function meddle();
    `)

  it.each<[string, string, 'before' | 'after', RegExp]>([
    [
      'a pool',
      `update answers set pool_yes = pool_yes + 1 where id = new.id || '-0';`,
      'after',
      /m1-0 poolYes/,
    ],
    [
      "an answer's p",
      `update answers set p = 0.6 where id = new.id || '-1';`,
      'after',
      /m1-1 prob/,
    ],
    [
      'the pending liquidity',
      `new.data := new.data || '{"subsidyPool": 5}';`,
      'before',
      /pending subsidy \(market\): 0 -> 5/,
    ],
    [
      'another field of the market',
      `new.data := new.data || '{"closeTime": 1}';`,
      'before',
      /market's row changed beyond its mechanism/,
    ],
    [
      'a column of an answer that holds no money',
      `update answers set text = 'renamed' where id = new.id || '-2';`,
      'after',
      /answers' rows changed/,
    ],
    [
      'the mechanism, to something else',
      `new.data := new.data || '{"mechanism": "cpmm-multi-3"}';`,
      'before',
      // The column was filled before the data changed again.
      /the mechanism reads cpmm-multi-2 \(data: cpmm-multi-3\)/,
    ],
  ])('is rolled back: %s', async (_what, body, timing, problem) => {
    await seedMarket('m1')
    const before = await stored('m1')
    await meddle(body, timing)
    const converting = apply('m1')
    await expect(converting).rejects.toBeInstanceOf(ConversionInvariantError)
    await expect(converting).rejects.toThrow(problem)
    expect(await stored('m1')).toEqual(before)
    expect(statements[statements.length - 1]).toBe('rollback')
  })
})

describe('the list of markets to convert', () => {
  it('is one id or slug a line, with comments, commas and links allowed', () => {
    expect(
      parseAllowlist(
        [
          '# wave 1, 29 Nov',
          'abc123',
          '  will-it-rain   # the weather one',
          '',
          'def456, ghi789',
          'https://manifold.markets/Someone/a-slug-here?play=true',
          'https://manifold.markets/Someone/trailing-slash/',
          'abc123',
        ].join('\r\n')
      )
    ).toEqual([
      'abc123',
      'will-it-rain',
      'def456',
      'ghi789',
      'https://manifold.markets/Someone/a-slug-here',
      'https://manifold.markets/Someone/trailing-slash',
    ])
    expect(parseAllowlist('# nothing\n\n')).toEqual([])
  })

  it('finds markets by id or by slug, once each, and keeps what it cannot find', async () => {
    await seedMarket('m1')
    await seedMarket('m2')
    expect(
      await resolveMarketKeys(client, [
        'slug-of-m2',
        'm1',
        'no-such-market',
        'slug-of-m1',
        'm2',
      ])
    ).toEqual([
      { key: 'slug-of-m2', contractId: 'm2' },
      { key: 'm1', contractId: 'm1' },
      { key: 'no-such-market', contractId: undefined },
    ])
  })

  it("takes a key that is one market's id and another's slug for neither", async () => {
    await seedMarket('m1')
    await seedMarket('m2', { data: { slug: 'm1' } })
    expect(await resolveMarketKeys(client, ['m1'])).toEqual([
      { key: 'm1', contractId: undefined, ambiguous: ['m1', 'm2'] },
    ])
  })

  it("takes a market's URL for its slug only, even where the slug is another market's id", async () => {
    await seedMarket('abcdefghij')
    await seedMarket('m2', { data: { slug: 'abcdefghij' } })
    expect(
      await resolveMarketKeys(client, [
        'https://manifold.markets/creator/abcdefghij',
        'https://manifold.markets/creator/slug-of-abcdefghij',
      ])
    ).toEqual([
      { key: 'https://manifold.markets/creator/abcdefghij', contractId: 'm2' },
      {
        key: 'https://manifold.markets/creator/slug-of-abcdefghij',
        contractId: 'abcdefghij',
      },
    ])
  })

  it('takes a slug two markets share for neither', async () => {
    await seedMarket('m1', { data: { slug: 'shared' } })
    await seedMarket('m2', { data: { slug: 'shared' } })
    expect(
      await resolveMarketKeys(client, [
        'shared',
        'https://manifold.markets/x/shared',
      ])
    ).toEqual([
      { key: 'shared', contractId: undefined, ambiguous: ['m1', 'm2'] },
      {
        key: 'https://manifold.markets/x/shared',
        contractId: undefined,
        ambiguous: ['m1', 'm2'],
      },
    ])
  })

  it('reports an ambiguous key on a dry run, and converts nothing for real while one is listed', async () => {
    await seedMarket('m1')
    await seedMarket('m2', { data: { slug: 'm1' } })
    await seedMarket('m3')
    const dry = await runConversionWave(client, ['m3', 'm1'], { apply: false })
    expect(dry.markets.map((m) => [m.key, m.status])).toEqual([
      ['m3', 'eligible'],
      ['m1', 'ambiguous'],
    ])
    expect(dry.counts.ambiguous).toBe(1)
    expect(dry.failed).toBe(true)
    await expect(
      runConversionWave(client, ['m3', 'm1'], {
        apply: true,
        operatorId: OPERATOR,
        announce: async () => ({ revalidated: true }),
      })
    ).rejects.toThrow(/Nothing converted: m1 could be any of m1, m2/)
    expect((await mechanismOf('m3')).mechanism).toBe('cpmm-multi-1')
  })
})

describe("the script's options", () => {
  it('are a dry run of the files given unless told otherwise', () => {
    expect(parseConversionArgs(['wave-1.txt'])).toEqual({
      apply: false,
      files: ['wave-1.txt'],
      ids: [],
      stopOnError: false,
    })
  })

  it('are read in any order', () => {
    expect(
      parseConversionArgs([
        '--apply',
        '--operator',
        'admin1',
        'a.txt',
        '--ids',
        'x,y',
        '--limit',
        '25',
        '--stop-on-error',
        '--env',
        'prod',
        '--out',
        'report.json',
        '--file',
        'b.txt',
      ])
    ).toEqual({
      apply: true,
      operatorId: 'admin1',
      files: ['a.txt', 'b.txt'],
      ids: ['x', 'y'],
      limit: 25,
      stopOnError: true,
      env: 'prod',
      out: 'report.json',
    })
  })

  it.each([
    [['--limit', '0'], /whole number/],
    [['--limit', 'ten'], /whole number/],
    [['--limit'], /needs a value/],
    [['--operator', '--apply'], /needs a value/],
    [['--aply'], /Unknown option --aply/],
  ])('refuse %j', (argv, message) => {
    expect(() => parseConversionArgs(argv)).toThrow(message)
  })
})

describe('the database the script converts in', () => {
  it('is named from what it connects to', () => {
    expect(conversionTarget({ localOnly: true })).toBe('LOCAL')
    expect(
      conversionTarget({
        localOnly: false,
        instanceId: PROD_CONFIG.supabaseInstanceId,
      })
    ).toBe('PROD')
    expect(
      conversionTarget({
        localOnly: false,
        instanceId: DEV_CONFIG.supabaseInstanceId,
      })
    ).toBe('DEV')
    expect(conversionTarget({ localOnly: false, instanceId: 'abc' })).toBe(
      'instance abc'
    )
  })

  const addUserRow = (id: string) =>
    db.query(pgp.as.format(`insert into users (id) values ($1)`, [id]))
  const prodAdmin = PROD_CONFIG.adminIds[0]
  const devAdmin = DEV_CONFIG.adminIds[0]

  it.each<
    [string, string | undefined, string | undefined, string | undefined, RegExp]
  >([
    ['PROD', 'dev', prodAdmin, prodAdmin, /on PROD\. Pass --env prod/],
    ['PROD', undefined, prodAdmin, prodAdmin, /on PROD\. Pass --env prod/],
    ['DEV', 'prod', devAdmin, devAdmin, /on DEV\. Pass --env dev/],
    ['PROD', 'prod', undefined, prodAdmin, /Pass --operator/],
    ['PROD', 'prod', 'someone', 'someone', /someone is not an admin on PROD/],
    ['DEV', 'dev', 'someone', 'someone', /someone is not an admin on DEV/],
    ['PROD', 'prod', prodAdmin, undefined, /There is no user .* on PROD/],
    ['LOCAL', 'local', 'anyone', undefined, /There is no user anyone on LOCAL/],
    [
      'instance abc',
      'instance abc',
      'anyone',
      'anyone',
      /not prod, dev or a local/,
    ],
  ])(
    'refuses to apply on %s with --env %s and operator %s',
    async (target, env, operatorId, userRow, message) => {
      if (userRow) await addUserRow(userRow)
      await expect(
        checkApplyPreconditions(client, target, env, operatorId)
      ).rejects.toThrow(message)
    }
  )

  it('lets an admin who exists there apply, and anyone who exists locally', async () => {
    await addUserRow(prodAdmin)
    await addUserRow(devAdmin)
    await addUserRow('anyone')
    await expect(
      checkApplyPreconditions(client, 'PROD', 'prod', prodAdmin)
    ).resolves.toBeUndefined()
    await expect(
      checkApplyPreconditions(client, 'DEV', 'DEV', devAdmin)
    ).resolves.toBeUndefined()
    await expect(
      checkApplyPreconditions(client, 'LOCAL', 'local', 'anyone')
    ).resolves.toBeUndefined()
  })
})

describe('the script', () => {
  const announce = jest.fn(async (_report: ConversionReport) => ({
    revalidated: true,
  }))
  const io = (files: { [file: string]: string }) => {
    const written: { [file: string]: string } = {}
    const lines: string[] = []
    return {
      written,
      lines,
      io: {
        target: 'LOCAL',
        readFile: (file: string) => {
          if (!(file in files)) throw new Error(`no file ${file}`)
          return files[file]
        },
        writeFile: (file: string, text: string) => {
          written[file] = text
        },
        print: (line: string) => lines.push(line),
        announce,
      },
    }
  }

  it('prints its usage, and fails, with no markets given', async () => {
    const { io: files, lines } = io({})
    expect(await runConversionCommand(client, [], files)).toEqual({
      exitCode: 1,
    })
    expect(lines.join('\n')).toMatch(/A dry run unless --apply is given/)
    expect(statements).toEqual([])
  })

  it('dry-runs an allowlist file and writes the report where it is told', async () => {
    await seedMarket('m1')
    await seedMarket('m2', { data: { closeTime: NOW - DAY } })
    const {
      io: files,
      written,
      lines,
    } = io({
      'wave.txt': '# wave\nm1\nslug-of-m2\n',
    })
    const out = await runConversionCommand(
      client,
      ['wave.txt', '--out', 'report.json'],
      files
    )
    expect(out.exitCode).toBe(0)
    expect(out.reportFile).toBe(path.resolve('report.json'))
    const report = JSON.parse(written[out.reportFile as string])
    expect(report).toMatchObject({
      mode: 'dry-run',
      environment: 'LOCAL',
      counts: { eligible: 1, refused: 1 },
    })
    expect(lines[0]).toBe('Connected to LOCAL.')
    expect(lines.join('\n')).toMatch(/Report written to .*report\.json/)
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
  })

  it('applies only with --env naming the database and an operator who exists there, before reading the list', async () => {
    await seedMarket('m1')
    const { io: files } = io({ 'wave.txt': 'm1' })
    await expect(
      runConversionCommand(
        client,
        ['wave.txt', '--apply', '--env', 'prod', '--operator', OPERATOR],
        files
      )
    ).rejects.toThrow(/on LOCAL\. Pass --env local/)
    await expect(
      runConversionCommand(
        client,
        ['wave.txt', '--apply', '--env', 'local', '--operator', OPERATOR],
        files
      )
    ).rejects.toThrow(/There is no user admin-operator on LOCAL/)
    expect(statements.join('\n')).not.toMatch(/from contracts/)

    await db.query(`insert into users (id) values ('${OPERATOR}')`)
    const out = await runConversionCommand(
      client,
      ['wave.txt', '--apply', '--env', 'local', '--operator', OPERATOR],
      files
    )
    expect(out.exitCode).toBe(0)
    expect(out.report?.counts.converted).toBe(1)
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-2')
    expect(await rows('select user_id from audit_events')).toEqual([
      { user_id: OPERATOR },
    ])
  })

  it('exits non-zero when a market fails unexpectedly', async () => {
    await seedMarket('m1')
    await db.query(`insert into users (id) values ('${OPERATOR}')`)
    await db.exec(`
      create or replace function meddle() returns trigger language plpgsql as $$
      begin
        if new.data->>'mechanism' = 'cpmm-multi-2' then
          update answers set pool_no = pool_no * 2 where id = 'm1-0';
        end if;
        return new;
      end $$;
      create trigger meddle after update on contracts
        for each row execute function meddle();
    `)
    const { io: files } = io({})
    const out = await runConversionCommand(
      client,
      ['--ids', 'm1', '--apply', '--env', 'local', '--operator', OPERATOR],
      files
    )
    expect(out.exitCode).toBe(1)
    expect(out.report?.counts.error).toBe(1)
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
  })
})

describe('a run over a list', () => {
  const announce = jest.fn(async (_report: ConversionReport) => ({
    revalidated: true,
  }))
  const seedWave = async () => {
    await seedMarket('good1')
    await seedMarket('good2', { probs: [0.7, 0.2, 0.1] })
    await seedMarket('orders')
    await order('orders', 'resting')
    await seedMarket('closed', { data: { closeTime: NOW - DAY } })
    await seedMarket('done', { data: { mechanism: 'cpmm-multi-2' } })
  }
  const LIST = ['good1', 'orders', 'slug-of-good2', 'missing', 'closed', 'done']

  beforeEach(() => announce.mockClear())

  it('converts nothing on a dry run, and says what it would do with each market', async () => {
    await seedWave()
    const lines: string[] = []
    const report = await runConversionWave(client, LIST, {
      apply: false,
      environment: 'DEV',
      print: (line) => lines.push(line),
      announce,
    })
    expect(report).toMatchObject({
      mode: 'dry-run',
      environment: 'DEV',
      listed: 6,
      processed: 6,
      failed: false,
      stoppedOnError: false,
      counts: {
        converted: 0,
        eligible: 2,
        already_converted: 1,
        refused: 2,
        not_found: 1,
        ambiguous: 0,
        error: 0,
      },
      refusalCounts: { resting_orders: 1, closed: 1 },
    })
    expect(report.markets.map((m) => [m.key, m.contractId, m.status])).toEqual([
      ['good1', 'good1', 'eligible'],
      ['orders', 'orders', 'refused'],
      ['slug-of-good2', 'good2', 'eligible'],
      ['missing', 'missing', 'not_found'],
      ['closed', 'closed', 'refused'],
      ['done', 'done', 'already_converted'],
    ])
    expect(announce).not.toHaveBeenCalled()
    for (const id of ['good1', 'good2', 'orders', 'closed'])
      expect((await mechanismOf(id)).mechanism).toBe('cpmm-multi-1')
    expect(await rows('select 1 from audit_events')).toEqual([])

    const text = lines.join('\n')
    expect(text).toMatch(/DRY RUN: 6 of 6 listed markets on DEV/)
    expect(text).toMatch(/\[1\/6\] WOULD CONVERT {2}good1 {2}slug-of-good1/)
    expect(text).toMatch(/x resting_orders: .* \[1 \(0 of them expired/)
    expect(text).toMatch(/\[4\/6\] NOT FOUND {2}missing/)
    expect(text).toMatch(/would convert {8}2/)
    expect(text).toMatch(/Nothing was written/)
    // It is all JSON, for the file the script writes.
    expect(JSON.parse(JSON.stringify(report))).toEqual(report)
  })

  it('converts the markets that pass, one at a time, and goes on past the others', async () => {
    await seedWave()
    const report = await runConversionWave(client, LIST, {
      apply: true,
      operatorId: OPERATOR,
      announce,
    })
    expect(report.counts).toEqual({
      converted: 2,
      eligible: 0,
      already_converted: 1,
      refused: 2,
      not_found: 1,
      ambiguous: 0,
      error: 0,
    })
    expect(report.failed).toBe(false)
    for (const id of ['good1', 'good2', 'done'])
      expect((await mechanismOf(id)).mechanism).toBe('cpmm-multi-2')
    for (const id of ['orders', 'closed'])
      expect((await mechanismOf(id)).mechanism).toBe('cpmm-multi-1')
    // One transaction a market that is there.
    expect(statements.filter((s) => s === 'begin')).toHaveLength(5)
    expect(
      await rows('select contract_id from audit_events order by id')
    ).toEqual([{ contract_id: 'good1' }, { contract_id: 'good2' }])
    // Open pages and the page cache are told about the converted ones only.
    expect(announce.mock.calls.map(([r]) => r.contractId)).toEqual([
      'good1',
      'good2',
    ])
    expect(report.markets[0].announcement).toEqual({ revalidated: true })

    // The same list again converts nothing more.
    announce.mockClear()
    const again = await runConversionWave(client, LIST, {
      apply: true,
      operatorId: OPERATOR,
      announce,
    })
    expect(again.counts).toMatchObject({ converted: 0, already_converted: 3 })
    expect(announce).not.toHaveBeenCalled()
    expect(await rows('select 1 from audit_events')).toHaveLength(2)
  })

  it('goes on past a market that fails unexpectedly, and says the run failed', async () => {
    await seedWave()
    // good1's conversion writes more than the mechanism, so it is rolled back.
    await db.exec(`
      create or replace function meddle() returns trigger language plpgsql as $$
      begin
        if new.id = 'good1' and new.data->>'mechanism' = 'cpmm-multi-2' then
          update answers set pool_no = pool_no * 2 where id = 'good1-0';
        end if;
        return new;
      end $$;
      create trigger meddle after update on contracts
        for each row execute function meddle();
    `)
    const lines: string[] = []
    const report = await runConversionWave(client, LIST, {
      apply: true,
      operatorId: OPERATOR,
      print: (line) => lines.push(line),
      announce,
    })
    expect(report.failed).toBe(true)
    expect(report.counts).toMatchObject({ converted: 1, error: 1 })
    expect(report.markets[0]).toMatchObject({
      contractId: 'good1',
      status: 'error',
      error: expect.stringMatching(/rolled back: .*good1-0 poolNo/),
    })
    expect((await mechanismOf('good1')).mechanism).toBe('cpmm-multi-1')
    expect((await mechanismOf('good2')).mechanism).toBe('cpmm-multi-2')
    expect(lines.join('\n')).toMatch(/failed unexpectedly {2}1/)
  })

  it('stops at the first unexpected failure when asked to', async () => {
    await seedWave()
    await db.exec(`
      create or replace function meddle() returns trigger language plpgsql as $$
      begin
        if new.id = 'good1' and new.data->>'mechanism' = 'cpmm-multi-2' then
          update answers set pool_no = pool_no * 2 where id = 'good1-0';
        end if;
        return new;
      end $$;
      create trigger meddle after update on contracts
        for each row execute function meddle();
    `)
    const report = await runConversionWave(client, LIST, {
      apply: true,
      operatorId: OPERATOR,
      stopOnError: true,
      announce,
    })
    expect(report).toMatchObject({
      processed: 1,
      listed: 6,
      stoppedOnError: true,
      failed: true,
    })
    expect((await mechanismOf('good2')).mechanism).toBe('cpmm-multi-1')
  })

  it('takes only the first markets of the list when given a limit', async () => {
    await seedWave()
    const report = await runConversionWave(client, LIST, {
      apply: true,
      operatorId: OPERATOR,
      limit: 2,
      announce,
    })
    expect(report).toMatchObject({ listed: 6, processed: 2 })
    expect(report.markets.map((m) => m.contractId)).toEqual(['good1', 'orders'])
    expect((await mechanismOf('good2')).mechanism).toBe('cpmm-multi-1')
  })

  it('is refused without an operator, before anything is read', async () => {
    await seedWave()
    await expect(
      runConversionWave(client, LIST, { apply: true, announce })
    ).rejects.toThrow(/needs the id of the admin/)
    expect(statements).toEqual([])
  })

  it('prints each answer before and after', async () => {
    await seedMarket('m1')
    const report = await runConversionWave(client, ['m1'], {
      apply: true,
      operatorId: OPERATOR,
      announce,
    })
    const text = formatMarketOutcome(report.markets[0], 1, 1).join('\n')
    expect(text).toMatch(
      /\[1\/1\] CONVERTED {2}m1 {2}slug-of-m1 {2}"Question m1\?"/
    )
    expect(text).toMatch(
      /cpmm-multi-1 MULTIPLE_CHOICE MANA, 3 answers, adding answers: DISABLED, 7 traders, total liquidity 1000\.00, resting orders 0/
    )
    expect(text).toMatch(
      /prob before\s+prob after\s+pools pay if it wins\s+after/
    )
    expect(text).toMatch(
      /0 {2}Answer 0 \(m1-0\)\s+[\d.]+\s+[\d.]+\s+0\.5 -> 0\.5\s+0\.500000000000\s+0\.500000000000/
    )
    expect(text).toMatch(
      /probabilities sum to 1\.000000000000 -> 1\.000000000000/
    )
    expect(text).toMatch(/unchanged: every pool, probability, payout/)
    expect(text).toMatch(/liquidity check: 1000\.00 added the cpmm-multi-2 way/)
    expect(text).toMatch(/audit event 1; page cache refresh requested/)
  })
})

describe('once a market has converted', () => {
  it('open pages are sent its new mechanism and its cached page is rebuilt', async () => {
    const revalidate = jest
      .spyOn(utils, 'revalidateContractStaticProps')
      .mockResolvedValue(undefined)
    try {
      await seedMarket('m1')
      const report = await apply('m1')
      expect(broadcastUpdatedContract).not.toHaveBeenCalled()
      expect(await announceConversion(report)).toEqual({ revalidated: true })
      expect(broadcastUpdatedContract).toHaveBeenCalledWith('public', {
        id: 'm1',
        mechanism: 'cpmm-multi-2',
      })
      expect(revalidate).toHaveBeenCalledWith({
        creatorUsername: 'creator',
        slug: 'slug-of-m1',
      })

      // A cache that can't be reached doesn't undo or fail the conversion.
      revalidate.mockRejectedValue(new Error('missing API_SECRET'))
      expect(await announceConversion(report)).toEqual({
        revalidated: false,
        error: 'missing API_SECRET',
      })
    } finally {
      revalidate.mockRestore()
    }
  })

  it('nothing is announced for a market that was not converted by this run', async () => {
    await seedMarket('m1')
    await order('m1', 'resting')
    const revalidate = jest
      .spyOn(utils, 'revalidateContractStaticProps')
      .mockResolvedValue(undefined)
    try {
      for (const report of [await apply('m1'), await dryRun('nothing')]) {
        expect(await announceConversion(report)).toEqual({ revalidated: false })
      }
      expect(broadcastUpdatedContract).not.toHaveBeenCalled()
      expect(revalidate).not.toHaveBeenCalled()
    } finally {
      revalidate.mockRestore()
    }
  })
})
