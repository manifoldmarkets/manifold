import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import {
  createSupabaseDirectClient,
  SupabaseDirectClientTimeout,
} from 'shared/supabase/init'
import { getPerpLeagueParticipants } from './league-participation'
import { calculatePerpSeasonProfits } from './season-profit'
import { updateLeague } from '../../../scheduler/src/jobs/update-league'
import { getSeasonStartAndEnd } from 'shared/supabase/leagues'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/leagues', () => ({
  getSeasonStartAndEnd: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))

const pgp = pgPromise()
const db = new PGlite()
const start = new Date('2020-12-01T12:00:00Z')
const end = new Date('2021-01-01T12:00:00Z')
const args = { seasonStart: +start, seasonEnd: +end }
const query = async (sql: string, params: unknown[] = []) =>
  (await db.query(pgp.as.format(sql, params))).rows
const client = {
  manyOrNone: query,
  one: async (sql: string, params: unknown[]) => (await query(sql, params))[0],
  none: query,
  map: async (sql: string, params: unknown[], fn: (row: unknown) => unknown) =>
    (await query(sql, params)).map(fn),
  tx: (_mode: unknown, run: (tx: unknown) => Promise<unknown>) => run(client),
} as unknown as SupabaseDirectClientTimeout

beforeAll(async () => {
  jest.mocked(createSupabaseDirectClient).mockReturnValue(client)
  await db.exec(`
    create table contracts(id text, mechanism text default 'perp', token text default 'MANA',
      visibility text default 'public', data jsonb);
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
  await db.close()
  pgp.end()
})

it('scores actual cash flows and positions at the published cutoff across funding and partial closes', async () => {
  const userIds = [
    'funded',
    'partial',
    'roundtrip',
    'late',
    'forced',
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
    passive: 100,
  })
})

it('qualifies executed trades and positions held at rollover on eligible perps only', async () => {
  expect((await getPerpLeagueParticipants(client, start, end)).sort()).toEqual([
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
