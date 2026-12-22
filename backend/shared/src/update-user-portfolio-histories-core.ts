import {
  createSupabaseDirectClient,
  READ_ONLY_REPEATABLE_MODE,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import {
  getUsers,
  isProd,
  log,
  prefixedContractColumnsToSelect,
} from 'shared/utils'
import { compact, Dictionary, groupBy, sortBy, sumBy, uniq } from 'lodash'
import {
  Contract,
  ContractToken,
  CPMMMultiContract,
  isMultiCpmm,
  MarketContract,
} from 'common/contract'
import {
  calculateProfitMetricsAtProbOrCancel,
  calculateUpdatedMetricsForContracts,
} from 'common/calculate-metrics'
import { buildArray } from 'common/util/array'

import { convertPortfolioHistory } from 'common/supabase/portfolio-metrics'
import { PortfolioMetrics } from 'common/portfolio-metrics'
import { ContractMetric } from 'common/contract-metric'
import { Row } from 'common/supabase/utils'
import { bulkInsert } from 'shared/supabase/utils'
import { type User } from 'common/user'
import { convertAnswer, convertContract } from 'common/supabase/contracts'
import { Answer } from 'common/answer'
import { Collectable, ExactDebt, ExactProb, hasValidShares } from 'common/loans'
import {
  renderSql,
  select,
  from,
  join,
  leftJoin,
  where,
} from './supabase/sql-builder'
import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'

const userToPortfolioMetrics: {
  [userId: string]: {
    currentPortfolio: PortfolioMetrics | undefined
  }
} = {}
type RankedContractMetric = ContractMetric & { isRanked: boolean }

export async function updateUserPortfolioHistoriesCore(userIds?: string[]) {
  const LIMIT = isProd() ? 400 : 10

  const now = Date.now()
  const pg = createSupabaseDirectClient()

  log('Loading active users...')
  const random = Math.random()
  const activeUserIds = userIds?.length
    ? userIds
    : await pg.map(
        `
      select distinct users.id, uph.last_calculated
      from users
        left join user_portfolio_history_latest uph on uph.user_id = users.id
      where (
      users.id in (
           select distinct user_id from user_contract_interactions
           where created_time > now() - interval '6 weeks'
       ) or
       (users.data -> 'lastBetTime')::bigint > ts_to_millis(now() - interval '6 weeks')
       or
       ($1 < 0.05 and id in (
           select distinct users.id from users
            join user_contract_metrics on users.id = user_contract_metrics.user_id
            join contracts on user_contract_metrics.contract_id = contracts.id
             where contracts.resolution_time is null
             and user_contract_metrics.has_shares = true
      ))
    )
        order by uph.last_calculated nulls first limit $2`,
        [random, LIMIT],
        (r) => r.id as string
      )

  log(`Loaded ${activeUserIds.length} active users.`)

  const userIdsNeedingUpdate = activeUserIds.filter(
    (id) => !userToPortfolioMetrics[id]?.currentPortfolio
  )

  if (userIdsNeedingUpdate.length > 0) {
    log(
      `Fetching portfolio metrics for ${
        userIdsNeedingUpdate.length
      } users. Already have metrics for ${
        Object.keys(userToPortfolioMetrics).length
      } users.`
    )
    const userIdsMissingPortfolio = activeUserIds.filter(
      (id) => !userToPortfolioMetrics[id]?.currentPortfolio
    )
    log(
      `Loading current portfolio snapshot for ${userIdsMissingPortfolio.length} users...`
    )
    // We recalculate the portfolio every run per user, so we don't need to ever query it more than once
    const currentPortfolios = await getPortfolioSnapshot(
      pg,
      userIdsMissingPortfolio
    )
    log(`Loaded current portfolio snapshot.`)
    for (const userId of userIdsNeedingUpdate) {
      userToPortfolioMetrics[userId] = {
        currentPortfolio:
          currentPortfolios[userId] ??
          userToPortfolioMetrics[userId]?.currentPortfolio,
      }
    }
  }

  log('Loading metrics, contracts, answers, and users...')
  // A resolution between reads can leave a metric or answer without its
  // contract. A sale between reads can count both the shares and the proceeds.
  // Read positions and user balances from the same snapshot.
  const { metrics, contracts, answers, users } = await pg.tx(
    { mode: READ_ONLY_REPEATABLE_MODE },
    async (tx) => {
      const positions = await getUnresolvedContractMetricsContractsAnswers(
        tx,
        activeUserIds
      )
      const users = await getUsers(activeUserIds, tx)
      return { ...positions, users }
    }
  )
  log(`Loaded ${metrics.length} metrics.`)
  log(`Loaded ${contracts.length} contracts and their answers.`)

  const contractsById = Object.fromEntries(contracts.map((c) => [c.id, c]))
  const answersByContractId = groupBy(answers, (a) => a.contractId)
  for (const [contractId, answers] of Object.entries(answersByContractId)) {
    // eslint-disable-next-line no-extra-semi
    ;(contractsById[contractId] as CPMMMultiContract).answers = sortBy(
      answers,
      (a) => a.index
    )
  }

  const currentMetricsByUserId = groupBy(metrics, (m) => m.userId)

  const portfolioUpdates = [] as Omit<Row<'user_portfolio_history'>, 'id'>[]

  log('Computing portfolio updates...')
  for (const user of users) {
    const userMetrics = currentMetricsByUserId[user.id] ?? []
    const { currentPortfolio } = userToPortfolioMetrics[user.id]
    const { balance, totalDeposits } = user
    const { value: rankedManaPayouts } = getUnresolvedStatsForToken(
      'MANA',
      userMetrics.filter((m) => m.isRanked),
      contractsById
    )
    const { invested: unrankedManaInvested, loan: unrankedManaLoan } =
      getUnresolvedStatsForToken(
        'MANA',
        userMetrics.filter((m) => !m.isRanked),
        contractsById
      )
    const newPortfolio = {
      ...calculateNewPortfolioMetricsWithContractMetrics(
        user,
        contractsById,
        userMetrics
      ),
      // TODO: we still have to subtract resolved unranked (profit-invested) from balance
      profit:
        rankedManaPayouts +
        balance +
        // unranked mana invested is equivalent to balance
        unrankedManaInvested -
        unrankedManaLoan -
        totalDeposits,
    }

    const didPortfolioChange =
      currentPortfolio === undefined ||
      currentPortfolio.balance !== newPortfolio.balance ||
      currentPortfolio.cashBalance !== newPortfolio.cashBalance ||
      currentPortfolio.spiceBalance !== newPortfolio.spiceBalance ||
      currentPortfolio.totalDeposits !== newPortfolio.totalDeposits ||
      currentPortfolio.totalCashDeposits !== newPortfolio.totalCashDeposits ||
      currentPortfolio.investmentValue !== newPortfolio.investmentValue ||
      currentPortfolio.cashInvestmentValue !==
        newPortfolio.cashInvestmentValue ||
      currentPortfolio.loanTotal !== newPortfolio.loanTotal ||
      currentPortfolio.profit !== newPortfolio.profit

    if (didPortfolioChange) {
      portfolioUpdates.push({
        user_id: user.id,
        ts: new Date(newPortfolio.timestamp).toISOString(),
        investment_value: newPortfolio.investmentValue,
        cash_investment_value: newPortfolio.cashInvestmentValue,
        balance: newPortfolio.balance,
        spice_balance: newPortfolio.spiceBalance,
        cash_balance: newPortfolio.cashBalance,
        total_deposits: newPortfolio.totalDeposits,
        total_cash_deposits: newPortfolio.totalCashDeposits,
        loan_total: newPortfolio.loanTotal,
        profit: newPortfolio.profit,
      })
      userToPortfolioMetrics[user.id].currentPortfolio = newPortfolio
    }
  }

  const userIdsNotWritten = activeUserIds.filter(
    (id) => !portfolioUpdates.some((p) => p.user_id === id)
  )
  log('Writing updates and inserts...')
  await Promise.all(
    buildArray(
      portfolioUpdates.length > 0 &&
        bulkInsert(pg, 'user_portfolio_history', portfolioUpdates)
          .catch((e) => log.error('Error inserting user portfolio history', e))
          .then(() =>
            log('Finished creating Supabase portfolio history entries...')
          ),
      userIdsNotWritten.length > 0 &&
        pg.query(
          `update user_portfolio_history_latest set last_calculated = $1 where user_id in ($2:list)`,
          [new Date(now).toISOString(), userIdsNotWritten]
        )
    )
  )

  // await revalidateStaticProps('/leaderboards')

  log('Done.')
}

// Whether a new loan on the position would be collected (see Collectable).
// Trades find a position by the copy of its ids in its data, and write to the
// row that has those as its own. So they have to be this row's, and no other
// row may have them. A trade doesn't find one without an answerId, not even
// null, and starts it over without its loans.
//
// Only binary and multiple choice markets collect loans when they resolve. A
// multiple choice one can't without its copy of its answers. A binary position
// has no answer. A few have a stray second row that does, and then a trigger
// (update_null_answer_metrics) overwrites the loans of the first with those of
// the second.
const COLLECTABLE_SQL = `(
  ucm.data->'userId' = to_jsonb(ucm.user_id)
  and ucm.data->'contractId' = to_jsonb(ucm.contract_id)
  and ucm.data->'answerId' = coalesce(to_jsonb(ucm.answer_id), 'null')
  and count(*) over (
    partition by ucm.data->>'userId', ucm.data->>'contractId',
      ucm.data->>'answerId'
  ) = 1
  and c.data->'id' = to_jsonb(c.id)
  and case
    when c.mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
      then a.contract_id = c.id and c.data ? 'answers'
    when c.mechanism = 'cpmm-1' then not exists (
      select 1 from user_contract_metrics other
      where other.user_id = ucm.user_id
        and other.contract_id = ucm.contract_id
        and other.answer_id is not null
    )
  end
) is true`

export const getUnresolvedContractMetricsContractsAnswers = async (
  pg: SupabaseDirectClient,
  userIds: string[],
  options: {
    // Reads everything as of one moment, in any transaction. Without it, and
    // outside a repeatable-read transaction, trades can land between the three
    // queries: the prices of a market and of an answer may never have held
    // together.
    oneSnapshot?: boolean
    // Gives what is owed on each position and each answer's probability as
    // the decimals the database holds, too. Leaves out answers whose
    // probability is missing or isn't from 0 to 1.
    exact?: boolean
    // Says for each position whether a loan on it would be collected. Goes by
    // the rows' own ids, as writing a loan does, not the copies in their data.
    checkCollectable?: boolean
    // Leaves updatedMetricsByContract empty. Working it out throws if any
    // position has no shares, or its market no copy of its answers.
    skipUpdatedMetrics?: boolean
  } = {}
): Promise<{
  metrics: (RankedContractMetric & ExactDebt & Collectable)[]
  contracts: MarketContract[]
  answers: (Answer & ExactProb)[]
  updatedMetricsByContract: Dictionary<Omit<ContractMetric, 'id'>[]>
}> => {
  const sharedClauses = [
    where('ucm.user_id in ($1:list)'),
    where('c.resolution_time is null'),
    where('(a is null or a.resolution_time is null)'),
    where(
      `case when c.mechanism in ${MULTI_CPMM_MECHANISMS_SQL} then ucm.answer_id is not null else true end`
    ),
  ]
  const metricsSql = renderSql(
    select(
      `ucm.data, ucm.loan, ucm.margin_loan, coalesce((c.data->'isRanked')::boolean, true) as is_ranked`
    ),
    options.exact && select('(ucm.loan + ucm.margin_loan)::text as exact_debt'),
    options.checkCollectable &&
      select(
        `ucm.user_id, ucm.contract_id, ucm.answer_id, ${COLLECTABLE_SQL} as collectable`
      ),
    from('user_contract_metrics ucm'),
    join('contracts as c on ucm.contract_id = c.id'),
    leftJoin('answers as a on ucm.answer_id = a.id'),
    ...sharedClauses
  )
  const contractsSql = renderSql(
    select(`distinct on (c.id) ${prefixedContractColumnsToSelect}`),
    options.checkCollectable && select('c.id as own_id'),
    from('contracts as c'),
    join('user_contract_metrics ucm on ucm.contract_id = c.id'),
    leftJoin('answers as a on ucm.answer_id = a.id'),
    ...sharedClauses
  )
  const answersSql = renderSql(
    select('distinct on (a.id) a.*'),
    options.exact && select('a.prob::text as exact_prob'),
    from('answers as a'),
    join('user_contract_metrics ucm on ucm.answer_id = a.id'),
    join('contracts as c on ucm.contract_id = c.id'),
    ...sharedClauses,
    options.exact && where('a.prob between 0 and 1')
  )

  const results = options.oneSnapshot
    ? await multiInOneStatement(
        pg,
        [metricsSql, contractsSql, answersSql],
        [userIds]
      )
    : await pg.multi(
        `
    ${metricsSql};
    ${contractsSql};
    ${answersSql};
    `,
        [userIds]
      )
  // A market can't resolve while a position on it has no valid shares.
  const stuckContractIds = new Set(
    options.checkCollectable
      ? results[0]
          .filter((r) => !hasValidShares(r.data))
          .map((r) => r.contract_id)
      : []
  )
  const allMetrics = results[0].map(
    (r) =>
      ({
        ...r.data,
        loan: r.loan ?? r.data.loan ?? 0,
        marginLoan: r.margin_loan ?? r.data.marginLoan ?? 0,
        isRanked: r.is_ranked,
        ...(options.exact && { exactDebt: r.exact_debt ?? undefined }),
        ...(options.checkCollectable && {
          userId: r.user_id,
          contractId: r.contract_id,
          answerId: r.answer_id,
          collectable: r.collectable && !stuckContractIds.has(r.contract_id),
        }),
      } as RankedContractMetric & ExactDebt & Collectable)
  )
  const contracts = results[1].map((r) => {
    const contract = convertContract<MarketContract>(r)
    if (!options.checkCollectable) return contract
    return {
      ...contract,
      id: r.own_id as string,
      // Looking for an answer in a broken copy of them could throw.
      ...(isMultiCpmm(contract) && { answers: compact(contract.answers) }),
    }
  })
  const loadedContractIds = new Set(contracts.map((c) => c.id))
  // Callers that run this on their own connection without oneSnapshot get
  // no snapshot guarantee, so never hand back a metric or answer whose
  // contract did not come with it: the consumers index contractsById and
  // would throw. Under the scheduler's repeatable-read transaction this does
  // not fire.
  const orphanMetrics = allMetrics.filter(
    (m) => !loadedContractIds.has(m.contractId)
  )
  const allAnswers = results[2].map((r): Answer & ExactProb => ({
    ...convertAnswer(r),
    ...(options.exact && { exactProb: r.exact_prob ?? undefined }),
  }))
  const orphanAnswers = allAnswers.filter(
    (a) => !loadedContractIds.has(a.contractId)
  )
  if (orphanMetrics.length > 0 || orphanAnswers.length > 0) {
    log.warn(
      `Dropping ${orphanMetrics.length} metric(s) and ${orphanAnswers.length} answer(s) whose contract changed between reads`,
      {
        contractIds: uniq([
          ...orphanMetrics.map((m) => m.contractId),
          ...orphanAnswers.map((a) => a.contractId),
        ]),
      }
    )
  }
  const metrics = allMetrics.filter((m) => loadedContractIds.has(m.contractId))
  const answers = allAnswers.filter((a) => loadedContractIds.has(a.contractId))
  if (metrics.length === 0) {
    return {
      metrics: [],
      contracts: [],
      answers: [],
      updatedMetricsByContract: {},
    }
  }
  // Index once instead of scanning every metric again for each contract.
  const metricsByContractId = groupBy(metrics, (m) => m.contractId)
  const contractsWithMetrics = contracts.map((c) => ({
    contract: c,
    metrics: Object.prototype.hasOwnProperty.call(metricsByContractId, c.id)
      ? metricsByContractId[c.id]
      : [],
  }))
  const { metricsByContract } = calculateUpdatedMetricsForContracts(
    options.skipUpdatedMetrics ? [] : contractsWithMetrics
  )

  return {
    metrics,
    contracts,
    answers,
    updatedMetricsByContract: metricsByContract,
  }
}

// Like pg.multi, but as a single statement, which always sees one snapshot.
// The rows come as JSON: same numbers, with timestamps as ISO strings.
const multiInOneStatement = async (
  pg: SupabaseDirectClient,
  queries: string[],
  values: unknown[]
): ReturnType<SupabaseDirectClient['multi']> => {
  const rows = await pg.manyOrNone(
    queries
      .map(
        (query, i) =>
          `select ${i} as query, row_to_json(q) as row from (${query}) q`
      )
      .join('\nunion all\n'),
    values
  )
  return queries.map((_, i) =>
    rows.filter((r) => r.query === i).map((r) => r.row)
  )
}

const getPortfolioSnapshot = async (
  pg: SupabaseDirectClient,
  userIds: string[]
) => {
  if (userIds.length === 0) {
    return {}
  }
  return Object.fromEntries(
    await pg.map(
      `select *
      from user_portfolio_history_latest
      where user_id in ($1:list)
      order by user_id, ts desc`,
      [userIds],
      (r) => [r.user_id as string, convertPortfolioHistory(r)]
    )
  )
}

export const getUnresolvedStatsForToken = (
  token: ContractToken,
  contractMetrics: ContractMetric[],
  contractsById: { [k: string]: Contract }
) => {
  // Note: returned value is net of loans (payout minus free + margin loans).
  const metrics = contractMetrics.map((cm) => {
    const contract = contractsById[cm.contractId] as MarketContract
    if (contract.token !== token) {
      return { value: 0, invested: 0, dailyProfit: 0, loan: 0 }
    }
    if (contract.isResolved) {
      return {
        value: 0,
        invested: 0,
        dailyProfit: cm.from?.day?.profit ?? 0,
        loan: 0,
      }
    }

    // Perps: the engine already writes an authoritative synthetic metric
    // row with payout (current position value at oracle price) and invested
    // (gross originalCostBasis). Just plumb those through; perps are never
    // eligible for loans so loan=0. `MarketContract` doesn't include
    // PerpContract, so we widen through `Contract` for the check.
    if ((contract as Contract).mechanism === 'perp') {
      return {
        value: cm.payout ?? 0,
        invested: cm.invested ?? 0,
        dailyProfit: cm.from?.day?.profit ?? 0,
        loan: 0,
      }
    }

    // ignore summary metrics
    if (isMultiCpmm(contract)) {
      if (!cm.answerId)
        return { value: 0, invested: 0, dailyProfit: 0, loan: 0 }
      const answer = contract.answers.find((a) => a.id === cm.answerId)
      // Might not get an answer if it's not denormalized and resolved already, (excluded by the sql query)
      if (!answer || answer.resolutionTime)
        return {
          value: 0,
          invested: 0,
          dailyProfit: cm.from?.day?.profit ?? 0,
          loan: 0,
        }
      // Include both free loans and margin loans
      const totalLoan = (cm.loan ?? 0) + (cm.marginLoan ?? 0)
      return {
        value:
          calculateProfitMetricsAtProbOrCancel(answer.prob, cm).payout -
          totalLoan,
        invested: cm.invested ?? 0,
        dailyProfit: cm.from?.day?.profit ?? 0,
        loan: totalLoan,
      }
    }

    // Include both free loans and margin loans
    const totalLoan = (cm.loan ?? 0) + (cm.marginLoan ?? 0)
    return {
      value:
        calculateProfitMetricsAtProbOrCancel(contract.prob, cm).payout -
        totalLoan,
      invested: cm.invested ?? 0,
      dailyProfit: cm.from?.day?.profit ?? 0,
      loan: totalLoan,
    }
  })

  return {
    value: sumBy(metrics, (m) => m.value),
    invested: sumBy(metrics, (m) => m.invested),
    dailyProfit: sumBy(metrics, (m) => m.dailyProfit),
    loan: sumBy(metrics, (m) => m.loan),
  }
}

export const calculateNewPortfolioMetricsWithContractMetrics = (
  user: User,
  contractsById: { [k: string]: Contract },
  contractMetrics: ContractMetric[]
) => {
  const cashPayouts = getUnresolvedStatsForToken(
    'CASH',
    contractMetrics,
    contractsById
  ).value
  const manaPayouts = getUnresolvedStatsForToken(
    'MANA',
    contractMetrics,
    contractsById
  ).value
  // Sum both free loans (loan) and margin loans (marginLoan)
  const loanTotal = sumBy(
    contractMetrics,
    (cm) => (cm.loan ?? 0) + (cm.marginLoan ?? 0)
  )
  return {
    investmentValue: manaPayouts,
    cashInvestmentValue: cashPayouts,
    balance: user.balance,
    cashBalance: user.cashBalance,
    spiceBalance: user.spiceBalance,
    totalDeposits: user.totalDeposits,
    totalCashDeposits: user.totalCashDeposits,
    loanTotal,
    timestamp: Date.now(),
    userId: user.id,
  }
}
