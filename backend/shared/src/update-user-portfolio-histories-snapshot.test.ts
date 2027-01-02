import { PGlite } from '@electric-sql/pglite'
import { getDefaultMetric } from 'common/calculate-metrics'
import * as init from './supabase/init'
import { updateUserPortfolioHistoriesCore } from './update-user-portfolio-histories-core'
import * as utils from './utils'

afterEach(() => jest.restoreAllMocks())

it('records the position or the sale proceeds exactly once', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create table users (id text, balance int, cash_balance int, spice_balance int,
        total_deposits int, total_cash_deposits int);
      create table contracts (id text, data jsonb, mechanism text, token text,
        resolution_time timestamptz, importance_score int, home_page_score_adjustment int,
        home_page_score_adjustment_expires_at timestamptz, freshness_score int,
        conversion_score int, view_count int, boosted boolean, daily_score int);
      create table answers (id text, resolution_time timestamptz);
      create table user_contract_metrics (user_id text, contract_id text,
        answer_id text, data jsonb, loan int, margin_loan int);
      create table user_portfolio_history (id serial, user_id text, ts timestamp,
        balance int, cash_balance int, spice_balance int, total_deposits int,
        total_cash_deposits int, investment_value int, cash_investment_value int,
        loan_total int, profit int);
      create view user_portfolio_history_latest as select * from user_portfolio_history;

      insert into users values ('seller', 60, 0, 0, 100, 0);
      insert into contracts (id, mechanism, token, data) values
        ('market', 'cpmm-1', 'MANA',
         '{"id":"market","mechanism":"cpmm-1","outcomeType":"BINARY","prob":0.5}');
    `)
    await db.query(
      `insert into user_contract_metrics (user_id, contract_id, data)
       values ('seller', 'market', $1)`,
      [
        {
          ...getDefaultMetric('seller', 'market', null),
          totalShares: { YES: 80, NO: 0 },
          invested: 40,
          totalAmountInvested: 40,
        },
      ]
    )

    const map = async <R, T>(
      sql: string,
      args: unknown[],
      convert: (r: R) => T
    ) => (await db.query<R>(init.pgp.as.format(sql, args))).rows.map(convert)
    const reader = {
      map: jest.fn(map),
      multi: async (sql: string, args: unknown[]) =>
        (await db.exec(init.pgp.as.format(sql, args))).map((r) => r.rows),
    }
    let sold = false
    const client = {
      map,
      many: async (sql: string) => (await db.query(sql)).rows,
      tx: async <T>(
        { mode }: { mode: typeof init.READ_ONLY_REPEATABLE_MODE },
        read: (tx: typeof reader) => Promise<T>
      ) => {
        expect(mode.begin()).toMatch(
          /isolation level repeatable read read only/i
        )
        await db.exec(mode.begin())
        const result = await read(reader)
        await db.exec('commit')
        // PGlite has one connection. Commit the sale as soon as the snapshot
        // releases it, before the caller can read a balance outside the transaction.
        if (!sold) {
          await db.exec(`begin;
            update users set balance = balance + 40 where id = 'seller';
            update user_contract_metrics set data = data ||
              '{"totalShares":{"YES":0,"NO":0},"invested":0,"totalAmountSold":40}'::jsonb
              where user_id = 'seller' and contract_id = 'market';
            commit;`)
          sold = true
        }
        return result
      },
    }
    jest.spyOn(utils, 'isProd').mockReturnValue(false)
    jest
      .spyOn(init, 'createSupabaseDirectClient')
      .mockReturnValue(
        client as unknown as ReturnType<typeof init.createSupabaseDirectClient>
      )

    await updateUserPortfolioHistoriesCore(['seller'])
    await updateUserPortfolioHistoriesCore(['seller'])
    const history = await db.query(`
      select balance, investment_value, balance + investment_value as net_worth, profit
      from user_portfolio_history where user_id = 'seller' order by id
    `)
    expect(history.rows).toEqual([
      { balance: 60, investment_value: 40, net_worth: 100, profit: 0 },
      { balance: 100, investment_value: 0, net_worth: 100, profit: 0 },
    ])
    expect(reader.map).toHaveBeenCalledTimes(2)
  } finally {
    await db.close()
  }
}, 60_000)
