import {
  READ_ONLY_REPEATABLE_MODE,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { chunk } from 'lodash'
import { log } from 'shared/utils'
import { DAY_MS } from 'common/util/time'
import { millisToTs } from 'common/supabase/utils'
import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'
import { updateUserPortfolioHistoriesCore } from './update-user-portfolio-histories-core'

export const recalculateAllUserPortfolios = async (
  pg: SupabaseDirectClient
) => {
  const allUserIdsWithInvestments = await pg.map(
    `
        select distinct u.id from users u
         join user_contract_metrics ucm on u.id = ucm.user_id
         join contracts c on ucm.contract_id = c.id
        where u.data->'lastBetTime' is not null
        and c.resolution_time is null;
    `,
    [],
    (r) => r.id as string
  )
  const chunks = chunk(allUserIdsWithInvestments, 500)
  let processed = 0
  const attemptsPerChunk: number[] = new Array(chunks.length).fill(0)
  const skippedChunks: number[] = []

  for (let i = 0; i < chunks.length; i++) {
    const userIds = chunks[i]
    let success = false
    let attempts = 0
    const maxAttemptsPerChunk = 3

    while (!success && attempts < maxAttemptsPerChunk) {
      try {
        await updateUserPortfolioHistoriesCore(userIds)
        success = true
        processed += userIds.length
        attemptsPerChunk[i] = attempts + 1
        log(
          `Processed chunk ${i + 1}/${chunks.length} (${processed} of ${
            allUserIdsWithInvestments.length
          } users) in ${attempts + 1} attempts`
        )
      } catch (error: any) {
        attempts++
        if (attempts === maxAttemptsPerChunk) {
          attemptsPerChunk[i] = attempts
          skippedChunks.push(i)
          log(
            `Skipping chunk ${i + 1}/${
              chunks.length
            } after ${maxAttemptsPerChunk} failed attempts. Error: ${
              error.message
            }`
          )
          break // Skip to next chunk
        }
        log(
          `Chunk ${i + 1}/${
            chunks.length
          }: Attempt ${attempts} failed, retrying... Error: ${error.message}`
        )
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempts))
      }
    }
  }

  const totalAttempts = attemptsPerChunk.reduce(
    (sum, attempts) => sum + attempts,
    0
  )
  const avgAttempts = totalAttempts / chunks.length
  log(
    `Completed processing. Results:\n` +
      `- Processed ${processed} of ${allUserIdsWithInvestments.length} users\n` +
      `- Average attempts per chunk: ${avgAttempts.toFixed(2)}\n` +
      `- Skipped chunks: ${skippedChunks.length} (${(
        (skippedChunks.length / chunks.length) *
        100
      ).toFixed(1)}%)`
  )
  if (skippedChunks.length > 0) {
    log(`Skipped chunk numbers: ${skippedChunks.map((i) => i + 1).join(', ')}`)
  }
}

// note this is missing amm liquidity
export const getManaSupplyEachDayBetweeen = async (
  pg: SupabaseDirectClient,
  startDate: number,
  numberOfDays: number
) => {
  const results = []

  for (let day = 0; day < numberOfDays; day++) {
    const start = startDate + day * DAY_MS
    const end = start + DAY_MS

    const filter = `filter (where (balance + spice_balance + investment_value > 0))`

    // claude generated - takes advantage of users table being much smaller than user_portfolio_history
    // this isn't strictly the same as getManaSupply since that uses the real user balances and gets the AMM liquidity. don't backfill more than you must.
    const userPortfolio = await pg.one(
      `with last_history as (
        select uph.* from
        users u left join lateral (
          select *
          from user_portfolio_history
          where user_id = u.id and ts <= millis_to_ts($1)
          order by ts desc
          limit 1
        ) uph on true
      )
      select
        sum(balance) as full_mana_balance,
        sum(balance) ${filter} as mana_balance,
        sum(spice_balance) as full_spice_balance,
        sum(spice_balance) ${filter} as spice_balance,
        sum(cash_balance) as full_cash_balance,
        sum(cash_balance) ${filter} as cash_balance,
        sum(investment_value) as full_mana_investment_value,
        sum(investment_value) ${filter} as mana_investment_value,
        sum(cash_investment_value) as cash_investment_value,
        sum(loan_total) as full_loan_total,
        sum(loan_total) ${filter} as loan_total
      from last_history
      where balance + spice_balance + investment_value > 0;
      `,
      [end],
      (r: any) => ({
        day: millisToTs(start),
        fullTotalManaValue:
          r.full_mana_balance +
          r.full_spice_balance +
          r.full_mana_investment_value,
        totalManaValue:
          r.mana_balance + r.spice_balance + r.mana_investment_value,
        totalCashValue: r.cash_balance + r.cash_investment_value,
        fullManaBalance: r.full_mana_balance,
        manaBalance: r.mana_balance,
        fullSpiceBalance: r.full_spice_balance,
        spiceBalance: r.spice_balance,
        fullCashBalance: r.full_cash_balance,
        cashBalance: r.cash_balance,
        fullManaInvestmentValue: r.full_mana_investment_value,
        manaInvestmentValue: r.mana_investment_value,
        cashInvestmentValue: r.cash_investment_value,
        fullLoanTotal: r.full_loan_total,
        loanTotal: r.loan_total,
      })
    )
    results.push(userPortfolio)
    console.log('fetched results for ', millisToTs(start))
  }
  return results
}

// Users' holdings and the pools', read in one snapshot: a transfer between a
// user and a pool while it reads is counted once, on one side.
export const getManaSupply = async (pg: SupabaseDirectClient) =>
  pg.tx({ mode: READ_ONLY_REPEATABLE_MODE }, (tx) => readManaSupply(tx))

const readManaSupply = async (pg: SupabaseDirectClient) => {
  const positiveFilter = `filter (where (u.balance + u.spice_balance + uphl.investment_value) > 0.0)`

  const userPortfolio = await pg.one(
    `select
      sum(u.balance + u.spice_balance + uphl.investment_value) as full_total_mana_value,
      sum(greatest(0, u.balance + u.spice_balance + uphl.investment_value)) as total_mana_value,
      sum(u.cash_balance + uphl.cash_investment_value) as total_cash_value,
      sum(u.balance) as full_mana_balance,
      sum(u.balance) ${positiveFilter} as mana_balance,
      sum(u.spice_balance) as full_spice_balance,
      sum(u.spice_balance) ${positiveFilter} as spice_balance,
      sum(u.cash_balance) as cash_balance,
      sum(uphl.investment_value) as full_investment_value,
      sum(uphl.investment_value) ${positiveFilter} as mana_investment_value,
      sum(uphl.cash_investment_value) as cash_investment_value,
      sum(uphl.loan_total) as full_loan_total,
      sum(uphl.loan_total) ${positiveFilter} as loan_total
    from users u
    left join user_portfolio_history_latest uphl on u.id = uphl.user_id`,
    undefined,
    (r: any) => ({
      fullTotalManaValue: r.full_total_mana_value,
      totalManaValue: r.total_mana_value,
      totalCashValue: r.total_cash_value,
      fullManaBalance: r.full_mana_balance,
      manaBalance: r.mana_balance,
      fullSpiceBalance: r.full_spice_balance,
      spiceBalance: r.spice_balance,
      cashBalance: r.cash_balance,
      fullInvestmentValue: r.full_investment_value,
      manaInvestmentValue: r.mana_investment_value,
      cashInvestmentValue: r.cash_investment_value,
      fullLoanTotal: r.full_loan_total,
      loanTotal: r.loan_total,
    })
  )

  const liquidity = await getAMMLiquidity(pg)

  const totalManaValue = userPortfolio.totalManaValue + liquidity.mana
  const totalCashValue = userPortfolio.totalCashValue + liquidity.cash
  return {
    ...userPortfolio,
    ammManaLiquidity: liquidity.mana,
    ammCashLiquidity: liquidity.cash,
    totalManaValue,
    totalCashValue,
  }
}

// What the pools of open markets hold, and the pending liquidity not yet in
// them: binary markets' pools and pending, open answers' pools and pending
// (a resolved answer of an independent market has paid out), and a multiple
// choice market's pending subsidy. Count every pending answer hold, even on
// a deleted market, until it becomes pool liquidity or is refunded. One
// statement sees a hold or the resulting pool, never both.
const getAMMLiquidity = async (pg: SupabaseDirectClient) => {
  const totals = await pg.manyOrNone<{ sum: number; token: 'MANA' | 'CASH' }>(
    `with binary_pools as (
      select token,
        (data->>'prob')::numeric * (data->'pool'->>'YES')::numeric
          + (1 - (data->>'prob')::numeric) * (data->'pool'->>'NO')::numeric
          + coalesce((data->>'subsidyPool')::numeric, 0) as value
      from contracts
      where resolution is null and mechanism = 'cpmm-1'
        and not coalesce(deleted, false)
    ),
    answer_pools as (
      select c.token,
        a.prob * a.pool_yes + (1 - a.prob) * a.pool_no
          + coalesce(a.subsidy_pool, 0) as value
      from answers a join contracts c on a.contract_id = c.id
      where c.resolution is null and a.resolution is null
        and not coalesce(c.deleted, false)
    ),
    market_pending as (
      select token, coalesce((data->>'subsidyPool')::numeric, 0) as value
      from contracts
      where resolution is null and mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
        and not coalesce(deleted, false)
    )
    select token, sum(value) as sum
    from (
      select * from binary_pools
      union all select * from answer_pools
      union all select * from market_pending
      union all select 'MANA' as token, amount as value
        from pending_answers where status = 'pending'
    ) held
    group by token`,
    []
  )
  const total = (token: 'MANA' | 'CASH') =>
    totals.find((t) => t.token === token)?.sum || 0
  return { mana: total('MANA'), cash: total('CASH') }
}
