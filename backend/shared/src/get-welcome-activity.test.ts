import { PGlite } from '@electric-sql/pglite'
import type { Request } from 'express'
import { getWelcomeActivity } from 'api/get-welcome-activity'
import { createSupabaseDirectClient } from 'shared/supabase/init'

jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))

it('combines complete history and recent trades once, with the stats exclusions', async () => {
  const db = new PGlite()
  const now = Date.parse('2022-01-04T10:31:10Z')
  try {
    await db.exec(`
      create table daily_stats(start_date date, bet_count numeric,contract_count numeric);
      insert into daily_stats select day,10,2 from generate_series('2021-12-17'::date,
        '2022-01-03'::date,interval '1 day') as day;
      create table contracts(created_time timestamptz);
      insert into contracts values ('2022-01-04T07:59Z'),('2022-01-04T08:00Z'),('2022-01-04T10:31Z');
      create table contract_bets(created_time timestamptz,is_redemption boolean,is_api boolean,amount numeric);
      insert into contract_bets values ('2022-01-04T07:59Z',false,false,1),
        ('2022-01-04T08:00Z',false,false,1),('2022-01-04T10:30Z',false,true,10),
        ('2022-01-04T10:31Z',false,true,0),('2022-01-04T10:31Z',true,false,5),
        ('2022-01-04T10:31:10Z',false,false,10);
    `)
    jest.mocked(createSupabaseDirectClient).mockReturnValue({
      tx: (fn: (tx: unknown) => Promise<unknown>) =>
        db.transaction((tx) =>
          fn({
            none: (sql: string) => tx.query(sql),
            manyOrNone: async (sql: string, params: string[]) =>
              (await tx.query(sql, params)).rows,
            one: async (sql: string, params: string[]) =>
              (await tx.query(sql, params)).rows[0],
          })
        ),
    } as ReturnType<typeof createSupabaseDirectClient>)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const read = () => getWelcomeActivity({}, undefined, {} as Request)
      const result = await Promise.all(Array.from({ length: 50 }, read))
      expect(result[0]).toMatchObject({
        total: { trades: 182, markets: 38 },
        today: { day: '2022-01-04', trades: 2, markets: 2 },
        recentTrades: 1,
      })
      expect(new Set(result).size).toBe(1)
      expect(createSupabaseDirectClient).toHaveBeenCalledTimes(3)
    } finally {
      clock.mockRestore()
    }
  } finally {
    await db.close()
  }
}, 30000)
