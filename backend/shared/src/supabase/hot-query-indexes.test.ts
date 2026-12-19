// migrations/2026121901_hot_query_indexes.sql adds seven indexes, each for one
// statement that scanned or sorted a whole table. An index helps only while
// its columns, expressions and predicate stay what the statement asks for,
// and nothing fails when they drift apart: the statement just goes back to
// the slow plan.
//
// Each index is built here on an in-memory PostgreSQL from the migration
// itself, and the statement it is for is rendered by the code that runs it.
// The planner is told not to scan whole tables, so a plan names the index
// only if the index can answer the statement. That shows the two fit. It
// does not show what the planner will choose on prod's data.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { join } from 'path'

import { getTxnsSql } from 'api/get-txns'
import { MARKETS_WITH_PENDING_LIQUIDITY_SQL } from 'scheduler/jobs/drizzle-liquidity'
import { pgp } from 'shared/supabase/init'
import { getSearchContractSQL } from 'shared/supabase/search-contracts'

jest.setTimeout(60_000)

const SUPABASE_DIR = join(__dirname, '../../../supabase')
const migration = readFileSync(
  join(SUPABASE_DIR, 'migrations/2026121901_hot_query_indexes.sql'),
  'utf8'
)

const INDEXES: { name: string; table: string }[] = [
  { name: 'txns_rare_token_created_time', table: 'txns' },
  { name: 'txns_category_created_time', table: 'txns' },
  { name: 'txns_created_time', table: 'txns' },
  { name: 'contracts_open_liquidity_sort', table: 'contracts' },
  { name: 'contracts_pending_subsidy', table: 'contracts' },
  { name: 'answers_pending_subsidy', table: 'answers' },
  { name: 'contract_liquidity_pending_shares', table: 'contract_liquidity' },
]

let db: PGlite

const plan = async (sql: string) => {
  const { rows } = await db.query<{ 'QUERY PLAN': string }>(`explain ${sql}`)
  return rows.map((row) => row['QUERY PLAN']).join('\n')
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table txns (
      id text primary key, data jsonb not null default '{}',
      created_time timestamptz not null default now(),
      from_id text not null, from_type text not null default 'USER',
      to_id text not null, to_type text not null default 'USER',
      amount numeric not null default 1, category text not null,
      token text not null default 'M$'
    );
    -- The indexes prod already has on these columns.
    create index txns_category_native on txns (category);
    create index txns_category_to_id on txns (category, to_id);
    create index txns_from_created_time on txns (from_id, created_time);
    create index txns_to_created_time on txns (to_id, created_time);

    create table contracts (
      id text primary key, data jsonb not null default '{}',
      creator_id text not null default 'creator',
      importance_score numeric not null default 0,
      home_page_score_adjustment numeric,
      home_page_score_adjustment_expires_at timestamptz,
      freshness_score numeric not null default 0,
      conversion_score numeric not null default 0,
      daily_score numeric not null default 0,
      view_count bigint not null default 0,
      unique_bettor_count bigint not null default 0,
      token text not null default 'MANA',
      boosted boolean not null default false,
      outcome_type text not null default 'BINARY',
      mechanism text not null default 'cpmm-1',
      visibility text not null default 'public',
      deleted boolean not null default false,
      is_spice_payout boolean not null default false,
      group_slugs text[],
      created_time timestamptz not null default now(),
      close_time timestamptz, resolution_time timestamptz, resolution text
    );
    -- The index the liquidity sort used before perps were sorted last.
    create index contracts_elasticity
      on contracts (((data ->> 'elasticity')::numeric) desc);
    create table contract_bets (contract_id text, user_id text);
    create table contract_perp_events (
      contract_id text, user_id text, event_type text
    );

    create table answers (
      id text primary key, contract_id text not null,
      subsidy_pool numeric, resolution text
    );
    create index answer_contract_id on answers (contract_id);

    create table contract_liquidity (
      contract_id text not null, liquidity_id text not null,
      data jsonb not null, primary key (contract_id, liquidity_id)
    );

    insert into txns (id, from_id, to_id, category, created_time)
    select 't' || n, 'u' || (n % 50), 'u' || (n % 70),
      case when n % 3 = 0 then 'MANA_PAYMENT'
        when n % 10 = 1 then 'REFERRAL'
        else 'CONTRACT_RESOLUTION_PAYOUT' end,
      timestamptz '2026-01-01 00:00:00+00' + n * interval '1 minute'
    from generate_series(1, 3000) n;

    insert into txns (id, from_id, to_id, category, token, created_time)
    select 'cash' || n, 'u1', 'u2', 'MANA_PAYMENT', 'CASH',
      timestamptz '2025-01-01 00:00:00+00' + n * interval '1 minute'
    from generate_series(1, 60) n;

    insert into contracts (id, data, mechanism, close_time, resolution_time)
    select 'm' || n,
      jsonb_build_object('id', 'm' || n, 'elasticity', (n * 7) % 97,
        'subsidyPool', case when n % 400 = 0 then 25 else 0 end,
        'shouldAnswersSumToOne', n % 2 = 0),
      case when n % 501 = 0 then 'perp'
        when n % 5 = 0 then 'cpmm-multi-2' else 'cpmm-1' end,
      now() + n * interval '1 hour',
      case when n % 4 = 0 then now() end
    from generate_series(1, 2000) n;

    insert into answers (id, contract_id, subsidy_pool)
    select 'a' || n || '-' || i, 'm' || n,
      case when n = 1010 and i = 1 then 40 else 0 end
    from generate_series(5, 2000, 5) n, generate_series(1, 3) i;

    insert into contract_liquidity (contract_id, liquidity_id, data)
    select 'm' || n, 'l' || n,
      case when n % 2 = 0
        then jsonb_build_object('shares', 10, 'pending',
          case when n = 1006 then 3 else 0 end)
        else jsonb_build_object('amount', 100) end
    from generate_series(1, 2000) n;
  `)

  // The migration as written, minus CONCURRENTLY: a build that doesn't block
  // writers is for prod, and it can't run in the batch exec() sends.
  const statements = migration.replace(/\bconcurrently\b/g, '')
  expect(statements).not.toEqual(migration)
  await db.exec(statements)
  await db.exec(
    `analyze; set enable_seqscan = off; set enable_bitmapscan = off;`
  )
})

afterAll(async () => {
  await db.close()
})

describe('the migration', () => {
  const created = [
    ...migration.matchAll(
      /^create index concurrently if not exists (\w+) on (\w+)/gm
    ),
  ].map(([, name, table]) => ({ name, table }))

  it('keeps CASH and CHARITY requests from walking the time index between builds', () => {
    const names = created.map(({ name }) => name)
    const timeIndex = names.indexOf('txns_created_time')
    expect(timeIndex).toBeGreaterThanOrEqual(0)
    const earlier = names.slice(0, timeIndex)
    expect(earlier).toContain('txns_rare_token_created_time')
    expect(earlier).toContain('txns_category_created_time')
  })

  it('builds exactly these seven indexes, each without blocking writers', async () => {
    expect(created).toEqual(INDEXES)
    // No other statement, and none that would hold a lock on a table.
    const sql = migration.replace(/^--.*$/gm, '')
    expect(sql.split(';').filter((s) => s.trim())).toHaveLength(INDEXES.length)
    expect(sql).not.toMatch(/\b(drop|alter|begin|commit|vacuum)\b/i)

    const { rows } = await db.query<{ indexname: string }>(
      `select indexname from pg_indexes where indexname = any($1)`,
      [INDEXES.map((index) => index.name)]
    )
    expect(rows.map((row) => row.indexname).sort()).toEqual(
      INDEXES.map((index) => index.name).sort()
    )
  })

  // Let PostgreSQL account for the dump's formatting without losing case
  // in JSON keys or changing how an expression is grouped.
  it.each(INDEXES)(
    'is in the schema file of its table, as the database describes it: $name',
    async ({ name, table }) => {
      const schema = readFileSync(join(SUPABASE_DIR, `${table}.sql`), 'utf8')
      expect(schema).toContain(`drop index if exists ${name};`)

      const createIndex = schema.match(
        new RegExp(`^create index ${name} on [^;]+;`, 'm')
      )?.[0]
      if (!createIndex) throw new Error(`Missing ${name} in ${table}.sql`)

      await db.transaction(async (tx) => {
        const definition = async () => {
          const { rows } = await tx.query<{ definition: string }>(
            'select pg_get_indexdef($1::regclass) as definition',
            [name]
          )
          return rows[0].definition
        }
        const fromMigration = await definition()
        expect(fromMigration).toContain(`ON public.${table} `)
        await tx.exec(pgp.as.format('drop index $1:name', [name]))
        await tx.exec(createIndex)
        expect(await definition()).toBe(fromMigration)
        await tx.rollback()
      })
    }
  )
})

describe('GET /v0/txns', () => {
  const page = { offset: 0, limit: 100 }

  it('pages a time window from txns_created_time, with no sort', async () => {
    const sql = getTxnsSql({
      ...page,
      after: Date.parse('2026-01-01T10:00:00Z'),
      before: Date.parse('2026-01-02T10:00:00Z'),
    })
    const after = await plan(sql)
    expect(after).toContain('Index Scan using txns_created_time')
    expect(after).not.toContain('Sort')

    const { rows } = await db.query<{ id: string }>(sql)
    expect(rows).toHaveLength(100)
    // 10:00 on 2 January is minute 2,040 of the year: newest first below it.
    expect(rows.slice(0, 3).map((row) => row.id)).toEqual([
      't2039',
      't2038',
      't2037',
    ])
  })

  it('pages the newest txns with no filter the same way', async () => {
    const after = await plan(getTxnsSql(page))
    expect(after).toContain('Index Scan using txns_created_time')
    expect(after).not.toContain('Sort')
  })

  it('lists the newest CASH txns from the rare token index without sorting', async () => {
    const sql = getTxnsSql({ token: 'CASH', limit: 50, offset: 0 })
    // On this small table the time index can also give the requested order.
    // Set it aside to check that the partial index alone can do the job.
    await db.exec('begin; drop index txns_created_time;')
    try {
      const after = await plan(sql)
      expect(after).toContain('Index Scan using txns_rare_token_created_time')
      expect(after).not.toContain('Sort')

      const mana = getTxnsSql({ token: 'M$', limit: 50, offset: 0 })
      expect(await plan(mana)).not.toContain('txns_rare_token_created_time')
    } finally {
      await db.exec('rollback')
    }

    expect(await plan(sql)).not.toContain('Sort')
    const { rows } = await db.query<{ id: string }>(sql)
    expect(rows).toHaveLength(50)
    expect(rows[0].id).toBe('cash60')
    expect(rows[49].id).toBe('cash11')
  })

  it('lists one category from txns_category_created_time, with no sort', async () => {
    const sql = getTxnsSql({ ...page, category: 'REFERRAL' })
    // On a table this small the planner may as well walk the time index, or
    // sort what the older category indexes find. With those set aside, the
    // new index has to give the category's rows already in order.
    await db.exec(`
      begin;
      drop index txns_created_time;
      drop index txns_category_native;
      drop index txns_category_to_id;
    `)
    try {
      const after = await plan(sql)
      expect(after).toContain('Index Scan using txns_category_created_time')
      expect(after).toContain(`Index Cond: (category = 'REFERRAL'::text)`)
      expect(after).not.toContain('Sort')
    } finally {
      await db.exec(`rollback`)
    }

    const { rows } = await db.query<{ id: string }>(sql)
    expect(rows).toHaveLength(100)
    expect(rows.slice(0, 3).map((row) => row.id)).toEqual([
      't2981',
      't2971',
      't2951',
    ])
  })

  it.each(['REFERRAL', 'MANA_PAYMENT'])(
    'needs no sort for %s with every index in place',
    async (category) => {
      const after = await plan(getTxnsSql({ ...page, category }))
      expect(after).toMatch(
        /Index Scan using txns_(category_)?created_time on txns/
      )
      expect(after).not.toContain('Sort')
    }
  )

  it('still reads one account from the index it had', async () => {
    const after = await plan(getTxnsSql({ ...page, toId: 'u7' }))
    expect(after).toContain('txns_to_created_time')
    expect(after).not.toContain('Sort')
  })
})

describe('market search sorted by liquidity', () => {
  const listing = {
    term: '',
    filter: 'open',
    contractType: 'ALL',
    limit: 20,
    offset: 0,
    sort: 'liquidity',
    token: 'MANA' as const,
    searchType: 'prefix' as const,
  }

  it('walks contracts_open_liquidity_sort in order, with no sort', async () => {
    const sql = getSearchContractSQL(listing)
    const after = await plan(sql)
    expect(after).toContain('Index Scan using contracts_open_liquidity_sort')
    expect(after).not.toContain('Sort')

    // Lowest elasticity first, ties by id, perps last.
    const { rows } = await db.query<{
      data: { id: string; elasticity: number }
    }>(getSearchContractSQL({ ...listing, limit: 2000 }))
    const listed = rows.map((row) => row.data)
    expect(listed.length).toBeGreaterThan(1000)
    expect(listed.map((c) => c.id).slice(-3)).toEqual([
      'm1002',
      'm1503',
      'm501',
    ])
    const cpmm = listed.slice(0, -3)
    expect(cpmm.map((c) => c.elasticity)).toEqual(
      cpmm.map((c) => c.elasticity).sort((a, b) => a - b)
    )
    expect(cpmm.slice(0, 2).map((c) => c.id)).toEqual(['m1067', 'm1261'])
  })

  it('serves a narrower listing of open markets too', async () => {
    const after = await plan(
      getSearchContractSQL({ ...listing, contractType: 'BINARY', limit: 5 })
    )
    expect(after).toContain('Index Scan using contracts_open_liquidity_sort')
    expect(after).not.toContain('Sort')
  })

  it('does not cover listings that include resolved markets', async () => {
    const after = await plan(
      getSearchContractSQL({ ...listing, filter: 'all' })
    )
    expect(after).not.toContain('contracts_open_liquidity_sort')
    expect(after).toContain('Sort')
  })
})

describe("the drizzle job's search for pending liquidity", () => {
  const found = async (lpUnitsEnabled: boolean) => {
    const sql = pgp.as.format(MARKETS_WITH_PENDING_LIQUIDITY_SQL, [
      lpUnitsEnabled,
    ])
    const { rows } = await db.query<{ id: string }>(sql)
    return { plan: await plan(sql), ids: rows.map((row) => row.id).sort() }
  }

  it.each([true, false])(
    'reads each of its three parts from the index for that part (LP units %s)',
    async (lpUnitsEnabled) => {
      const { plan: after } = await found(lpUnitsEnabled)
      expect(after).toContain('contracts_pending_subsidy')
      expect(after).toContain('answers_pending_subsidy')
      expect(after).toContain('contract_liquidity_pending_shares')
      expect(after).not.toContain('Seq Scan')
    }
  )

  it('finds the markets it found without them', async () => {
    const withIndexes = await found(true)
    // m400 … m2000 hold a pool of their own, m1010 (cpmm-multi-2, sums to
    // one) an open answer's pool, m1006 a provider's pending row.
    expect(withIndexes.ids).toEqual(
      ['m1006', 'm1010', 'm1200', 'm1600', 'm2000', 'm400', 'm800'].sort()
    )

    await db.exec(`
      drop index contracts_pending_subsidy;
      drop index answers_pending_subsidy;
      drop index contract_liquidity_pending_shares;
    `)
    try {
      expect((await found(true)).ids).toEqual(withIndexes.ids)
    } finally {
      await db.exec(migration.replace(/\bconcurrently\b/g, ''))
    }
  })
})
