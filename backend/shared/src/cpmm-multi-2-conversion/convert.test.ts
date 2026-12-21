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
import * as os from 'os'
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
import { LimitBet } from 'common/bet'
import { MultiContract } from 'common/contract'
import { ContractMetric } from 'common/contract-metric'
import { noFees } from 'common/fees'
import { getNewMultiCpmmBetInfo } from 'common/new-bet'
import { getPayouts } from 'common/payouts'
import { getCpmmMultiSellBetInfo } from 'common/sell-bet'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { convertAnswer } from 'common/supabase/contracts'
import { convertLiquidity } from 'common/supabase/liquidity'
import { Row } from 'common/supabase/utils'
import { range, sum, sumBy } from 'lodash'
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
  confirmLocalTarget,
  LOCAL_DATABASE_MARKER,
  conversionTarget,
  formatMarketOutcome,
  parseAllowlist,
  parseConversionArgs,
  resolveMarketKeys,
  runConversionCommand,
  REDIRECT_SOURCES,
  SITE_ROUTES,
  USER_ROUTES,
  runConversionWave,
} from './run'
import { ConversionRefusalCode } from './screens'
import { findKickoffMarketsInScope } from 'shared/sports-kickoff-liquidity'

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

create table contract_liquidity (
  contract_id text not null,
  data jsonb not null,
  liquidity_id text not null,
  created_time timestamptz default now(),
  user_id text not null,
  primary key (contract_id, liquidity_id)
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
  // Its liquidity provisions: the creator's ante unless given.
  liquidities?: Record<string, unknown>[]
  // Answers that don't sum to one, each its own pool at its probability, as
  // a market of independent answers is created.
  independent?: boolean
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
    shouldAnswersSumToOne: !seed.independent,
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
  const liquidities = seed.liquidities ?? [
    {
      userId: 'creator',
      amount: ante,
      isAnte: true,
      createdTime: NOW - 60 * DAY,
    },
  ]
  for (const [n, liquidity] of liquidities.entries())
    await db.query(
      pgp.as.format(
        `insert into contract_liquidity (contract_id, liquidity_id, user_id, data)
        values ($1, $2, $3, $4)`,
        [id, `${id}-lp${n}`, String(liquidity.userId ?? 'creator'), liquidity]
      )
    )
  const pools = getInitialAnswerPools(probs, ante, !seed.independent)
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
  // This database says it is a local one (see confirmLocalTarget).
  await markLocal(LOCAL_DATABASE_MARKER)
})

const markLocal = (comment: string | null) =>
  db.exec(`do $$ begin
    execute format('comment on database %I is ${
      comment === null ? 'null' : `%L`
    }', current_database()${comment === null ? '' : `, '${comment}'`});
  end $$`)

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
    truncate contract_liquidity;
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
    const { before, after, conservation, liquidityProbes, market } = report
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
    expect(liquidityProbes?.map((p) => [p.amount, p.sound])).toEqual([
      [1, true],
      [321.25, true],
      [1000, true],
    ])
    expect(liquidityProbes?.[1].minPayoutIncrease).toBeCloseTo(321.25, 9)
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

  it('records where the run came from beside the operator', async () => {
    await seedMarket('m1')
    await convertMarketToCpmmMulti2(client, 'm1', {
      apply: true,
      operatorId: OPERATOR,
      runner: { osUser: 'tod', host: 'laptop' },
    })
    const [audit] = (await stored('m1')).audits
    expect(audit.user_id).toBe(OPERATOR)
    expect((audit.data as Record<string, unknown>).runner).toEqual({
      osUser: 'tod',
      host: 'laptop',
    })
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
    expect(data.liquidityProbes).toMatchObject([
      { amount: 1, sound: true },
      { amount: 1000, sound: true },
    ])
  })

  it('is refused without an operator', async () => {
    await seedMarket('m1')
    await expect(
      convertMarketToCpmmMulti2(client, 'm1', { apply: true })
    ).rejects.toThrow(/needs the id of the admin/)
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
  })

  it('converts a market with 120 answers and one with two', async () => {
    // A favourite and long shots, as a market of many answers has.
    await seedMarket('many', {
      probs: [0.5, ...range(119).map(() => 0.5 / 119)],
    })
    await seedMarket('two', { probs: [0.75, 0.25] })
    const many = await apply('many')
    expect(many.status).toBe('converted')
    expect(many.market?.answerCount).toBe(120)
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
    // Without waiting: see "doesn't wait for an answer's row" below.
    const answers = at(
      /from answers\s+where contract_id = 'm1'[\s\S]*for update nowait/
    )
    const orders = at(/from contract_bets/)
    const write = at(/^\s*update contracts/i)
    const audit = at(/insert into audit_events/)
    const commit = at(/^commit/)
    expect(begin).toBe(0)
    // READ COMMITTED: every statement after the lock sees what committed
    // before it.
    expect(statements[begin]).toBe('begin isolation level read committed')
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
    // Refused by the screens, on the time the locks were taken, before
    // anything was written (not by the last check, after the write).
    expect(report.refusals[0].detail).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(statements.some((s) => /^\s*update contracts/i.test(s))).toBe(false)
    expect(await stored('m1')).toEqual(before)
  })

  it('refuses, and rolls back, a market that closed after it was screened', async () => {
    // Passes every screen, then closes while the rows are read back.
    await seedMarket('m1', { data: { closeTime: Date.now() + 300 } })
    const before = await stored('m1')
    delayNext = { pattern: /^\s*select\s+md5\(/, ms: 600 }
    const report = await apply('m1')
    expect(report).toMatchObject({
      status: 'refused',
      refusals: [
        { code: 'closed', detail: 'it closed while it was being converted' },
      ],
    })
    expect(report.auditEventId).toBeUndefined()
    expect(await stored('m1')).toEqual(before)
    expect(statements[statements.length - 1]).toBe('rollback')
  })

  it('runs at READ COMMITTED even where the session defaults to REPEATABLE READ', async () => {
    await seedMarket('m1')
    await db.exec(`
      create table if not exists isolation_seen (level text);
      truncate isolation_seen;
      create or replace function meddle() returns trigger language plpgsql as $$
      begin
        insert into isolation_seen values (current_setting('transaction_isolation'));
        return new;
      end $$;
      create trigger meddle after update on contracts
        for each row execute function meddle();
      set default_transaction_isolation = 'repeatable read';
    `)
    try {
      expect((await apply('m1')).status).toBe('converted')
    } finally {
      await db.exec(`set default_transaction_isolation = 'read committed'`)
    }
    expect(await rows('select level from isolation_seen')).toEqual([
      { level: 'read committed' },
    ])
  })

  it("doesn't wait for an answer's row another transaction holds, and reports the market busy", async () => {
    await seedMarket('m1')
    const before = await stored('m1')
    failNext = {
      pattern: /from answers[\s\S]*for update nowait/,
      code: '55P03',
    }
    const report = await apply('m1')
    expect(report).toMatchObject({ status: 'busy', refusals: [] })
    expect(report.busy).toMatch(/simulated 55P03/)
    expect(await stored('m1')).toEqual(before)
    // It gave way at once: one attempt, rolled back.
    expect(statements.filter((s) => /^begin/.test(s))).toHaveLength(1)
    expect(statements[statements.length - 1]).toBe('rollback')
  })

  it('reports a market busy when it waited too long for its row', async () => {
    await seedMarket('m1')
    failNext = {
      pattern: /from contracts\s+where id = 'm1'\s+for update/,
      code: '55P03',
    }
    expect((await apply('m1')).status).toBe('busy')
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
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
    'sums_to_one_not_boolean',
    'shouldAnswersSumToOne held as the string "true"',
    (id) => seedMarket(id, { data: { shouldAnswersSumToOne: 'true' } }),
  ],
  // The app reads the string as true: resolved.
  [
    'resolved',
    'isResolved held as the string "false"',
    (id) => seedMarket(id, { data: { isResolved: 'false' } }),
  ],
  // And as deleted.
  [
    'deleted',
    'data.deleted held as the string "false"',
    (id) => seedMarket(id, { data: { deleted: 'false' } }),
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
    'an answer at 0.00005%',
    (id) => seedMarket(id, { probs: [0.6, 0.3999995, 0.0000005] }),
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
  [
    'has_sweepstakes_twin',
    'a sweepstakes twin whose id is empty',
    (id) => seedMarket(id, { data: { siblingContractId: '' } }),
  ],
  [
    'answer_balance_missing',
    'an answer whose subsidy_pool is null',
    (id) => seedMarket(id, { answers: { 1: { subsidy_pool: null } } }),
  ],
  [
    'answer_balance_missing',
    'an answer whose total_liquidity is null',
    (id) => seedMarket(id, { answers: { 2: { total_liquidity: null } } }),
  ],
  [
    'answers_cache_missing',
    'a market whose data has no answers array',
    async (id) => {
      await seedMarket(id)
      await db.query(
        `update contracts set data = data - 'answers' where id = '${id}'`
      )
    },
  ],
  [
    'answers_cache_stale',
    'a cached answer that is not among the live ones',
    async (id) => {
      await seedMarket(id)
      await db.query(
        `update contracts
        set data = jsonb_set(data, '{answers}',
          data->'answers' || '[{"id": "gone", "index": 9}]')
        where id = '${id}'`
      )
    },
  ],
  [
    'other_answer_required',
    'anyone can add answers and there is no Other',
    (id) => seedMarket(id, { data: { addAnswersMode: 'ANYONE' } }),
  ],
  [
    'no_liquidity_providers',
    'no liquidity provisions on record',
    (id) => seedMarket(id, { liquidities: [] }),
  ],
  [
    'liquidity_weights_unsound',
    'a provision whose amount is not a number',
    (id) =>
      seedMarket(id, {
        liquidities: [{ userId: 'creator', amount: 'lots', createdTime: 0 }],
      }),
  ],
  [
    'payout_not_finite',
    'two pending amounts that are finite but sum to infinity',
    (id) =>
      seedMarket(id, {
        answers: { 0: { subsidy_pool: 1e308 }, 1: { subsidy_pool: 1e308 } },
      }),
  ],
  [
    'pool_too_deep',
    '2^51 a side, with Ṁ2 pending (a Ṁ0.24 drizzle would change neither)',
    (id) =>
      seedMarket(id, {
        probs: [0.5, 0.5],
        data: { subsidyPool: 2 },
        answers: {
          0: { pool_yes: 2 ** 51, pool_no: 2 ** 51, prob: 0.5 },
          1: { pool_yes: 2 ** 51, pool_no: 2 ** 51, prob: 0.5 },
        },
      }),
  ],
  [
    'pending_liquidity_dust',
    'Ṁ1.1e-7 pending on the market',
    (id) => seedMarket(id, { data: { subsidyPool: 1.1e-7 } }),
  ],
  [
    'answer_pending_liquidity',
    'Ṁ1.1e-7 pending on one answer',
    (id) => seedMarket(id, { answers: { 1: { subsidy_pool: 1.1e-7 } } }),
  ],
  [
    'answers_cache_malformed',
    'a cached answer id that is the number 123, beside a live "123"',
    async (id) => {
      await seedMarket(id)
      await db.query(`update answers set id = '123' where id = '${id}-0'`)
      await db.query(
        `update contracts
        set data = jsonb_set(data, '{answers,0,id}', '123'::jsonb)
        where id = '${id}'`
      )
    },
  ],
  [
    'pending_liquidity_too_large',
    '2^52 pending beside pools of Ṁ100 a side',
    (id) =>
      seedMarket(id, {
        probs: [0.5, 0.5],
        data: { subsidyPool: 2 ** 52 },
        answers: {
          0: { pool_yes: 100, pool_no: 100, prob: 0.5 },
          1: { pool_yes: 100, pool_no: 100, prob: 0.5 },
        },
      }),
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

  // Resolution pays every provider's share, however small, since #4415.
  // Before, it paid none under Ṁ0.001, and the screen refused these.
  it.each<[string, (id: string) => Promise<void>]>([
    [
      '2,000 providers each due less than Ṁ0.001',
      (id) =>
        seedMarket(id, {
          probs: [0.5, 0.5],
          answers: {
            0: { pool_yes: 0.5, pool_no: 0.5, prob: 0.5 },
            1: { pool_yes: 0.5, pool_no: 0.5, prob: 0.5 },
          },
          liquidities: range(2000).map((n) => ({
            userId: `lp${n}`,
            amount: 1,
            createdTime: n,
          })),
        }),
    ],
    [
      '20 small providers due less than Ṁ0.001 at 50/50',
      (id) =>
        seedMarket(id, {
          probs: [0.25, 0.75],
          answers: {
            0: { pool_yes: 3, pool_no: 1, prob: 0.25 },
            1: { pool_yes: 1, pool_no: 3, prob: 0.75 },
          },
          liquidities: [
            { userId: 'big', amount: 996, createdTime: 0 },
            ...range(20).map((n) => ({
              userId: `small${n}`,
              amount: 0.2,
              createdTime: n + 1,
            })),
          ],
        }),
    ],
  ])(
    'passes a market whose providers the old cutoff left unpaid (%s)',
    async (_what, seed) => {
      await seed('m1')
      const report = await dryRun('m1')
      expect(report.refusals).toEqual([])
      expect(report.status).toBe('eligible')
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
      kind: 'linked',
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
      // Kept as given: resolving them refuses the query and the slash.
      'https://manifold.markets/Someone/a-slug-here?play=true',
      'https://manifold.markets/Someone/trailing-slash/',
    ])
    expect(parseAllowlist('# nothing\n\n')).toEqual([])
  })

  it('takes a # at the start of any key, after a comma too, as a comment to the end of the line', () => {
    expect(parseAllowlist('first,#hold,second')).toEqual(['first'])
    expect(parseAllowlist('first #hold second\nthird')).toEqual([
      'first',
      'third',
    ])
    expect(parseAllowlist('a, #b c\n#d\ne,f')).toEqual(['a', 'e', 'f'])
  })

  it('converts only what is before a comment that follows a comma', async () => {
    await seedMarket('first')
    await seedMarket('second')
    const report = await runConversionWave(
      client,
      parseAllowlist('first,#hold,second'),
      {
        apply: true,
        operatorId: OPERATOR,
        announce: async () => ({ revalidationRequested: true }),
      }
    )
    expect(report.markets.map((m) => [m.contractId, m.status])).toEqual([
      ['first', 'converted'],
    ])
    expect((await mechanismOf('second')).mechanism).toBe('cpmm-multi-1')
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

  it('splits a list before reading a URL in it, and refuses a URL with a query, so a list names no market it does not list', async () => {
    const list =
      'prefix,https://manifold.markets/creator/slug-of-first?tags=one,second'
    expect(parseAllowlist(list)).toEqual([
      'prefix',
      'https://manifold.markets/creator/slug-of-first?tags=one',
      'second',
    ])
    // As the reviewer found: three markets the list could reach.
    await seedMarket('prefix')
    await seedMarket('first')
    await seedMarket('second')
    const dry = await runConversionWave(client, parseAllowlist(list), {
      apply: false,
    })
    expect(dry.markets.map((m) => [m.key, m.status, m.error ?? ''])).toEqual([
      ['prefix', 'eligible', ''],
      [
        'https://manifold.markets/creator/slug-of-first?tags=one',
        'invalid',
        'a URL with a query or a fragment: list the bare URL',
      ],
      ['second', 'eligible', ''],
    ])
    expect(dry.failed).toBe(true)
    await expect(
      runConversionWave(client, parseAllowlist(list), {
        apply: true,
        operatorId: OPERATOR,
        announce: async () => ({ revalidationRequested: true }),
      })
    ).rejects.toThrow(/Nothing converted: .*a URL with a query/)
    for (const id of ['prefix', 'first', 'second'])
      expect((await mechanismOf(id)).mechanism).toBe('cpmm-multi-1')
  })

  it("takes a URL only for a market's own page, on the site of the database it converts in", async () => {
    await seedMarket('m1')
    await seedMarket('c1', { data: { slug: 'calibration' } })
    const keys = [
      // A post with the market's slug.
      'https://manifold.markets/post/slug-of-m1',
      // Another user's path to it.
      'https://manifold.markets/someone/slug-of-m1',
      // The creator's calibration page, though a market has that slug.
      'https://manifold.markets/creator/calibration',
      // Not exactly a market's page.
      'https://manifold.markets/creator/slug-of-m1/extra',
      'https://manifold.markets/creator/slug-of-m1/',
      'https://manifold.markets/slug-of-m1',
      'https://manifold.markets/creator/slug-of-m1#comments',
      // Dev's site while converting on prod, and another site.
      'https://dev.manifold.markets/creator/slug-of-m1',
      'https://example.com/creator/slug-of-m1',
      'https://manifold.markets/creator/slug-of-m1',
    ]
    const resolved = await resolveMarketKeys(client, keys, 'PROD')
    expect(resolved.map((r) => [r.contractId, r.invalid ?? ''])).toEqual([
      [undefined, '/post/... is a page of the site, not a market'],
      [undefined, 'slug-of-m1 was created by creator, not someone'],
      [undefined, "/creator/calibration is the user's calibration page"],
      [undefined, "/creator/slug-of-m1/extra is not a market's page"],
      [undefined, "/creator/slug-of-m1/ is not a market's page"],
      [undefined, "/slug-of-m1 is not a market's page"],
      [undefined, 'a URL with a query or a fragment: list the bare URL'],
      [
        undefined,
        'dev.manifold.markets is not where PROD markets are (manifold.markets, www.manifold.markets)',
      ],
      [
        undefined,
        'example.com is not where PROD markets are (manifold.markets, www.manifold.markets)',
      ],
      ['m1', ''],
    ])
    // Dev's site is fine on dev.
    expect(
      (
        await resolveMarketKeys(
          client,
          ['https://dev.manifold.markets/creator/slug-of-m1'],
          'DEV'
        )
      )[0].contractId
    ).toBe('m1')

    // A dry run reports them; a real run converts nothing while one is listed.
    const dry = await runConversionWave(client, keys, {
      apply: false,
      environment: 'PROD',
    })
    expect(dry.counts).toMatchObject({ invalid: 9, eligible: 1 })
    expect(dry.failed).toBe(true)
    await expect(
      runConversionWave(client, keys, {
        apply: true,
        operatorId: OPERATOR,
        environment: 'PROD',
      })
    ).rejects.toThrow(/Nothing converted: https:\/\/manifold\.markets\/post/)
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
    expect((await mechanismOf('c1')).mechanism).toBe('cpmm-multi-1')
  })

  it("knows every route of the site's own that a market URL could be taken for", () => {
    const pages = path.join(__dirname, '../../../../web/pages')
    const routes = (dir: string) =>
      fs
        .readdirSync(dir)
        .map((name) => name.replace(/\.tsx?$/, ''))
        .filter((name) => !/^(_|\[|index$)/.test(name))
    expect(routes(pages).filter((r) => !SITE_ROUTES.includes(r))).toEqual([])
    expect(
      routes(path.join(pages, '[username]')).filter(
        (r) => !USER_ROUTES.includes(r)
      )
    ).toEqual([])
    // And every redirect next.config.js has.
    const config = fs.readFileSync(
      path.join(__dirname, '../../../../web/next.config.js'),
      'utf8'
    )
    const sources = [...config.matchAll(/source:\s*'([^']+)'/g)].map(
      (m) => m[1]
    )
    expect(sources.length).toBeGreaterThan(0)
    expect(sources.filter((s) => !REDIRECT_SOURCES.includes(s))).toEqual([])
  })

  it("takes no URL a redirect takes: a market with slug portfolio isn't /<user>/portfolio", async () => {
    await seedMarket('pf', {
      data: { slug: 'portfolio', creatorUsername: 'Alice' },
    })
    const url = 'https://manifold.markets/Alice/portfolio'
    expect(await resolveMarketKeys(client, [url])).toEqual([
      {
        key: url,
        contractId: undefined,
        invalid: '/Alice/portfolio redirects to another page',
      },
    ])
    // A first part a redirect takes, too, in any case: Next.js redirects
    // /Group/x as it does /group/x.
    expect(
      (await resolveMarketKeys(client, ['https://manifold.markets/group/x']))[0]
        .invalid
    ).toBe('/group/... is a page of the site, not a market')
    await seedMarket('grp', {
      data: { slug: 'owner-check', creatorUsername: 'Group' },
    })
    const mixedCase = 'https://manifold.markets/Group/owner-check'
    expect((await resolveMarketKeys(client, [mixedCase]))[0].invalid).toBe(
      '/Group/... is a page of the site, not a market'
    )
    await expect(
      runConversionWave(client, [mixedCase], {
        apply: true,
        operatorId: OPERATOR,
      })
    ).rejects.toThrow(/a page of the site/)
    expect((await mechanismOf('grp')).mechanism).toBe('cpmm-multi-1')
    expect(
      (
        await resolveMarketKeys(client, [
          'https://manifold.markets/Alice/Portfolio',
        ])
      )[0].invalid
    ).toBe('/Alice/Portfolio redirects to another page')
    await expect(
      runConversionWave(client, [url], { apply: true, operatorId: OPERATOR })
    ).rejects.toThrow(/redirects to another page/)
    expect((await mechanismOf('pf')).mechanism).toBe('cpmm-multi-1')
  })

  it('takes a URL for a slug two markets share for neither, whichever creator it names', async () => {
    // Alice's and Bob's markets both have this slug; the site would show
    // whichever it found first.
    await seedMarket('alice1', {
      data: { slug: 'shared-slug', creatorUsername: 'Alice' },
    })
    await seedMarket('bob1', {
      data: { slug: 'shared-slug', creatorUsername: 'Bob' },
    })
    const resolved = await resolveMarketKeys(client, [
      'https://manifold.markets/Bob/shared-slug',
      'https://manifold.markets/Alice/shared-slug',
    ])
    expect(resolved).toEqual([
      {
        key: 'https://manifold.markets/Bob/shared-slug',
        contractId: undefined,
        ambiguous: ['alice1', 'bob1'],
      },
      {
        key: 'https://manifold.markets/Alice/shared-slug',
        contractId: undefined,
        ambiguous: ['alice1', 'bob1'],
      },
    ])
    await expect(
      runConversionWave(client, ['https://manifold.markets/Bob/shared-slug'], {
        apply: true,
        operatorId: OPERATOR,
      })
    ).rejects.toThrow(/could be any of alice1, bob1/)
    // Only the id tells them apart.
    expect((await resolveMarketKeys(client, ['bob1']))[0].contractId).toBe(
      'bob1'
    )
  })

  it('takes a slug two markets share for neither', async () => {
    await seedMarket('m1', { data: { slug: 'shared' } })
    await seedMarket('m2', { data: { slug: 'shared' } })
    expect(
      await resolveMarketKeys(client, [
        'shared',
        'https://manifold.markets/creator/shared',
      ])
    ).toEqual([
      { key: 'shared', contractId: undefined, ambiguous: ['m1', 'm2'] },
      {
        key: 'https://manifold.markets/creator/shared',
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
        announce: async () => ({ revalidationRequested: true }),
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
      allowRestingOrders: false,
      independent: false,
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
        '--allow-resting-orders',
        '--independent',
      ])
    ).toEqual({
      apply: true,
      operatorId: 'admin1',
      files: ['a.txt', 'b.txt'],
      ids: ['x', 'y'],
      limit: 25,
      stopOnError: true,
      allowRestingOrders: true,
      independent: true,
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
    for (const localHost of ['127.0.0.1', 'localhost', '::1'])
      expect(conversionTarget({ localOnly: true, localHost })).toBe('LOCAL')
    // LOCAL_ONLY pointed at a database somewhere else is not local.
    expect(
      conversionTarget({ localOnly: true, localHost: 'db.example.supabase.co' })
    ).toBe('host db.example.supabase.co')
    expect(conversionTarget({ localOnly: true })).toBe('host undefined')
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
    // LOCAL_ONLY with SUPABASE_HOST somewhere else: not local, whatever --env says.
    [
      'host db.example.supabase.co',
      'local',
      'anyone',
      'anyone',
      /not prod, dev or a database on this machine/,
    ],
    [
      'instance abc',
      'instance abc',
      'anyone',
      'anyone',
      /not prod, dev or a database on this machine/,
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
    revalidationRequested: true,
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

  it("counts a loopback database as local only if it carries the local marker, and won't apply on one without it", async () => {
    expect(await confirmLocalTarget(client, 'LOCAL')).toBe('LOCAL')
    expect(await confirmLocalTarget(client, 'PROD')).toBe('PROD')
    await seedMarket('m1')
    await db.query(`insert into users (id) values ('${OPERATOR}')`)
    for (const comment of [null, 'default administrative connection database'])
      try {
        await markLocal(comment)
        const target = await confirmLocalTarget(client, 'LOCAL')
        expect(target).toBe(
          'a database on a loopback address without the local marker'
        )
        const { io: files, lines } = io({ 'wave.txt': 'm1' })
        await expect(
          runConversionCommand(
            client,
            ['wave.txt', '--apply', '--env', 'local', '--operator', OPERATOR],
            files
          )
        ).rejects.toThrow(/without the local marker, which is not prod/)
        expect(lines[0]).toBe(`Connected to ${target}.`)
      } finally {
        await markLocal(LOCAL_DATABASE_MARKER)
      }
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
  })

  it('writes the report even when printing fails', async () => {
    await seedMarket('m1')
    await db.query(`insert into users (id) values ('${OPERATOR}')`)
    const { io: files, written } = io({ 'wave.txt': 'm1' })
    const out = await runConversionCommand(
      client,
      [
        'wave.txt',
        '--apply',
        '--env',
        'local',
        '--operator',
        OPERATOR,
        '--out',
        'r.json',
      ],
      {
        ...files,
        print: () => {
          throw new Error('stdout is gone')
        },
      }
    )
    expect(out.exitCode).toBe(0)
    expect(JSON.parse(written[path.resolve('r.json')])).toMatchObject({
      counts: { converted: 1 },
    })
  })

  it("converts nothing when the report can't be written where it is told", async () => {
    await seedMarket('m1')
    await db.query(`insert into users (id) values ('${OPERATOR}')`)
    const missing = path.join(
      os.tmpdir(),
      `no-such-dir-${Date.now()}`,
      'r.json'
    )
    const { io: files } = io({ 'wave.txt': 'm1' })
    await expect(
      runConversionCommand(
        client,
        [
          'wave.txt',
          '--apply',
          '--env',
          'local',
          '--operator',
          OPERATOR,
          '--out',
          missing,
        ],
        // The real file system, whose missing directory refuses the write.
        { ...files, writeFile: (file, text) => fs.writeFileSync(file, text) }
      )
    ).rejects.toThrow(/ENOENT/)
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
    expect(await rows('select 1 from audit_events')).toEqual([])
  })

  it('leaves a report saying so when it stops before converting anything', async () => {
    await seedMarket('m1')
    await db.query(`insert into users (id) values ('${OPERATOR}')`)
    const { io: files, written } = io({ 'wave.txt': 'm1\nnope' })
    await expect(
      runConversionCommand(
        client,
        [
          'wave.txt',
          '--apply',
          '--env',
          'local',
          '--operator',
          OPERATOR,
          '--out',
          'r.json',
        ],
        files
      )
    ).rejects.toThrow(/nope names no market/)
    expect(JSON.parse(written[path.resolve('r.json')]).status).toMatch(
      /^stopped before converting anything: Nothing converted: nope names no market/
    )
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
  })

  it('prints its usage without stopping when the printer fails', async () => {
    const { io: files } = io({})
    expect(
      await runConversionCommand(client, [], {
        ...files,
        print: () => {
          throw new Error('stdout is gone')
        },
      })
    ).toEqual({ exitCode: 1 })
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
    revalidationRequested: true,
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
  // A key naming no market stops a real run (see below).
  const APPLY_LIST = LIST.filter((key) => key !== 'missing')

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
      // A key named no market.
      failed: true,
      stoppedOnError: false,
      counts: {
        converted: 0,
        eligible: 2,
        already_converted: 1,
        refused: 2,
        busy: 0,
        not_found: 1,
        ambiguous: 0,
        invalid: 0,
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
    const report = await runConversionWave(client, APPLY_LIST, {
      apply: true,
      operatorId: OPERATOR,
      announce,
    })
    expect(report.counts).toEqual({
      converted: 2,
      eligible: 0,
      already_converted: 1,
      refused: 2,
      busy: 0,
      not_found: 0,
      ambiguous: 0,
      invalid: 0,
      error: 0,
    })
    expect(report.failed).toBe(false)
    for (const id of ['good1', 'good2', 'done'])
      expect((await mechanismOf(id)).mechanism).toBe('cpmm-multi-2')
    for (const id of ['orders', 'closed'])
      expect((await mechanismOf(id)).mechanism).toBe('cpmm-multi-1')
    // One transaction a market that is there.
    expect(
      statements.filter((s) => s === 'begin isolation level read committed')
    ).toHaveLength(5)
    expect(
      await rows('select contract_id from audit_events order by id')
    ).toEqual([{ contract_id: 'good1' }, { contract_id: 'good2' }])
    // Open pages and the page cache are told about the converted ones only.
    expect(announce.mock.calls.map(([r]) => r.contractId)).toEqual([
      'good1',
      'good2',
    ])
    expect(report.markets[0].announcement).toEqual({
      revalidationRequested: true,
    })

    // The same list again converts nothing more.
    announce.mockClear()
    const again = await runConversionWave(client, APPLY_LIST, {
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
    const report = await runConversionWave(client, APPLY_LIST, {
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
    const report = await runConversionWave(client, APPLY_LIST, {
      apply: true,
      operatorId: OPERATOR,
      stopOnError: true,
      announce,
    })
    expect(report).toMatchObject({
      processed: 1,
      listed: 5,
      stoppedOnError: true,
      failed: true,
    })
    expect((await mechanismOf('good2')).mechanism).toBe('cpmm-multi-1')
  })

  it('reports a market converted, with its audit event, whatever goes wrong printing it or telling pages', async () => {
    // An answer with no text, as answers.text allows.
    await seedMarket('untitled', { answers: { 1: { text: null } } })
    await seedMarket('good1')
    const lines: string[] = []
    const report = await runConversionWave(client, ['untitled', 'good1'], {
      apply: true,
      operatorId: OPERATOR,
      print: (line) => lines.push(line),
      announce: async () => {
        throw new Error('the page cache is down')
      },
    })
    expect(report.counts).toMatchObject({ converted: 2, error: 0 })
    expect(report.failed).toBe(false)
    for (const market of report.markets) {
      expect(market.status).toBe('converted')
      expect(market.auditEventId).toEqual(expect.any(Number))
      expect(market.announcement).toEqual({
        revalidationRequested: false,
        error: 'the page cache is down',
      })
    }
    expect(lines.join('\n')).toMatch(/0 {2}Answer 0 \(untitled-0\)/)
    expect(lines.join('\n')).toMatch(/ {2}\(untitled-1\)/)
    expect(lines.join('\n')).toMatch(/page cache NOT asked to refresh/)
    expect((await mechanismOf('good1')).mechanism).toBe('cpmm-multi-2')
  })

  it('tries a busy market again, and reports it busy if it stays so, without calling the run failed', async () => {
    await seedMarket('m1')
    await seedMarket('m2')
    // m1's answers are held once, then free; m2's every time.
    failNext = {
      pattern: /from answers\s+where contract_id = 'm1'/,
      code: '55P03',
    }
    const stub = client as unknown as {
      manyOrNone: (sql: string, params?: unknown) => Promise<unknown[]>
    }
    const original = stub.manyOrNone
    stub.manyOrNone = async (sql, params) => {
      const text = params === undefined ? sql : pgp.as.format(sql, params)
      if (/from answers\s+where contract_id = 'm2'[\s\S]*nowait/.test(text))
        throw Object.assign(new Error('could not obtain lock on row'), {
          code: '55P03',
        })
      return original(sql, params)
    }
    try {
      const report = await runConversionWave(client, ['m1', 'm2'], {
        apply: true,
        operatorId: OPERATOR,
        busyRetryDelaysMs: [0, 0],
        announce: async () => ({ revalidationRequested: true }),
      })
      expect(
        report.markets.map((m) => [m.contractId, m.status, m.busyRetries])
      ).toEqual([
        ['m1', 'converted', 1],
        ['m2', 'busy', 2],
      ])
      expect(report.counts).toMatchObject({ converted: 1, busy: 1 })
      expect(report.failed).toBe(false)
    } finally {
      stub.manyOrNone = original
    }
    expect((await mechanismOf('m2')).mechanism).toBe('cpmm-multi-1')
  })

  it('converts nothing for real while a key names no market, and calls the run failed', async () => {
    await seedWave()
    await expect(
      runConversionWave(client, LIST, {
        apply: true,
        operatorId: OPERATOR,
        announce,
      })
    ).rejects.toThrow(/Nothing converted: missing names no market/)
    expect((await mechanismOf('good1')).mechanism).toBe('cpmm-multi-1')
    const dry = await runConversionWave(client, ['missing'], { apply: false })
    expect(dry).toMatchObject({ failed: true, counts: { not_found: 1 } })
  })

  it('makes and returns the whole report when printing fails after a commit, separators and all', async () => {
    await seedMarket('good1')
    await seedMarket('good2')
    let converted = 0
    const report = await runConversionWave(client, ['good1', 'good2'], {
      apply: true,
      operatorId: OPERATOR,
      announce: async () => {
        converted++
        return { revalidationRequested: true }
      },
      // The printer fails on the blank line after a commit, and on everything
      // after that.
      print: (line) => {
        if (converted > 0 && line === '') throw new Error('stdout is gone')
        if (converted > 0) throw new Error('stdout is gone')
      },
    })
    expect(report.markets.map((m) => [m.contractId, m.status])).toEqual([
      ['good1', 'converted'],
      ['good2', 'converted'],
    ])
    expect(report.printFailures).toBeGreaterThan(0)
    expect((await mechanismOf('good2')).mechanism).toBe('cpmm-multi-2')
  })

  it('takes only the first markets of the list when given a limit', async () => {
    await seedWave()
    const report = await runConversionWave(client, APPLY_LIST, {
      apply: true,
      operatorId: OPERATOR,
      limit: 2,
      announce,
    })
    expect(report).toMatchObject({ listed: 5, processed: 2 })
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
      /cpmm-multi-1 MULTIPLE_CHOICE MANA, 3 answers, adding answers: DISABLED, 7 traders, total liquidity 1000\.00, 1 liquidity provisions, resting orders 0/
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
      expect(await announceConversion(report)).toEqual({
        revalidationRequested: true,
      })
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
        revalidationRequested: false,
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
        expect(await announceConversion(report)).toEqual({
          revalidationRequested: false,
        })
      }
      expect(broadcastUpdatedContract).not.toHaveBeenCalled()
      expect(revalidate).not.toHaveBeenCalled()
    } finally {
      revalidate.mockRestore()
    }
  })
})

// backend/scripts/convert-mc-to-cpmm-multi-2-eligible.sql, run on the same
// rows as the screens: it must list every market a dry run would convert.
// Wave 2. A limit order as the site stores one: the whole bet in data, and the
// columns its index reads.
const limitOrder = (
  contractId: string,
  betId: string,
  o: {
    answer: number
    outcome: 'YES' | 'NO'
    limitProb: number
    orderAmount: number
    userId: string
    createdTime: number
  }
) => {
  const bet: LimitBet = {
    id: betId,
    userId: o.userId,
    contractId,
    answerId: `${contractId}-${o.answer}`,
    createdTime: o.createdTime,
    amount: 0,
    loanAmount: 0,
    outcome: o.outcome,
    shares: 0,
    probBefore: 0.5,
    probAfter: 0.5,
    fees: noFees,
    isRedemption: false,
    orderAmount: o.orderAmount,
    limitProb: o.limitProb,
    isFilled: false,
    isCancelled: false,
    fills: [],
  }
  return db.query(
    pgp.as.format(
      `insert into contract_bets
        (bet_id, contract_id, user_id, answer_id, data, created_time,
          is_filled, is_cancelled, is_redemption)
      values ($1, $2, $3, $4, $5, millis_to_ts($6), false, false, false)`,
      [betId, contractId, o.userId, bet.answerId, bet, o.createdTime]
    )
  )
}

// What a trade reads: the market, its answers and its resting orders, as
// the rows hold them now.
const tradingState = async (id: string) => {
  const [{ data }] = await rows<{ data: MultiContract }>(
    `select data from contracts where id = '${id}'`
  )
  const answers = (
    await rows<Row<'answers'>>(
      `select * from answers where contract_id = '${id}' order by index`
    )
  ).map(convertAnswer)
  const unfilledBets = (
    await rows<{ data: LimitBet }>(
      `select data from contract_bets
      where contract_id = '${id}' and is_filled = false and is_cancelled = false
      order by created_time, bet_id`
    )
  ).map((r) => r.data)
  return { contract: { ...data, answers }, answers, unfilledBets }
}
type TradingState = Awaited<ReturnType<typeof tradingState>>

// Makers' balances: one of them can pay for only Ṁ5 of the Ṁ200 order.
const MAKER_BALANCES = {
  'maker-a': 1000,
  broke: 5,
  'maker-b': 1000,
  'maker-c': 1000,
  'maker-d': 1000,
}

// Trades that fill the orders seedWave2Market places, through the code
// place-bet and sell-shares run for a market whose answers sum to one, at a
// fixed clock (the bet's and each fill's time).
const TRADES: [string, (s: TradingState) => unknown, string[]][] = [
  [
    'a Ṁ150 NO buy on answer 0, filling its YES orders directly',
    (s) =>
      getNewMultiCpmmBetInfo(
        s.contract,
        s.answers,
        s.answers[0],
        'NO',
        150,
        undefined,
        s.unfilledBets,
        MAKER_BALANCES
      ),
    ['broke-a0', 'yes-a0'],
  ],
  [
    "a Ṁ200 YES buy on answer 1, filling answer 1's NO order and, by its arbitrage, the YES orders on answers 0 and 2",
    (s) =>
      getNewMultiCpmmBetInfo(
        s.contract,
        s.answers,
        s.answers[1],
        'YES',
        200,
        undefined,
        s.unfilledBets,
        MAKER_BALANCES
      ),
    ['broke-a0', 'no-a1', 'yes-a0', 'yes-a2'],
  ],
  [
    'a sale of 150 YES shares of answer 1, filling its YES order',
    (s) =>
      getCpmmMultiSellBetInfo(
        s.contract,
        s.answers,
        s.answers[1],
        150,
        'YES',
        undefined,
        s.unfilledBets,
        MAKER_BALANCES,
        0
      ),
    ['yes-a1'],
  ],
]

const seedWave2Market = async (id: string) => {
  await seedMarket(id, { data: { collectedFees: noFees } })
  const t = NOW - 5 * DAY
  await limitOrder(id, 'yes-a0', {
    answer: 0,
    outcome: 'YES',
    limitProb: 0.4,
    orderAmount: 100,
    userId: 'maker-a',
    createdTime: t,
  })
  await limitOrder(id, 'broke-a0', {
    answer: 0,
    outcome: 'YES',
    limitProb: 0.45,
    orderAmount: 200,
    userId: 'broke',
    createdTime: t + 1,
  })
  await limitOrder(id, 'no-a1', {
    answer: 1,
    outcome: 'NO',
    limitProb: 0.4,
    orderAmount: 80,
    userId: 'maker-b',
    createdTime: t + 2,
  })
  await limitOrder(id, 'yes-a1', {
    answer: 1,
    outcome: 'YES',
    limitProb: 0.25,
    orderAmount: 60,
    userId: 'maker-c',
    createdTime: t + 3,
  })
  await limitOrder(id, 'yes-a2', {
    answer: 2,
    outcome: 'YES',
    limitProb: 0.15,
    orderAmount: 50,
    userId: 'maker-d',
    createdTime: t + 4,
  })
}

// Every trade's result, at a fixed clock.
const tradeAll = (s: TradingState) => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(NOW)
  try {
    return TRADES.map(([, trade]) => trade(s))
  } finally {
    now.mockRestore()
  }
}

type Maker = { bet: { id: string }; amount: number; shares: number }
type FillResult = {
  makers: Maker[]
  ordersToCancel: { id: string }[]
  // The arbitrage's legs on the other answers, each with its own makers.
  otherBetResults?: { makers: Maker[] }[]
}
// The orders a result filled, on the answer traded and on the others, by id.
const makerIds = (result: unknown) => {
  const r = result as FillResult
  return [
    ...new Set(
      [...r.makers, ...(r.otherBetResults ?? []).flatMap((o) => o.makers)].map(
        (m) => m.bet.id
      )
    ),
  ].sort()
}

const withResting = (id: string) =>
  convertMarketToCpmmMulti2(client, id, {
    apply: true,
    operatorId: OPERATOR,
    allowRestingOrders: true,
  })

describe('wave 2: a market with resting limit orders', () => {
  it('is refused without --allow-resting-orders, and converts with it, its orders untouched', async () => {
    await seedWave2Market('m1')
    const ordersBefore = await rows(
      `select * from contract_bets where contract_id = 'm1' order by bet_id`
    )
    const refused = await apply('m1')
    expect(refused.status).toBe('refused')
    expect(refused.refusals.map((r) => r.code)).toEqual(['resting_orders'])

    const dry = await convertMarketToCpmmMulti2(client, 'm1', {
      apply: false,
      allowRestingOrders: true,
    })
    expect(dry.status).toBe('eligible')
    expect(dry.market).toMatchObject({ restingOrders: 5 })

    const report = await withResting('m1')
    expect(report.status).toBe('converted')
    expect(report.conservation?.conserved).toBe(true)
    expect(await mechanismOf('m1')).toEqual({
      mechanism: 'cpmm-multi-2',
      data_mechanism: 'cpmm-multi-2',
    })
    const [audit] = (await stored('m1')).audits
    expect(audit.data).toMatchObject({
      restingOrders: 5,
      allowRestingOrders: true,
    })
    expect(
      await rows(
        `select * from contract_bets where contract_id = 'm1' order by bet_id`
      )
    ).toEqual(ordersBefore)
    expect(
      statements.filter((s) => /^\s*(update|insert|delete)/i.test(s))
    ).toEqual([
      expect.stringMatching(/^\s*update contracts/i),
      expect.stringMatching(/^\s*insert into audit_events/i),
    ])
  })

  it('records on a wave 1 conversion that resting orders were not allowed', async () => {
    await seedMarket('m1')
    await apply('m1')
    const [audit] = (await stored('m1')).audits
    expect(audit.data).toMatchObject({
      restingOrders: 0,
      allowRestingOrders: false,
    })
  })

  it('fills every order placed before the conversion exactly as cpmm-multi-1 would have', async () => {
    await seedWave2Market('m1')
    const before = await tradingState('m1')
    expect(before.contract.mechanism).toBe('cpmm-multi-1')
    const asCpmmMulti1 = tradeAll(before)

    expect((await withResting('m1')).status).toBe('converted')
    const after = await tradingState('m1')
    expect(after.contract.mechanism).toBe('cpmm-multi-2')
    expect(after.answers).toEqual(before.answers)
    expect(after.unfilledBets).toEqual(before.unfilledBets)
    const asCpmmMulti2 = tradeAll(after)

    for (const [n, [what, , filled]] of TRADES.entries()) {
      // The trade fills the orders it is meant to: none of this is vacuous.
      expect([what, makerIds(asCpmmMulti2[n])]).toEqual([what, filled])
      // And every amount, share, fill, pool, cancelled order and leg on
      // another answer is what cpmm-multi-1 gives, to the bit.
      expect([what, asCpmmMulti2[n]]).toEqual([what, asCpmmMulti1[n]])
    }
  })

  it('fills each order at its limit, and the maker who can pay Ṁ5 for Ṁ5, then cancels their order', async () => {
    await seedWave2Market('m1')
    await withResting('m1')
    const [noBuy] = tradeAll(await tradingState('m1')) as FillResult[]
    const byId = (id: string) => noBuy.makers.filter((m) => m.bet.id === id)
    for (const [id, limitProb] of [
      ['yes-a0', 0.4],
      ['broke-a0', 0.45],
    ] as const)
      for (const m of byId(id))
        expect(Math.abs(m.amount / m.shares - limitProb)).toBeLessThan(1e-9)
    expect(
      Math.abs(sum(byId('broke-a0').map((m) => m.amount)) - 5)
    ).toBeLessThan(1e-9)
    expect(noBuy.ordersToCancel.map((o) => o.id)).toEqual(['broke-a0'])
  })

  it('leaves out an order cancelled after the conversion, as cpmm-multi-1 would have', async () => {
    await seedWave2Market('m1')
    const before = await tradingState('m1')
    await withResting('m1')
    // As cancel-bet and the expiry job write it.
    await db.query(
      `update contract_bets
      set is_cancelled = true, data = data || '{"isCancelled": true}'
      where bet_id = 'yes-a0'`
    )
    const after = await tradingState('m1')
    expect(after.unfilledBets.map((b) => b.id)).not.toContain('yes-a0')
    const [asCpmmMulti2] = tradeAll(after)
    const [asCpmmMulti1] = tradeAll({
      ...before,
      unfilledBets: before.unfilledBets.filter((b) => b.id !== 'yes-a0'),
    })
    expect(makerIds(asCpmmMulti2)).toEqual(['broke-a0'])
    expect(asCpmmMulti2).toEqual(asCpmmMulti1)
  })

  it('is taken by a run with the option, which the report and its first line say', async () => {
    await seedWave2Market('m1')
    await seedMarket('m2')
    const lines: string[] = []
    const report = await runConversionWave(client, ['m1', 'm2'], {
      apply: true,
      operatorId: OPERATOR,
      allowRestingOrders: true,
      print: (line) => lines.push(line),
      announce: async () => ({ revalidationRequested: true }),
    })
    expect(report.allowRestingOrders).toBe(true)
    expect(report.counts.converted).toBe(2)
    expect(report.refusalCounts).toEqual({})
    expect(lines[0]).toMatch(/markets with resting limit orders too/)
    expect(lines.join('\n')).toMatch(/\(resting limit orders allowed\)/)
  })

  it('is refused by a run without it, as in wave 1', async () => {
    await seedWave2Market('m1')
    const report = await runConversionWave(client, ['m1'], {
      apply: true,
      operatorId: OPERATOR,
      announce: async () => ({ revalidationRequested: true }),
    })
    expect(report.allowRestingOrders).toBe(false)
    expect(report.refusalCounts).toEqual({ resting_orders: 1 })
    expect((await mechanismOf('m1')).mechanism).toBe('cpmm-multi-1')
  })

  it('is taken by the script given --allow-resting-orders', async () => {
    await seedWave2Market('m1')
    const files: { [name: string]: string } = {}
    const { exitCode, report } = await runConversionCommand(
      client,
      ['--ids', 'm1', '--allow-resting-orders', '--out', 'r.json'],
      {
        target: 'LOCAL',
        readFile: (name) => files[name],
        writeFile: (name, text) => {
          files[name] = text
        },
        print: () => undefined,
        announce: async () => ({ revalidationRequested: true }),
      }
    )
    expect(exitCode).toBe(0)
    expect(report?.allowRestingOrders).toBe(true)
    expect(report?.counts.eligible).toBe(1)
  })
})

describe('the eligibility query', () => {
  const eligibilitySql = () =>
    fs
      .readFileSync(
        path.join(
          __dirname,
          '../../../scripts/convert-mc-to-cpmm-multi-2-eligible.sql'
        ),
        'utf8'
      )
      .replace(/;\s*$/, '')
  const listed = async () =>
    (await rows<{ id: string }>(eligibilitySql())).map((r) => r.id).sort()

  // Refusals only the script makes: the query may list these markets.
  const SCRIPT_ONLY: ConversionRefusalCode[] = [
    'liquidity_weights_unsound',
    'payout_not_finite',
    'providers_underpaid',
    'liquidity_add_unsound',
  ]

  it('lists the markets the screens pass, and only those but for what only the script checks', async () => {
    await seedMarket('good1')
    await seedMarket('good2', { probs: [0.7, 0.2, 0.1] })
    await seedMarket('good3', {
      data: { addAnswersMode: 'ANYONE' },
      answers: { 2: { is_other: true } },
    })
    // A p a hair off 0.5 in decimals, which is 0.5 as a double, as the app
    // reads it; and an empty addAnswersMode, which answer creation reads as
    // disabled, with no Other.
    await seedMarket('good4', { answers: { 1: { p: '0.50000000000000001' } } })
    await seedMarket('good5', { data: { addAnswersMode: '' } })
    // More answers than wave 1 took.
    await seedMarket('good6', {
      probs: [0.5, ...range(119).map(() => 0.5 / 119)],
    })
    // Probabilities whose sum misses 1 by 2e-400 in decimals, which a double
    // can't hold: the query must still run, and list it.
    await seedMarket('good7', {
      probs: [0.000001, 0.5, 0.499999],
      answers: {
        0: { pool_yes: 999999, pool_no: 1, prob: '-1e-400' },
        1: { pool_yes: 1, pool_no: `1.${'0'.repeat(399)}9`, prob: 0.5 },
        2: { pool_yes: 500001, pool_no: 499999, prob: 0.499999 },
      },
    })
    for (const [n, [, , seed]] of REFUSED_ROWS.entries()) await seed(`r${n}`)

    const eligible: string[] = []
    const scriptOnly: string[] = []
    for (const id of [
      'good1',
      'good2',
      'good3',
      'good4',
      'good5',
      'good6',
      'good7',
      ...REFUSED_ROWS.map((_, n) => `r${n}`),
    ]) {
      const report = await dryRun(id)
      if (report.status === 'eligible') eligible.push(id)
      else if (
        report.refusals.length > 0 &&
        report.refusals.every((r) => SCRIPT_ONLY.includes(r.code))
      )
        scriptOnly.push(id)
    }
    expect(eligible.sort()).toEqual([
      'good1',
      'good2',
      'good3',
      'good4',
      'good5',
      'good6',
      'good7',
    ])
    const sqlIds = await listed()
    expect(sqlIds).toEqual(expect.arrayContaining(eligible))
    expect(sqlIds.filter((id) => !eligible.includes(id)).sort()).toEqual(
      scriptOnly.sort()
    )
  })

  it('lists markets with resting limit orders, and how many, only with with_resting_orders on', async () => {
    await seedMarket('quiet')
    await seedWave2Market('orders')
    await seedMarket('filled-only')
    await order('filled-only', 'done', { filled: true })
    const wave2Sql = () => {
      const sql = eligibilitySql()
      const on = sql.replace(/false(\s+as with_resting_orders)/, 'true$1')
      expect(on).not.toEqual(sql)
      return on
    }
    expect(await listed()).toEqual(['filled-only', 'quiet'])
    const wave2 = await rows<{ id: string; resting_orders: number }>(wave2Sql())
    expect(
      Object.fromEntries(wave2.map((r) => [r.id, Number(r.resting_orders)]))
    ).toEqual({ quiet: 0, orders: 5, 'filled-only': 0 })
    // And the screens take the same markets with the option.
    for (const id of ['quiet', 'orders', 'filled-only'])
      expect(
        (
          await convertMarketToCpmmMulti2(client, id, {
            apply: false,
            allowRestingOrders: true,
          })
        ).status
      ).toBe('eligible')
    expect((await dryRun('orders')).status).toBe('refused')
  })

  it('lists a market whose answers hold pending too small for a double, which reads it as 0', async () => {
    await seedMarket('tiny')
    await db.query(
      `update answers set subsidy_pool = 1e-400 where id = 'tiny-1'`
    )
    await db.query(
      `update answers set subsidy_pool = -1e-400 where id = 'tiny-2'`
    )
    expect((await dryRun('tiny')).status).toBe('eligible')
    expect(await listed()).toEqual(['tiny'])
  })

  it("lists a market at the screens' exact bounds, which exact decimals put a hair outside", async () => {
    // 999999.00000000001 is 999999 as a double: the screens price the
    // answer at exactly 1e-6, the query just under it.
    await seedMarket('edge', { probs: [0.000001, 0.5, 0.499999] })
    await db.query(
      `update answers set pool_yes = 999999.00000000001, pool_no = 1, prob = 0.000001
      where id = 'edge-0'`
    )
    expect(
      (
        await rows<{ p: string }>(
          `select (pool_no / (pool_yes + pool_no))::text as p from answers where id = 'edge-0'`
        )
      )[0].p
    ).toMatch(/^0\.0000009999999/)
    expect((await dryRun('edge')).status).toBe('eligible')
    expect(await listed()).toEqual(['edge'])
  })
})

// Wave 3: markets whose answers don't sum to one, converted with
// --independent.
const independent = (id: string, apply = true) =>
  convertMarketToCpmmMulti2(client, id, {
    apply,
    ...(apply ? { operatorId: OPERATOR } : {}),
    independent: true,
  })

// An independent market as many are found: one answer resolved NO, one with
// pending liquidity of its own, some pending on the market, an answer under
// 1%, and two providers, of the ante and of a subsidy to one answer. Answers
// given in the seed replace these by index.
const seedIndependentMarket = (id: string, seed: Seed = {}) =>
  seedMarket(id, {
    probs: [0.6, 0.3, 0.005, 0.4],
    liquidities: [
      {
        userId: 'creator',
        amount: 1000,
        isAnte: true,
        createdTime: NOW - 60 * DAY,
      },
      {
        userId: 'lp1',
        amount: 50,
        answerId: `${id}-1`,
        createdTime: NOW - 10 * DAY,
      },
    ],
    ...seed,
    independent: true,
    data: { subsidyPool: 7, collectedFees: noFees, ...seed.data },
    answers: {
      1: { subsidy_pool: 12.5 },
      3: { resolution: 'NO', resolution_time: '2026-11-01', prob: 0 },
      ...seed.answers,
    },
  })

// Each screen a run with --independent makes, on rows in the database.
const INDEPENDENT_REFUSED_ROWS: [
  ConversionRefusalCode,
  string,
  (id: string) => Promise<unknown>
][] = [
  ['sums_to_one', 'a market whose answers sum to one', (id) => seedMarket(id)],
  [
    'special_liquidity',
    'liquidity added per answer',
    (id) =>
      seedIndependentMarket(id, { data: { specialLiquidityPerAnswer: 100 } }),
  ],
  [
    'other_answer_present',
    'an Other answer',
    (id) =>
      seedIndependentMarket(id, {
        data: { addAnswersMode: 'ANYONE' },
        answers: { 2: { is_other: true } },
      }),
  ],
  [
    'no_open_answer',
    'every answer resolved',
    (id) =>
      seedMarket(id, {
        probs: [0.6, 0.3],
        independent: true,
        answers: {
          0: { resolution: 'YES', resolution_time: '2026-11-01', prob: 1 },
          1: { resolution: 'NO', resolution_time: '2026-11-01', prob: 0 },
        },
      }),
  ],
  [
    'too_few_answers',
    'one answer',
    (id) => seedMarket(id, { probs: [0.5], independent: true }),
  ],
  [
    'pool_not_positive',
    'an open answer with an empty pool side',
    (id) => seedIndependentMarket(id, { answers: { 0: { pool_no: 0 } } }),
  ],
  [
    'pool_not_positive',
    'a resolved answer with no pool on record',
    (id) =>
      seedIndependentMarket(id, {
        answers: {
          3: {
            resolution: 'NO',
            resolution_time: '2026-11-01',
            prob: 0,
            pool_yes: null,
          },
        },
      }),
  ],
  [
    'pool_not_positive',
    'a resolved answer whose pool is empty',
    (id) =>
      seedIndependentMarket(id, {
        answers: {
          3: {
            resolution: 'NO',
            resolution_time: '2026-11-01',
            prob: 0,
            pool_yes: 0,
            pool_no: 0,
          },
        },
      }),
  ],
  [
    'pool_not_positive',
    'an open answer with a side of 1e-301',
    (id) => seedIndependentMarket(id, { answers: { 0: { pool_no: 1e-301 } } }),
  ],
  // Its stored probability isn't checked, so only the floor refuses it.
  [
    'pool_not_positive',
    'a resolved answer with a side of 1e-301',
    (id) =>
      seedIndependentMarket(id, {
        answers: {
          3: {
            resolution: 'NO',
            resolution_time: '2026-11-01',
            prob: 0,
            pool_yes: 1e-301,
          },
        },
      }),
  ],
  [
    'pool_too_deep',
    'an open answer 2^25 a side',
    (id) =>
      seedIndependentMarket(id, {
        answers: { 0: { pool_yes: 2 ** 25, pool_no: 2 ** 25, prob: 0.5 } },
      }),
  ],
  [
    'pool_too_deep',
    'a resolved answer 2e9 a side',
    (id) =>
      seedIndependentMarket(id, {
        answers: {
          3: {
            resolution: 'NO',
            resolution_time: '2026-11-01',
            prob: 0,
            pool_yes: 2e9,
            pool_no: 2e9,
          },
        },
      }),
  ],
  [
    'answer_resolution_inconsistent',
    'a resolution with no resolution time',
    (id) =>
      seedIndependentMarket(id, {
        answers: { 3: { resolution: 'NO', prob: 0 } },
      }),
  ],
  [
    'answer_resolution_inconsistent',
    'a resolution time with no resolution',
    (id) =>
      seedIndependentMarket(id, {
        answers: { 0: { resolution_time: '2026-11-01' } },
      }),
  ],
  [
    'answer_resolution_inconsistent',
    'a resolution that is the empty string',
    (id) =>
      seedIndependentMarket(id, {
        answers: { 3: { resolution: '', resolution_time: '2026-11-01' } },
      }),
  ],
  [
    'sums_to_one_not_boolean',
    'shouldAnswersSumToOne held as the string "false"',
    (id) =>
      seedIndependentMarket(id, { data: { shouldAnswersSumToOne: 'false' } }),
  ],
  [
    'deleted',
    'data.deleted held as the string "false"',
    (id) => seedIndependentMarket(id, { data: { deleted: 'false' } }),
  ],
  [
    'stored_prob_out_of_range',
    'an open answer stored at -5e-7',
    (id) =>
      seedIndependentMarket(id, {
        answers: { 0: { pool_yes: 1e7, pool_no: 1, prob: -5e-7 } },
      }),
  ],
  [
    'answer_resolution_inconsistent',
    'an open answer with a resolution time at the epoch',
    (id) =>
      seedIndependentMarket(id, {
        answers: { 0: { resolution_time: '1970-01-01T00:00:00Z' } },
      }),
  ],
  [
    'answer_resolution_inconsistent',
    "an answer resolved at Postgres's 'infinity'",
    (id) =>
      seedIndependentMarket(id, {
        answers: {
          3: { resolution: 'NO', resolution_time: 'infinity', prob: 0 },
        },
      }),
  ],
  [
    'answer_resolution_inconsistent',
    "an answer resolved past JavaScript's date range",
    (id) =>
      seedIndependentMarket(id, {
        answers: {
          3: {
            resolution: 'NO',
            resolution_time: '280000-01-01 00:00:00+00',
            prob: 0,
          },
        },
      }),
  ],
  [
    'answer_resolution_inconsistent',
    'an answer resolved at the epoch',
    (id) =>
      seedIndependentMarket(id, {
        answers: {
          3: {
            resolution: 'NO',
            resolution_time: '1970-01-01T00:00:00Z',
            prob: 0,
          },
        },
      }),
  ],
  // A cast of it to a double would fail the eligibility query.
  [
    'answer_p_not_half',
    'an answer at p 1e-400',
    (id) => seedIndependentMarket(id, { answers: { 0: { p: '1e-400' } } }),
  ],
  [
    'pending_liquidity_too_large',
    '2e7 pending on an open answer',
    (id) =>
      seedIndependentMarket(id, { answers: { 1: { subsidy_pool: 2e7 } } }),
  ],
  [
    'pending_liquidity_too_large',
    '2e7 pending on the market',
    (id) => seedIndependentMarket(id, { data: { subsidyPool: 2e7 } }),
  ],
  [
    'subsidy_not_finite',
    'negative pending on an answer',
    (id) => seedIndependentMarket(id, { answers: { 2: { subsidy_pool: -1 } } }),
  ],
  [
    'subsidy_not_finite',
    'negative pending on the market',
    (id) => seedIndependentMarket(id, { data: { subsidyPool: -1 } }),
  ],
  [
    'subsidy_pool_missing',
    'a market whose data has no subsidyPool',
    async (id) => {
      await seedIndependentMarket(id)
      await db.query(
        `update contracts set data = data - 'subsidyPool' where id = '${id}'`
      )
    },
  ],
  [
    'answer_p_not_half',
    'an answer with p = 0.7',
    (id) => seedIndependentMarket(id, { answers: { 0: { p: 0.7 } } }),
  ],
  [
    'stored_prob_mismatch',
    "an open answer whose stored probability isn't its pool's",
    (id) => seedIndependentMarket(id, { answers: { 0: { prob: 0.55 } } }),
  ],
  [
    'answer_balance_missing',
    'an answer whose total_liquidity is null',
    (id) =>
      seedIndependentMarket(id, { answers: { 2: { total_liquidity: null } } }),
  ],
  [
    'answers_cache_stale',
    'a cached answer that is not among the live ones',
    async (id) => {
      await seedIndependentMarket(id)
      await db.query(
        `update contracts
        set data = jsonb_set(data, '{answers}',
          data->'answers' || '[{"id": "gone", "index": 9}]')
        where id = '${id}'`
      )
    },
  ],
  [
    'closed',
    'a closed market',
    (id) => seedIndependentMarket(id, { data: { closeTime: NOW - DAY } }),
  ],
  [
    'has_sweepstakes_twin',
    'a mana market with a sweepstakes twin',
    (id) =>
      seedIndependentMarket(id, { data: { siblingContractId: `${id}-cash` } }),
  ],
]

describe('wave 3: a market whose answers do not sum to one', () => {
  it('is refused by a default run, and converts with --independent, every row as it was but the mechanism', async () => {
    await seedIndependentMarket('m1')
    await order('m1', 'resting')
    const before = await stored('m1')
    const ordersBefore = await rows(
      `select * from contract_bets order by bet_id`
    )

    const linked = await apply('m1')
    expect(linked).toMatchObject({ status: 'refused', kind: 'linked' })
    expect(linked.refusals.map((r) => r.code)).toContain('not_sum_to_one')
    expect(await stored('m1')).toEqual(before)

    statements = []
    const report = await independent('m1')
    expect(report).toMatchObject({
      status: 'converted',
      kind: 'independent',
      refusals: [],
      conservation: { conserved: true, differences: [] },
      mechanismAfter: 'cpmm-multi-2',
    })
    expect(report.notes?.map((n) => n.code)).toEqual(['resting_orders'])
    expect(report.after).toEqual(report.before)
    expect(await mechanismOf('m1')).toEqual({
      mechanism: 'cpmm-multi-2',
      data_mechanism: 'cpmm-multi-2',
    })
    const after = await stored('m1')
    expect(after.answers).toEqual(before.answers)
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
    expect(await rows(`select * from contract_bets order by bet_id`)).toEqual(
      ordersBefore
    )
    expect(
      statements.filter((s) => /^\s*(update|insert|delete)/i.test(s))
    ).toEqual([
      expect.stringMatching(/^\s*update contracts/i),
      expect.stringMatching(/^\s*insert into audit_events/i),
    ])
    expect(after.audits).toHaveLength(1)
    expect(after.audits[0].data).toMatchObject({
      kind: 'independent',
      mechanismBefore: 'cpmm-multi-1',
      mechanismAfter: 'cpmm-multi-2',
      restingOrders: 1,
      liquidityProviders: 2,
      notes: [{ code: 'resting_orders' }],
      conservation: { conserved: true },
    })
  })

  it("reports each open answer's pools, what resolving it pays, and the pending liquidity, the same after", async () => {
    await seedIndependentMarket('m1')
    const report = await independent('m1', false)
    expect(report.status).toBe('eligible')
    const { before, after, liquidityProbes } = report
    expect(before?.kind).toBe('independent')
    expect(after).toEqual(before)
    // The resolved answer has no payouts left to make.
    expect(Object.keys(before?.payoutIfWins ?? {}).sort()).toEqual(
      ['m1-0', 'm1-1', 'm1-2'].flatMap((id) => [`${id}:NO`, `${id}:YES`])
    )
    const pool = getInitialAnswerPools([0.6, 0.3, 0.005, 0.4], 1000, false)[1]
    expect(before?.poolPayoutIfWins['m1-1:YES']).toBe(pool.YES)
    // Its own pending, and a third of the market's.
    expect(before?.payoutIfWins['m1-1:YES']).toBeCloseTo(
      pool.YES + 12.5 + 7 / 3,
      9
    )
    expect(before?.pendingSubsidy).toEqual({
      market: 7,
      answers: 12.5,
      total: 19.5,
    })
    // What the providers are paid is what they are owed.
    for (const [key, owed] of Object.entries(before?.payoutIfWins ?? {}))
      expect(before?.providersPaidIfWins[key]).toBeCloseTo(owed, 9)
    // Added to the whole market and to each answer, the cpmm-multi-2 way.
    expect(liquidityProbes?.map((p) => [p.scope, p.sound])).toEqual([
      ['whole market', true],
      ['whole market', true],
      ['whole market', true],
      ['each answer', true],
      ['each answer', true],
      ['each answer', true],
    ])
  })

  it.each(INDEPENDENT_REFUSED_ROWS)(
    'is refused and left as it was (%s: %s)',
    async (code, _what, seed) => {
      await seed('m1')
      const before = await stored('m1')
      for (const apply of [false, true]) {
        const report = await independent('m1', apply)
        expect(report.status).toBe('refused')
        expect(report.kind).toBe('independent')
        expect(report.refusals.map((r) => r.code)).toContain(code)
        expect(report.auditEventId).toBeUndefined()
        expect(await stored('m1')).toEqual(before)
      }
      expect(statements.some((s) => /^\s*(update|insert)/i.test(s))).toBe(false)
    }
  )

  it('converts a market with no liquidity provisions on record, and says so', async () => {
    await seedIndependentMarket('m1', { liquidities: [] })
    const report = await independent('m1')
    expect(report.status).toBe('converted')
    expect(report.notes?.map((n) => n.code)).toEqual(['no_liquidity_providers'])
  })

  it('converts a market none of whose open answers takes liquidity now, and says what waits', async () => {
    await seedIndependentMarket('m1', { probs: [0.995, 0.005, 0.003, 0.4] })
    const report = await independent('m1')
    expect(report.status).toBe('converted')
    expect(report.notes).toMatchObject([
      { code: 'no_answer_takes_liquidity', detail: '7 pending' },
    ])
  })

  it('reports a rerun as converted already, and writes nothing', async () => {
    await seedIndependentMarket('m1')
    expect((await independent('m1')).status).toBe('converted')
    const first = await stored('m1')
    statements = []
    expect(await independent('m1')).toMatchObject({
      status: 'already_converted',
      kind: 'independent',
      refusals: [],
    })
    expect(await stored('m1')).toEqual(first)
    expect(statements.some((s) => /^\s*(update|insert)/i.test(s))).toBe(false)
  })

  it("reports a market busy whose answers' rows another transaction holds", async () => {
    await seedIndependentMarket('m1')
    const before = await stored('m1')
    failNext = {
      pattern: /from answers[\s\S]*for update nowait/,
      code: '55P03',
    }
    expect(await independent('m1')).toMatchObject({
      status: 'busy',
      kind: 'independent',
      refusals: [],
    })
    expect(await stored('m1')).toEqual(before)
    expect(statements[statements.length - 1]).toBe('rollback')
  })

  it('pays out every resolution of every open answer the same before and after', async () => {
    await seedIndependentMarket('m1')
    const liquidities = (
      await rows<Row<'contract_liquidity'>>(
        `select * from contract_liquidity where contract_id = 'm1'`
      )
    ).map(convertLiquidity)
    // A trader on each side of every answer, the resolved one too.
    const metrics = range(4).flatMap((i) => [
      {
        userId: 'alice',
        contractId: 'm1',
        answerId: `m1-${i}`,
        totalShares: { YES: 10 + i },
        invested: 6 + i,
        totalAmountInvested: 6 + i,
        totalAmountSold: 0,
      },
      {
        userId: 'bob',
        contractId: 'm1',
        answerId: `m1-${i}`,
        totalShares: { NO: 20 - i },
        invested: 9 - i,
        totalAmountInvested: 9 - i,
        totalAmountSold: 0,
      },
    ]) as unknown as ContractMetric[]
    const resolveEach = async () => {
      const { contract } = await tradingState('m1')
      return contract.answers
        .filter((a) => !a.resolution)
        .flatMap((a) =>
          (['YES', 'NO', 'MKT', 'CANCEL'] as const).map((outcome) =>
            getPayouts(
              outcome,
              contract,
              metrics,
              liquidities,
              undefined,
              outcome === 'MKT' ? 0.37 : undefined,
              a.id
            )
          )
        )
    }
    const before = await resolveEach()
    expect((await tradingState('m1')).contract.mechanism).toBe('cpmm-multi-1')
    expect((await independent('m1')).status).toBe('converted')
    expect((await tradingState('m1')).contract.mechanism).toBe('cpmm-multi-2')
    expect(await resolveEach()).toEqual(before)
    // None of it vacuous: each of the 12 pays traders and providers.
    expect(before).toHaveLength(12)
    for (const { traderPayouts, liquidityPayouts } of before) {
      expect(sumBy(traderPayouts, (p) => p.payout)).toBeGreaterThan(0)
      expect(sumBy(liquidityPayouts, (p) => p.payout)).toBeGreaterThan(0)
    }
  })

  it('fills resting orders exactly as cpmm-multi-1 would have', async () => {
    await seedIndependentMarket('m1')
    await limitOrder('m1', 'yes-a0', {
      answer: 0,
      outcome: 'YES',
      limitProb: 0.5,
      orderAmount: 100,
      userId: 'maker-a',
      createdTime: NOW - 5 * DAY,
    })
    await limitOrder('m1', 'no-a1', {
      answer: 1,
      outcome: 'NO',
      limitProb: 0.35,
      orderAmount: 80,
      userId: 'maker-b',
      createdTime: NOW - 4 * DAY,
    })
    const trade = (s: TradingState) => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(NOW)
      try {
        return [
          // Answer 0 from 60% to below 50%, answer 1 from 30% to above 35%.
          getNewMultiCpmmBetInfo(
            s.contract,
            s.answers,
            s.answers[0],
            'NO',
            150,
            undefined,
            s.unfilledBets,
            MAKER_BALANCES
          ),
          getNewMultiCpmmBetInfo(
            s.contract,
            s.answers,
            s.answers[1],
            'YES',
            100,
            undefined,
            s.unfilledBets,
            MAKER_BALANCES
          ),
        ]
      } finally {
        now.mockRestore()
      }
    }
    const before = await tradingState('m1')
    const asCpmmMulti1 = trade(before)
    expect((await independent('m1')).status).toBe('converted')
    const after = await tradingState('m1')
    expect(after.contract.mechanism).toBe('cpmm-multi-2')
    expect(after.answers).toEqual(before.answers)
    expect(after.unfilledBets).toEqual(before.unfilledBets)
    const asCpmmMulti2 = trade(after)
    expect(asCpmmMulti2.map(makerIds)).toEqual([['yes-a0'], ['no-a1']])
    expect(asCpmmMulti2).toEqual(asCpmmMulti1)
  })

  it('is taken by a run with --independent, which the report and its first line say', async () => {
    await seedIndependentMarket('ind')
    await order('ind', 'resting')
    await seedMarket('linked')
    const lines: string[] = []
    const report = await runConversionWave(client, ['ind', 'linked'], {
      apply: true,
      operatorId: OPERATOR,
      independent: true,
      print: (line) => lines.push(line),
      announce: async () => ({ revalidationRequested: true }),
    })
    expect(report.kind).toBe('independent')
    expect(report.markets.map((m) => [m.contractId, m.status])).toEqual([
      ['ind', 'converted'],
      ['linked', 'refused'],
    ])
    expect(report.refusalCounts).toEqual({ sums_to_one: 1 })
    expect(report.noteCounts).toEqual({ resting_orders: 1 })
    expect(lines[0]).toMatch(/independent markets only/)
    const text = lines.join('\n')
    expect(text).toMatch(/pools pay if YES/)
    expect(text).toMatch(/~ resting_orders: /)
    expect((await mechanismOf('ind')).mechanism).toBe('cpmm-multi-2')
    expect((await mechanismOf('linked')).mechanism).toBe('cpmm-multi-1')
  })

  it('is taken by the script given --independent', async () => {
    await seedIndependentMarket('m1')
    const files: { [name: string]: string } = {}
    const { exitCode, report } = await runConversionCommand(
      client,
      ['--ids', 'm1', '--independent', '--out', 'r.json'],
      {
        target: 'LOCAL',
        readFile: (name) => files[name],
        writeFile: (name, text) => {
          files[name] = text
        },
        print: () => undefined,
        announce: async () => ({ revalidationRequested: true }),
      }
    )
    expect(exitCode).toBe(0)
    expect(report?.kind).toBe('independent')
    expect(report?.counts.eligible).toBe(1)
  })
})

describe('a market that would become a sports kickoff candidate once converted', () => {
  it('is noted exactly when the kickoff withdrawal job selects it once converted', async () => {
    const sports = (data: Record<string, unknown>) => ({
      creatorId: MANIFOLD_SPORTS_USER_IDS[0],
      sportsMarketType: 'moneyline',
      sportsStartTimestamp: new Date(NOW + 30 * DAY).toISOString(),
      ...data,
    })
    const three = [0.4, 0.35, 0.25]
    const seeds: [string, Seed][] = [
      // The legacy feed, its provider written out and its start time not
      // marked known: the job takes it, though the rule for funding a new
      // market wouldn't.
      [
        'odds',
        {
          probs: [0.55, 0.45],
          data: sports({
            sportsEventId: 'odds:basketball_nba:e1',
            sportsProvider: 'odds',
          }),
        },
      ],
      [
        'bdl3',
        {
          probs: three,
          data: sports({ sportsEventId: 'bdl:nba:1', sportsProvider: 'bdl' }),
        },
      ],
      // Funded as a game at creation, but not one the job withdraws from.
      [
        'football',
        {
          probs: three,
          data: sports({
            sportsEventId: 'fd:1',
            sportsProvider: 'football-data',
            sportsStartKnown: true,
          }),
        },
      ],
      // A field: answers can be added, under Other.
      [
        'field',
        {
          probs: three,
          data: sports({
            sportsEventId: 'bdl:nba:2',
            sportsProvider: 'bdl',
            addAnswersMode: 'ANYONE',
          }),
          answers: { 2: { is_other: true } },
        },
      ],
      [
        'bdl4',
        {
          probs: [0.4, 0.3, 0.2, 0.1],
          data: sports({ sportsEventId: 'bdl:nba:3', sportsProvider: 'bdl' }),
        },
      ],
      ['plain', { probs: [0.55, 0.45] }],
    ]
    for (const [id, seed] of seeds) await seedMarket(id, seed)
    const report = await runConversionWave(
      client,
      seeds.map(([id]) => id),
      {
        apply: true,
        operatorId: OPERATOR,
        announce: async () => ({ revalidationRequested: true }),
      }
    )
    expect(report.markets.map((m) => m.status)).toEqual(
      seeds.map(() => 'converted')
    )
    const noted = report.markets
      .filter((m) =>
        (m.notes ?? []).some((n) => n.code === 'kickoff_candidate')
      )
      .map((m) => m.contractId)
    const selected = (
      await findKickoffMarketsInScope(client, MANIFOLD_SPORTS_USER_IDS[0], NOW)
    ).map((m) => m.id)
    expect(noted.sort()).toEqual(['bdl3', 'odds'])
    expect(selected.sort()).toEqual(noted.sort())
  })

  it('is converted, and the run says so', async () => {
    await seedMarket('game', {
      probs: [0.55, 0.45],
      data: {
        creatorId: MANIFOLD_SPORTS_USER_IDS[0],
        sportsEventId: 'bdl:nba:9',
        sportsProvider: 'bdl',
        sportsMarketType: 'moneyline',
        sportsStartKnown: true,
        sportsStartTimestamp: new Date(NOW + 30 * DAY).toISOString(),
      },
    })
    await seedMarket('plain', { probs: [0.55, 0.45] })
    const lines: string[] = []
    const report = await runConversionWave(client, ['game', 'plain'], {
      apply: false,
      print: (line) => lines.push(line),
    })
    expect(
      report.markets.map((m) => [
        m.contractId,
        m.status,
        (m.notes ?? []).map((n) => n.code),
      ])
    ).toEqual([
      ['game', 'eligible', ['kickoff_candidate']],
      ['plain', 'eligible', []],
    ])
    expect(report.noteCounts).toEqual({ kickoff_candidate: 1 })
    expect(lines.join('\n')).toMatch(/~ kickoff_candidate: /)
  })
})

// backend/scripts/convert-mc-to-cpmm-multi-2-eligible-independent.sql, run on
// the same rows as the screens of a run with --independent.
describe('the eligibility query for independent markets', () => {
  const listed = async () =>
    (
      await rows<{ id: string }>(
        fs
          .readFileSync(
            path.join(
              __dirname,
              '../../../scripts/convert-mc-to-cpmm-multi-2-eligible-independent.sql'
            ),
            'utf8'
          )
          .replace(/;\s*$/, '')
      )
    ).map((r) => r.id)

  // Refusals only the script makes: the query may list these markets.
  const SCRIPT_ONLY: ConversionRefusalCode[] = [
    'liquidity_weights_unsound',
    'payout_not_finite',
    'liquidity_add_unsound',
  ]

  const GOOD: [string, (id: string) => Promise<unknown>][] = [
    ['ig1', (id) => seedIndependentMarket(id)],
    [
      'ig2',
      async (id) => {
        await seedIndependentMarket(id)
        await order(id, `${id}-order`)
      },
    ],
    ['ig3', (id) => seedIndependentMarket(id, { liquidities: [] })],
    [
      'ig4',
      (id) => seedIndependentMarket(id, { probs: [0.995, 0.005, 0.003, 0.4] }),
    ],
    ['ig5', (id) => seedMarket(id, { independent: true })],
    // A resolved answer deeper than 1e7 a side: it only pays out.
    [
      'ig6',
      (id) =>
        seedIndependentMarket(id, {
          answers: {
            3: {
              resolution: 'YES',
              resolution_time: '2026-11-01',
              prob: 1,
              pool_yes: 2 ** 25,
              pool_no: 2 ** 25,
            },
          },
        }),
    ],
    [
      'ig7',
      (id) =>
        seedIndependentMarket(id, {
          data: { specialLiquidityPerAnswer: null },
        }),
    ],
    // Market pending of 1e-400, which a double reads as 0.
    [
      'ig9',
      async (id) => {
        await seedIndependentMarket(id)
        await rows(
          `update contracts
          set data = jsonb_set(data, '{subsidyPool}', '1e-400'::jsonb)
          where id = '${id}'`
        )
      },
    ],
    // Pending of 1e-400 and -1e-400, which a double reads as 0 and -0.
    [
      'ig8',
      (id) =>
        seedIndependentMarket(id, {
          answers: {
            0: { subsidy_pool: '1e-400' },
            2: { subsidy_pool: '-1e-400' },
          },
        }),
    ],
    // Stored probabilities a hair outside 0-1 in decimals that a double reads
    // as -0 and 1, as the script reads them: the query must list them too.
    [
      'ig10',
      (id) =>
        seedIndependentMarket(id, {
          answers: { 0: { pool_yes: 1e7, pool_no: 1, prob: '-1e-400' } },
        }),
    ],
    [
      'ig11',
      (id) =>
        seedIndependentMarket(id, {
          answers: {
            0: { pool_yes: 1, pool_no: 1e7, prob: '1.00000000000000001' },
          },
        }),
    ],
  ]

  it('lists the markets the screens pass, and only those but for what only the script checks', async () => {
    for (const [id, seed] of GOOD) await seed(id)
    for (const [n, [, , seed]] of INDEPENDENT_REFUSED_ROWS.entries())
      await seed(`ir${n}`)
    // Wave 1's, linked but for the two that don't sum to one.
    for (const [n, [, , seed]] of REFUSED_ROWS.entries()) await seed(`r${n}`)

    const ids = [
      ...GOOD.map(([id]) => id),
      ...INDEPENDENT_REFUSED_ROWS.map((_, n) => `ir${n}`),
      ...REFUSED_ROWS.map((_, n) => `r${n}`),
    ]
    const eligible: string[] = []
    const scriptOnly: string[] = []
    for (const id of ids) {
      const report = await independent(id, false)
      if (report.status === 'eligible') eligible.push(id)
      else if (
        report.refusals.length > 0 &&
        report.refusals.every((r) => SCRIPT_ONLY.includes(r.code))
      )
        scriptOnly.push(id)
    }
    expect(eligible.sort()).toEqual(
      [
        ...GOOD.map(([id]) => id),
        ...REFUSED_ROWS.flatMap(([code], n) =>
          code === 'not_sum_to_one' ? [`r${n}`] : []
        ),
      ].sort()
    )
    const sqlIds = await listed()
    expect(sqlIds).toEqual(expect.arrayContaining(eligible))
    expect(sqlIds.filter((id) => !eligible.includes(id)).sort()).toEqual(
      scriptOnly.sort()
    )
  })

  it('says how many answers each market has resolved, pending, outside 1%-99%, and its orders and providers', async () => {
    await seedIndependentMarket('m1')
    await order('m1', 'resting')
    const [row] = await rows<Record<string, unknown>>(
      `select * from (${fs
        .readFileSync(
          path.join(
            __dirname,
            '../../../scripts/convert-mc-to-cpmm-multi-2-eligible-independent.sql'
          ),
          'utf8'
        )
        .replace(/;\s*$/, '')}) q`
    )
    expect(
      Object.fromEntries(
        [
          'id',
          'answers',
          'open_answers',
          'resolved_answers',
          'market_pending_liquidity',
          'answers_pending_liquidity',
          'answers_with_pending',
          'resting_orders',
          'providers',
          'answers_outside_1_99',
        ].map((column) => [
          column,
          column === 'id' ? row[column] : Number(row[column]),
        ])
      )
    ).toEqual({
      id: 'm1',
      answers: 4,
      open_answers: 3,
      resolved_answers: 1,
      market_pending_liquidity: 7,
      answers_pending_liquidity: 12.5,
      answers_with_pending: 1,
      resting_orders: 1,
      providers: 2,
      answers_outside_1_99: 1,
    })
  })
})
