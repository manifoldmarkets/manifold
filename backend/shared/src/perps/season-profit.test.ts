import { PGlite } from '@electric-sql/pglite'
import { PerpContract } from 'common/contract'
import {
  applyNotionalFundingWithSolvency,
  computeFundingRate,
  openPosition,
} from 'common/perps/amm'
import { PerpEvent } from 'common/perps/position'
import { HOUR_MS } from 'common/util/time'
import * as replay from 'common/perps/metric-periods'
import * as pgPromise from 'pg-promise'
import {
  createSupabaseDirectClient,
  SupabaseDirectClientTimeout,
} from 'shared/supabase/init'
import { buildNotionalFundingEvents } from './engine'
import { insertPerpEventsQuery, positionToRow } from './queries'
import { getPerpParticipantsForPlacement } from './league-participation'
import {
  calculatePerpSeasonProfits,
  isPerpLeagueCutoffSettled,
} from './season-profit'
import { updateLeague } from '../../../scheduler/src/jobs/update-league'
import { getSeasonStartAndEnd } from 'shared/supabase/leagues'

jest.mock('shared/supabase/init', () => {
  const pgPromise = jest.requireActual('pg-promise')
  return {
    createSupabaseDirectClient: jest.fn(),
    pgp: pgPromise(),
    READ_ONLY_REPEATABLE_MODE: new pgPromise.txMode.TransactionMode({
      tiLevel: pgPromise.txMode.isolationLevel.repeatableRead,
      readOnly: true,
    }),
  }
})
jest.mock('shared/supabase/leagues', () => ({
  getSeasonStartAndEnd: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  contractColumnsToSelectWithPrefix: () => 'contracts.data, contracts.token',
}))

let markQueries = 0
const countMarkQuery = (sql: string) => {
  if (sql.includes('from oracle_prices') && sql.includes('left join lateral'))
    markQueries++
}
const pgp = pgPromise({ query: (event) => countMarkQuery(event.query) })
// Set this port to run the same fixtures, plus the two-connection regression,
// on local PostgreSQL. All tables live in a new schema for this run.
const port = process.env.PERP_LEAGUES_TEST_PG_PORT
const schema = `league_perps_${process.pid}_${Date.now()}`
const postgres = port
  ? pgp(
      `postgres://postgres@127.0.0.1:${Number(
        port
      )}/postgres?options=-c%20search_path%3D${schema}`
    )
  : undefined
const embedded = postgres ? undefined : new PGlite()
const db = {
  exec: (sql: string) => (postgres ? postgres.none(sql) : embedded!.exec(sql)),
}
const start = new Date('2020-12-01T12:00:00Z')
const end = new Date('2021-01-01T12:00:00Z')
const args = { seasonStart: +start, seasonEnd: +end }
const query = async (sql: string, params: unknown[] = []) => {
  if (postgres) return postgres.any(sql, params)
  countMarkQuery(sql)
  return (await embedded!.query(pgp.as.format(sql, params))).rows
}
const first = async (sql: string, params: unknown[]) =>
  (await query(sql, params))[0]
const client: SupabaseDirectClientTimeout =
  postgres ??
  ({
    manyOrNone: query,
    one: first,
    oneOrNone: first,
    none: query,
    multi: async (sql: string, params: unknown[]) =>
      (await embedded!.exec(pgp.as.format(sql, params))).map(
        (result) => result.rows
      ),
    map: async (
      sql: string,
      params: unknown[],
      fn: (row: unknown) => unknown
    ) => (await query(sql, params)).map(fn),
    tx: (...args: unknown[]) =>
      (args[args.length - 1] as (tx: unknown) => unknown)(client),
  } as unknown as SupabaseDirectClientTimeout)

beforeAll(async () => {
  jest.mocked(createSupabaseDirectClient).mockReturnValue(client)
  if (postgres) await postgres.none('create schema $1:name', [schema])
  await db.exec(`
    create function millis_to_ts(bigint) returns timestamptz language sql immutable
      as 'select to_timestamp($1 / 1000.0)';
    create table users(id text);
    create table contract_bets(contract_id text, user_id text, created_time timestamptz, amount numeric, shares numeric, data jsonb);
    create table txns(to_id text, amount numeric, data jsonb, created_time timestamptz, category text, token text);
    create table leagues_season_end_times(season int, end_time timestamptz, status text);
    create table contracts(id text, mechanism text default 'perp', token text default 'MANA',
      visibility text default 'public', data jsonb, created_time timestamptz);
    insert into contracts(id, data) select id, jsonb_build_object(
      'id', id, 'oracleFeedId', 'feed', 'oraclePrice', 300, 'isRanked', id <> 'unranked')
      from unnest(array['ranked','unranked','hidden']) id;
    update contracts set visibility='unlisted' where id='hidden';
    create table oracle_prices(feed_id text, ts timestamptz, published_at timestamptz, price numeric);
    insert into oracle_prices values
      ('feed','2020-12-01 11:00Z','2020-12-01 11:00Z',110),
      ('feed','2021-01-01 11:00Z','2021-01-01 11:00Z',120),
      ('feed','2021-01-01 11:59Z','2021-01-01 12:01Z',250);
    create table contract_perp_events(id serial, contract_id text, user_id text, event_type text,
      applied_ts timestamptz, ts timestamptz default '2020-11-01', oracle_price numeric default 100,
      size_delta numeric, cost_basis_delta numeric, original_cost_basis_delta numeric,
      direction text default 'long', leverage numeric default 10, data jsonb);
    insert into contract_perp_events(contract_id,user_id,event_type,applied_ts,size_delta,cost_basis_delta,original_cost_basis_delta,data)
    values
      ('ranked','funded','funding','2020-12-15',-100,-10,0,null),
      ('ranked','funded','funding','2021-01-01 12:00Z',-90,-9,0,null),
      ('ranked','partial','close','2020-12-20',-500,-50,-50,'{"entryPrice":100,"payout":125}'),
      ('ranked','partial','close','2021-01-02',-500,-50,-50,'{"entryPrice":100,"payout":200}'),
      ('ranked','roundtrip','open','2020-12-01 12:00Z',1000,100,100,'{"fee":5}'),
      ('ranked','roundtrip','close','2020-12-10',-1000,-100,-100,'{"entryPrice":100,"payout":120}'),
      ('ranked','forced','liquidation','2020-12-15',-1000,-100,-100,'{"entryPrice":100,"payout":0}'),
      ('ranked','resolved','close','2020-12-15',-1000,-100,-100,'{"reason":"resolve-market","entryPrice":100,"payout":100}'),
      ('ranked','funding-close','close','2020-12-15',-1000,-10,-10,'{"reason":"funding","entryPrice":100,"payout":198,"fundingCharge":12}'),
      ('ranked','late','open','2021-01-01 12:00Z',1000,100,100,'{"fee":10}'),
      ('hidden','hidden-user','open','2020-12-15',1000,100,100,'{}'),
      ('unranked','unranked-user','open','2020-12-15',1000,100,100,'{}');
    create table contract_perp_positions(contract_id text,user_id text,direction text default 'long',
      size numeric,cost_basis numeric,original_cost_basis numeric default 100,taker_fee_cost_basis numeric default 0,
      entry_price numeric default 100, leverage numeric default 10, liquidation_price numeric default 90,
      opened_time timestamptz default '2020-11-01', updated_time timestamptz default '2021-01-02');
    insert into contract_perp_positions(contract_id,user_id,size,cost_basis) values
      ('ranked','funded',810,81), ('ranked','passive',1000,100), ('ranked','late',1000,100),
      ('hidden','hidden-user',1000,100), ('unranked','unranked-user',1000,100);
    create table leagues(season int, user_id text, mana_earned numeric, mana_earned_breakdown jsonb);
    insert into leagues values (44,'funded',26,'{"profit":15,"UNIQUE_BETTOR_BONUS":8,"perp_profit":3}'),
      (43,'funded',23,'{"profit":15,"UNIQUE_BETTOR_BONUS":8}');
  `)
}, 30000)

afterAll(async () => {
  if (postgres) await postgres.none('drop schema $1:name cascade', [schema])
  await embedded?.close()
  pgp.end()
})

it('scores actual cash flows and positions at the published cutoff across funding and partial closes', async () => {
  const userIds = [
    'funded',
    'partial',
    'roundtrip',
    'late',
    'forced',
    'funding-close',
    'hidden-user',
    'unranked-user',
    'passive',
  ]
  const { profits, failures } = await calculatePerpSeasonProfits(
    { ...args, userIds },
    client
  )
  expect(failures).toEqual([])
  expect(
    Object.fromEntries(profits.map((p) => [p.userId, Math.round(p.profit)]))
  ).toEqual({
    funded: 70,
    partial: 75,
    roundtrip: 15,
    late: 0,
    forced: -200,
    'funding-close': 88,
    passive: 100,
  })
})

it.each([
  {
    uid: 'all-notional',
    deltas: [
      [0, -5],
      [0, 2],
      [0, -4],
    ],
    rows: 1,
  },
  {
    uid: 'same-sign',
    deltas: [
      [-100, -10],
      [0, -4],
    ],
    rows: 1,
  },
  {
    uid: 'mixed-sign',
    deltas: [
      [-100, -10],
      [0, 15],
    ],
    rows: 2,
  },
])(
  'matches uncompressed replay for $uid funding in $rows SQL rows',
  async ({ uid, deltas, rows }) => {
    const events = deltas.map(([sizeDelta, costBasisDelta], i) => ({
      id: i + 1,
      userId: uid,
      contractId: 'ranked',
      eventType: 'funding' as const,
      ts: +start + i,
      appliedTime: +start + i,
      oraclePrice: 110,
      direction: 'long' as const,
      sizeDelta,
      costBasisDelta,
      originalCostBasisDelta: 0,
      leverage: 10,
    }))
    const size = events.reduce((n, e) => n + e.sizeDelta, 1000)
    const margin = events.reduce((n, e) => n + e.costBasisDelta, 100)
    const calculation = jest.spyOn(replay, 'calculatePerpProfitSince')
    try {
      await db.exec(
        pgp.as.format(
          "insert into contract_perp_positions(contract_id,user_id,size,cost_basis) values ('ranked',$1,$2,$3)",
          [uid, size, margin]
        )
      )
      for (const event of events) {
        await db.exec(
          pgp.as.format(
            `insert into contract_perp_events(contract_id,user_id,event_type,applied_ts,size_delta,cost_basis_delta,original_cost_basis_delta)
         values ('ranked',$1,'funding',$2,$3,$4,0)`,
            [
              uid,
              new Date(event.appliedTime),
              event.sizeDelta,
              event.costBasisDelta,
            ]
          )
        )
      }
      const { profits, failures } = await calculatePerpSeasonProfits(
        { ...args, userIds: [uid] },
        client
      )
      expect(failures).toEqual([])
      const [loaded] = calculation.mock.calls[0]
      expect(loaded.events).toHaveLength(rows)
      const raw = replay.calculatePerpProfitSince({ ...loaded, events })
      expect(raw?.prevValue).toBe(200)
      expect(profits[0].profit).toBe(raw?.profit)
      expect(profits[0].profit).toBeCloseTo(margin + 0.2 * size - 200, 10)
    } finally {
      calculation.mockRestore()
      await db.exec(
        pgp.as.format(
          'delete from contract_perp_positions where user_id=$1; delete from contract_perp_events where user_id=$1',
          [uid]
        )
      )
    }
  }
)

it('replays 300 fractional notional payments through SQL compression back to the open', async () => {
  const contract = { id: 'ranked', oraclePrice: 100 } as PerpContract
  const empty = { pool: { L: 0, S: 0 }, positions: [] }
  const long = openPosition(
    empty,
    'payer',
    contract.id,
    'long',
    600002,
    1,
    100,
    undefined,
    +start
  )
  let { state } = openPosition(
    long.state,
    'receiver',
    contract.id,
    'short',
    300001,
    1,
    100,
    undefined,
    +start
  )
  const events: PerpEvent[] = state.positions.map((p) => ({
    userId: p.userId,
    contractId: contract.id,
    direction: p.direction,
    leverage: 1,
    eventType: 'open',
    ts: +start,
    appliedTime: +start,
    oraclePrice: 100,
    sizeDelta: p.size,
    costBasisDelta: p.costBasis,
    originalCostBasisDelta: p.originalCostBasis,
  }))
  const rate = computeFundingRate(600002 / 100, 300001 / 100, 1, 0.00002)
  for (let i = 1; i <= 300; i++) {
    const ts = +start + i * HOUR_MS
    const funded = applyNotionalFundingWithSolvency(state, rate, 100)
    events.push(...buildNotionalFundingEvents(contract, funded, rate, ts, ts))
    state = funded.state
  }

  const userIds = state.positions.map((p) => p.userId)
  const calculation = jest.spyOn(replay, 'calculatePerpProfitSince')
  try {
    const rows = state.positions.map(positionToRow)
    await db.exec(
      pgp.helpers.insert(rows, Object.keys(rows[0]), 'contract_perp_positions')
    )
    await db.exec(insertPerpEventsQuery(events))
    await query(
      'update contract_perp_events set applied_ts = ts where user_id = any($1)',
      [userIds]
    )
    const { profits, failures } = await calculatePerpSeasonProfits(
      { ...args, userIds },
      client
    )
    expect(failures).toEqual([])
    expect(profits).toHaveLength(2)
    expect(calculation).toHaveBeenCalledTimes(2)
    for (const [loaded] of calculation.mock.calls.slice()) {
      expect(loaded.events).toHaveLength(2)
      const [position] = loaded.currentPositions
      const raw = events
        .filter((e) => e.userId === position.userId)
        .map((e, id) => ({ ...e, id }))
      const uncompressed = replay.calculatePerpProfitSince({
        ...loaded,
        events: raw,
      })
      expect(uncompressed?.prevValue).toBe(0)
      expect(profits.find((p) => p.userId === position.userId)?.profit).toBe(
        uncompressed?.profit
      )
      expect(
        loaded.events.find((e) => e.eventType === 'funding')?.costBasisDelta
      ).toBeCloseTo(position.costBasis - position.originalCostBasis, 10)
    }
    expect(events[2]).toMatchObject({
      costBasisDelta: 600002 - 6.00002 - 600002,
      data: { charge: 6.00002 },
    })
    expect(events[3]).toMatchObject({
      costBasisDelta: 300001 + 3.00001 - 300001,
      data: { credit: 3.00001 },
    })
  } finally {
    calculation.mockRestore()
    await db.exec(
      pgp.as.format(
        'delete from contract_perp_positions where user_id = any($1); delete from contract_perp_events where user_id = any($1)',
        [userIds]
      )
    )
  }
})

it('excludes November perp activity from December placement', async () => {
  const novemberStart = new Date('2020-11-01T12:00:00Z')
  await expect(
    getPerpParticipantsForPlacement(client, 44, novemberStart, start)
  ).resolves.toEqual([])
})

it('qualifies December trades and positions held at rollover for January placement on eligible perps only', async () => {
  const participants = await getPerpParticipantsForPlacement(
    client,
    45,
    start,
    end
  )
  expect(participants.sort()).toEqual([
    'funded',
    'partial',
    'passive',
    'roundtrip',
  ])
})

it('retries final scoring without duplicating profit or creator bonuses or changing November', async () => {
  jest
    .mocked(getSeasonStartAndEnd)
    .mockResolvedValue({ ...args, status: 'processing' })
  await updateLeague(43, client)
  await updateLeague(44, client)
  await updateLeague(44, client)
  const rows = await query(
    'select season,mana_earned::int, mana_earned_breakdown from leagues order by season'
  )
  expect(rows).toEqual([
    {
      season: 43,
      mana_earned: 23,
      mana_earned_breakdown: { profit: 15, UNIQUE_BETTOR_BONUS: 8 },
    },
    {
      season: 44,
      mana_earned: 93,
      mana_earned_breakdown: {
        profit: 15,
        UNIQUE_BETTOR_BONUS: 8,
        perp_profit: expect.closeTo(70, 8),
      },
    },
  ])
})

it('keeps all payouts pending if a final boundary mark is unavailable', async () => {
  jest
    .mocked(getSeasonStartAndEnd)
    .mockResolvedValue({ ...args, status: 'processing' })
  await db.exec(
    "update contracts set data = jsonb_set(data, '{oracleFeedId}', to_jsonb('missing'::text)) where id='ranked'"
  )
  try {
    await expect(updateLeague(44, client)).rejects.toThrow(
      'Incomplete final PERP standings'
    )
  } finally {
    await db.exec(
      "update contracts set data = jsonb_set(data, '{oracleFeedId}', to_jsonb('feed'::text)) where id='ranked'"
    )
  }
})

it('uses the newest feed time already published, even when it is ahead of the cutoff', async () => {
  await db.exec(`insert into oracle_prices values
    ('feed','2020-12-01 12:01Z','2020-12-01 11:59Z',115),
    ('feed','2021-01-01 12:01Z','2021-01-01 11:59Z',130),
    ('feed','2021-01-01 12:02Z','2021-01-01 12:01Z',900)`)
  try {
    const { profits, failures } = await calculatePerpSeasonProfits(
      { ...args, userIds: ['passive'] },
      client
    )
    expect(failures).toEqual([])
    // M1,000 of exposure entered at 100: 10 * (130 - 115).
    expect(profits[0].profit).toBeCloseTo(150)
  } finally {
    await db.exec('delete from oracle_prices where price in (115,130,900)')
  }
})

it('publishes an in-flight ordinary score until rollover claims the season', async () => {
  await db.exec(`
    insert into users values ('funded');
    insert into leagues values (45,'funded',0,'{}');
    insert into leagues_season_end_times values (45,'2021-01-01 12:00Z','active');
    insert into contracts(id,mechanism,created_time,data) values
      ('ordinary','cpmm-1','2020-12-01','{"id":"ordinary","slug":"ordinary","visibility":"public","mechanism":"cpmm-1","outcomeType":"BINARY","pool":{"YES":100,"NO":100},"p":0.5,"resolution":"YES","resolutionTime":1609372800000}');
    insert into contract_bets values ('ordinary','funded','2020-12-15',10,110,
      '{"id":"bet","contractId":"ordinary","userId":"funded","amount":10,"shares":110,"outcome":"YES"}');
    insert into txns values ('funded',8,'{"data":{"contractId":"ordinary"}}','2020-12-15','UNIQUE_BETTOR_BONUS','M$');
  `)
  const runStartedBeforeCutoff = async () => {
    jest
      .mocked(getSeasonStartAndEnd)
      .mockResolvedValue({ ...args, status: 'active' })
    const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(+end - 1)
    try {
      await updateLeague(45)
    } finally {
      clock.mockRestore()
    }
  }
  await runStartedBeforeCutoff()
  const score = () =>
    query(
      'select mana_earned::int, mana_earned_breakdown from leagues where season=45'
    )
  expect(await score()).toEqual([
    {
      mana_earned: 178,
      mana_earned_breakdown: {
        profit: 100,
        UNIQUE_BETTOR_BONUS: 8,
        perp_profit: expect.closeTo(70, 8),
      },
    },
  ])
  await db.exec(
    "update leagues_season_end_times set status='processing' where season=45"
  )
  jest
    .mocked(getSeasonStartAndEnd)
    .mockResolvedValue({ ...args, status: 'processing' })
  await updateLeague(45, client)
  const final = await score()
  expect(final[0].mana_earned).toBe(178)
  // A stale live run would compute a different total after this correction.
  await db.exec("update txns set amount=999 where to_id='funded'")
  await runStartedBeforeCutoff()
  expect(await score()).toEqual(final)
})

const itWithTwoConnections = postgres ? it : it.skip
it('reuses settled opening marks for live scores and rereads both marks for payout', async () => {
  const seasonStart = +start + 1
  const live = {
    seasonStart,
    seasonEnd: Date.now() + 86400000,
    userIds: ['passive'],
  }
  const calculate = () => calculatePerpSeasonProfits(live, client)
  const before = markQueries
  const first = await calculate()
  expect(first.failures).toEqual([])
  expect(markQueries).toBe(before + 1)
  expect(await calculate()).toEqual(first)
  expect(markQueries).toBe(before + 1)
  await db.exec(`insert into contracts(id,data) values
    ('new-feed','{"id":"new-feed","oracleFeedId":"new-feed","oraclePrice":100}')`)
  try {
    await calculate()
    expect(markQueries).toBe(before + 2)
    await calculate()
    expect(markQueries).toBe(before + 3) // a missing mark remains retryable
    await calculatePerpSeasonProfits({ ...live, seasonEnd: +end }, client)
    expect(markQueries).toBe(before + 5)
  } finally {
    await db.exec("delete from contracts where id='new-feed'")
  }
})
itWithTwoConnections(
  'waits for a pre-cutoff open to commit and charges its fee exactly once',
  async () => {
    const pg = postgres!
    await pg.none(`
    insert into contracts(id,data) values
      ('crossing','{"id":"crossing","oracleFeedId":"flat","oraclePrice":100}');
    insert into oracle_prices values ('flat','2010-01-01','2010-01-01',100)
  `)
    const cutoff = await pg.tx(async (writer) => {
      await writer.none(`
      insert into contract_perp_positions(contract_id,user_id,size,cost_basis) values ('crossing','racer',1000,100);
      insert into contract_perp_events(contract_id,user_id,event_type,applied_ts,size_delta,cost_basis_delta,original_cost_basis_delta,data)
      values ('crossing','racer','open',statement_timestamp(),1000,100,100,'{"fee":5}')
    `)
      // PostgreSQL timestamps have finer precision than the league's milliseconds.
      await writer.one('select pg_sleep(0.01)')
      const { ms } = await writer.one(
        'select floor(extract(epoch from clock_timestamp()) * 1000)::bigint as ms'
      )
      expect(await isPerpLeagueCutoffSettled(pg, +ms)).toBe(false)
      return +ms
    })
    expect(await isPerpLeagueCutoffSettled(pg, cutoff)).toBe(true)
    const profit = async (seasonStart: number, seasonEnd: number) => {
      const result = await calculatePerpSeasonProfits(
        { userIds: ['racer'], seasonStart, seasonEnd },
        pg
      )
      expect(result.failures).toEqual([])
      return result.profits[0].profit
    }
    expect(await profit(+start, cutoff)).toBeCloseTo(-5)
    expect(await profit(cutoff, cutoff + 86400000)).toBeCloseTo(0)
  }
)

itWithTwoConnections(
  'refreshes a provisional opening price after its publisher commits',
  async () => {
    const pg = postgres!
    await pg.none(`
    insert into contracts(id,data) values
      ('carry','{"id":"carry","oracleFeedId":"publishing","oraclePrice":120}');
    insert into oracle_prices values ('publishing','2010-01-01','2010-01-01',100);
    insert into contract_perp_positions(contract_id,user_id,size,cost_basis) values ('carry','holder',1000,100)
  `)
    const profitSince = async (seasonStart: number) => {
      const result = await calculatePerpSeasonProfits(
        {
          seasonStart,
          seasonEnd: seasonStart + 86400000,
          userIds: ['holder'],
        },
        pg
      )
      expect(result.failures).toEqual([])
      return result.profits[0].profit
    }
    const cutoff = await pg.tx(async (publisher) => {
      await publisher.none(`insert into oracle_prices values
      ('publishing', statement_timestamp() + interval '1 minute', statement_timestamp(), 105)`)
      await publisher.one('select pg_sleep(0.01)')
      const { ms } = await publisher.one(
        'select floor(extract(epoch from clock_timestamp()) * 1000)::bigint as ms'
      )
      expect(await profitSince(+ms)).toBeCloseTo(200)
      return +ms
    })
    expect(await profitSince(cutoff)).toBeCloseTo(150)
    expect(await profitSince(cutoff)).toBeCloseTo(150)
  }
)
