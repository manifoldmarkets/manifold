import { sumBy } from 'lodash'
import {
  filterLoanEquityMetrics,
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
    })
  // Value answers at their live probability, not the copy on the contract.
  const contractsById = keyContractsWithLiveAnswers(contracts, answers)

  // Equity and debt count the same loans. They come from the live metrics, not
  // the cached portfolio history.
  const debtMetrics = withoutNegativeLoans(metrics)
  const freeLoan = sumBy(debtMetrics, (m) => m.loan ?? 0)
  const marginLoan = sumBy(debtMetrics, (m) => m.marginLoan ?? 0)

  // Perps neither receive loans nor collateralize them, so they are left out.
  // The value is net of `loan`, what is owed on the positions it could value.
  const { value, loan } = getUnresolvedStatsForToken(
    'MANA',
    filterLoanEquityMetrics(debtMetrics, contractsById),
    contractsById
  )
  // Debt on a position with no value (its answer is gone) still counts.
  const otherDebt = sumBy(debtMetrics, getTotalLoan) - loan

  return {
    metrics,
    contracts,
    contractsById,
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
