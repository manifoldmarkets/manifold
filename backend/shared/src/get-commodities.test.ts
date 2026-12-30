import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

import { buildCommodities } from 'api/get-commodities'
import { aiBoardHistoryAt } from 'common/ai-board'
import { COMMODITY_ADDITIONS, COMMODITY_EXCLUSIONS } from 'common/commodities'
import { SupabaseDirectClient } from 'shared/supabase/init'

jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('shared/supabase/init', () => ({}))

it('checks visibility even on exceptions and loads thin markets, history and rising opens', async () => {
  const db = new PGlite()
  const pgp = pgPromise()
  const read = async (sql: string, params: unknown[]) =>
    (await db.query(pgp.as.format(sql, params))).rows
  const pg = {
    manyOrNone: read,
    one: async (sql: string, params: unknown[]) => (await read(sql, params))[0],
  } as unknown as SupabaseDirectClient
  try {
    await db.exec(`
      create function millis_to_ts(millis bigint) returns timestamptz language sql immutable as $$ select to_timestamp(millis / 1000.0) $$;
      create table contracts(id text,question text,group_slugs text[] default '{oil}',
        visibility text default 'public',deleted boolean default false,token text default 'MANA',
        resolution_time timestamptz,close_time timestamptz,home_page_score_adjustment int,
        home_page_score_adjustment_expires_at timestamptz,created_time timestamptz default '2026-02-02',
        outcome_type text default 'BINARY',mechanism text default 'cpmm-1',unique_bettor_count int default 2,
        data jsonb default '{"prob":0.98,"initialProbability":0.5,"probChanges":{"week":0.18}}');
      create table user_contract_interactions(id bigint,contract_id text,created_time timestamptz,name text);
      create table contract_bets(contract_id text,answer_id text,prob_after numeric,created_time timestamptz,is_redemption boolean);
      insert into contracts(id,question) values ('a','Will global peak oil production occur before 2029?'),('b','Will global peak oil production occur before 2030?');
      insert into contracts(id,question,group_slugs,visibility) values
        ('${COMMODITY_ADDITIONS[0]}','added','{}','public'),('${COMMODITY_ADDITIONS[1]}','private','{}','unlisted'),
        ('${COMMODITY_EXCLUSIONS[0]}','excluded','{oil}','public'),('test','test','{test,oil}','public'),('other','other','{energy}','public');
      insert into contracts(id,question,home_page_score_adjustment) values ('down','down',-1);
      insert into contracts(id,question,close_time) values ('closed','closed',now()-interval '1 day');
      insert into contracts(id,question,outcome_type,mechanism) values ('v2','choices','MULTIPLE_CHOICE','cpmm-multi-2');
      insert into user_contract_interactions values (1,'a',now(),'browse click'),(2,'b',now(),'click commodities market');
      insert into contract_bets values ('a',null,0.75,'2026-03-05',false),('a',null,0.10,'2026-03-06',true);
    `)
    const data = await buildCommodities(pg, Date.UTC(2026, 4, 10))
    expect(data.markets.map((m) => m.id).sort()).toEqual(
      ['a', 'b', COMMODITY_ADDITIONS[0], 'v2'].sort()
    )
    expect(data.trending).toEqual(['a'])
    expect(data.markets.find((m) => m.id === 'v2')?.prob).toBeUndefined()
    const a = data.markets.find((m) => m.id === 'a')
    expect(a).toMatchObject({ traders: 2, prob: 0.98, week: 18 })
    expect(
      data.times
        .slice(-4)
        .map((t) => aiBoardHistoryAt(a?.history, data.times.indexOf(t)))
    ).toEqual([undefined, 0.5, 0.75, 0.75])
  } finally {
    await db.close()
    pgp.end()
  }
}, 60000)
