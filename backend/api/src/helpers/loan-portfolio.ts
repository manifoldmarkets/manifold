import { sumBy } from 'lodash'
import { Contract } from 'common/contract'
import { ContractMetric } from 'common/contract-metric'
import {
  filterLoanEquityMetrics,
  getPositionProb,
  getTotalLoan,
  keyContractsWithLiveAnswers,
  withoutNegativeLoans,
} from 'common/loans'
import { SupabaseDirectClient } from 'shared/supabase/init'
import {
  getUnresolvedContractMetricsContractsAnswers,
  getUnresolvedStatsForToken,
} from 'shared/update-user-portfolio-histories-core'

/**
 * What is owed on a user's positions, and the equity that leaves. The total and
 * daily limits of every loan go by these, in the endpoint that lends it and in
 * those that show what it would lend, so that they always agree.
 */
export const getLoanEquity = (
  metrics: ContractMetric[],
  contractsById: Record<string, Contract>
) => {
  const freeLoan = sumBy(metrics, (m) => m.loan ?? 0)
  const marginLoan = sumBy(metrics, (m) => m.marginLoan ?? 0)

  // Perps neither receive loans nor collateralize them, so they are left out.
  // The value is net of `loan`, what is owed on the positions it counts.
  const { value, loan } = getUnresolvedStatsForToken(
    'MANA',
    filterLoanEquityMetrics(metrics, contractsById).filter((m) =>
      getPositionProb(m, contractsById[m.contractId])
    ),
    contractsById
  )
  // Debt on a position that can't be valued (its answer is gone) still counts.
  // A negative loan on one, which is a mistake, must not add to the equity.
  const otherDebt = Math.max(0, sumBy(metrics, getTotalLoan) - loan)

  return {
    freeLoan,
    marginLoan,
    loanTotal: freeLoan + marginLoan,
    // Before loans.
    portfolioValue: value + loan,
    // After them. Limits based on this don't grow with what is borrowed. The
    // balance is not in it, since loans are taken against positions.
    equity: Math.max(0, value - otherDebt),
  }
}

/**
 * What a user's general margin loan is sized from: the positions they hold,
 * what they owe on them and the equity that leaves, all as of one moment.
 * get-next-loan-amount shows the limits and request-loan lends by them, so
 * both get them from here.
 */
export const getLoanPortfolio = async (
  pg: SupabaseDirectClient,
  userId: string
) => {
  const { metrics, contracts, answers } =
    await getUnresolvedContractMetricsContractsAnswers(pg, [userId], {
      oneSnapshot: true,
      exact: true,
      checkCollectable: true,
      skipUpdatedMetrics: true,
    })
  // Value answers at their live probability, not the copy on the contract.
  const contractsById = keyContractsWithLiveAnswers(contracts, answers)

  return {
    metrics,
    contracts,
    contractsById,
    // Equity and debt count the same loans. They come from the live metrics,
    // not the cached portfolio history.
    ...getLoanEquity(withoutNegativeLoans(metrics), contractsById),
  }
}
