import { calculateUpdatedMetricsForContracts } from 'common/calculate-metrics'
import { MarketContract } from 'common/contract'
import { ContractMetric, isSummary } from 'common/contract-metric'
import { convertContract } from 'common/supabase/contracts'
import { Dictionary, mapValues, pick } from 'lodash'
import { getContractPrivacyWhereSQLFilter } from 'shared/supabase/contracts'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { prefixedContractColumnsToSelect } from 'shared/utils'
import { APIHandler } from './helpers/endpoint'
import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'

export const getUserContractMetricsWithContracts: APIHandler<
  'get-user-contract-metrics-with-contracts'
> = async (props, auth) => {
  const { userId, limit, offset = 0, perAnswer = false, order } = props
  const visibilitySQL = getContractPrivacyWhereSQLFilter(
    auth?.uid,
    'c.id',
    undefined,
    auth?.creds?.kind === 'jwt'
  )
  const pg = createSupabaseDirectClient()
  const metricFilterSQL = `(c.mechanism not in ${MULTI_CPMM_MECHANISMS_SQL} or ucm.answer_id is not null)`
  const rankedOrderBySQL =
    order === 'profit' ? `total_profit desc` : `last_bet_time desc nulls last`
  const finalOrderBySQL =
    order === 'profit'
      ? `rc.total_profit desc`
      : `rc.last_bet_time desc nulls last`
  const q = `
        with ranked_contracts as (
          select
            c.id as contract_id,
            sum(ucm.profit) as total_profit,
            max((ucm.data->>'lastBetTime')::bigint) as last_bet_time
          from contracts c
          join user_contract_metrics ucm on c.id = ucm.contract_id
          where $4:raw
            and ucm.user_id = $1
            and ${metricFilterSQL}
          group by c.id
          order by ${rankedOrderBySQL}
          offset $2 limit $3
        )
        select
          (select row_to_json(t) from (select ${prefixedContractColumnsToSelect}) t) as contract,
          jsonb_agg(ucm.data) as metrics
        from ranked_contracts rc
        join contracts c on c.id = rc.contract_id
        join user_contract_metrics ucm on ucm.contract_id = rc.contract_id
        where ucm.user_id = $1
          and ${metricFilterSQL}
        group by c.id, rc.total_profit, rc.last_bet_time
        order by ${finalOrderBySQL}
      `
  // visibilitySQL is already-formatted SQL with the viewer's id in it; :raw
  // inserts it without re-scanning it for placeholders.
  const results = await pg.map(
    q,
    [userId, offset, limit, visibilitySQL],
    (row) => ({
      contract: convertContract<MarketContract>(row.contract),
      metrics: row.metrics as ContractMetric[],
    })
  )

  const { metricsByContract: allMetrics } =
    calculateUpdatedMetricsForContracts(results)
  const metricsByContract = mapValues(allMetrics, (metrics) =>
    perAnswer ? metrics : metrics.filter((m) => isSummary(m))
  ) as Dictionary<ContractMetric[]>

  const contracts = results.map((r) =>
    pick(r.contract, [
      'id',
      'question',
      'creatorName',
      'creatorUsername',
      'creatorId',
      'slug',
      'resolutionTime',
      'closeTime',
      'token',
      'mechanism',
      'outcomeType',
      'isResolved',
      'resolution',
      'resolutions',
      'answers',
      'volume24Hours',
      'totalLiquidity',
      'probChanges',
      'prob',
      'pool',
      'p',
      'min',
      'max',
      'isLogScale',
      'unit',
      // Official sports league labels in the profile bets table.
      'sportsEventId',
      'sportsLeague',
      // Perp fields ('perp' mechanism): the profile table shows the oracle
      // price where CPMM rows show prob, and marks position PnL against it.
      'oraclePrice',
      'oraclePriceTime',
      'poolLong',
      'poolShort',
      'maxLeverage',
    ])
  )

  return {
    metricsByContract,
    // NOTE: this only returns the currently used contract props to save on bandwidth
    contracts: contracts as MarketContract[],
  }
}
