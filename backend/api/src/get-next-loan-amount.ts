import { type APIHandler } from './helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getUser } from 'shared/utils'
import {
  canClaimDailyFreeLoan,
  calculateTotalFreeLoanAvailable,
  filterLoanEquityMetrics,
  getGeneralLoanHeadroom,
  getMarginLoanCapacity,
  getMarginLoanPositions,
  getMaxPositionLoanToValue,
  isMarketEligibleForLoan,
  getMidnightPacific,
  keyContractsWithLiveAnswers,
  sumExcludedPerpEquity,
  withoutNegativeLoans,
} from 'common/loans'
import {
  canAccessMarginLoans,
  getFreeLoanRate,
  getMaxLoanNetWorthPercent,
} from 'common/supporter-config'
import { getActiveSupporterEntitlements } from 'shared/supabase/entitlements'
import {
  getUnresolvedContractMetricsContractsAnswers,
  getUnresolvedStatsForToken,
} from 'shared/update-user-portfolio-histories-core'
import { sumBy } from 'lodash'
import { Contract } from 'common/contract'
import { convertPortfolioHistory } from 'common/supabase/portfolio-metrics'
import { type Row } from 'common/supabase/utils'

export const getNextLoanAmount: APIHandler<'get-next-loan-amount'> = async ({
  userId,
}) => {
  const pg = createSupabaseDirectClient()

  const portfolioMetricRow = await pg.oneOrNone<
    Row<'user_portfolio_history_latest'>
  >(
    `select *
     from user_portfolio_history_latest
     where user_id = $1`,
    [userId]
  )
  const portfolioMetric = portfolioMetricRow
    ? convertPortfolioHistory(portfolioMetricRow)
    : null
  if (!portfolioMetric) {
    return {
      maxGeneralLoan: 0,
      currentLoan: 0,
      available: 0,
      dailyLimit: 0,
      todayLoans: 0,
      availableToday: 0,
    }
  }

  const user = await getUser(userId)
  if (!user) {
    return {
      maxGeneralLoan: 0,
      currentLoan: 0,
      available: 0,
      dailyLimit: 0,
      todayLoans: 0,
      availableToday: 0,
    }
  }

  // Fetch supporter entitlements for tier-specific benefits
  const entitlements = await getActiveSupporterEntitlements(pg, userId)
  const hasMarginLoanAccess = canAccessMarginLoans(entitlements)
  const maxLoanPercent = getMaxLoanNetWorthPercent(entitlements)
  const freeLoanRate = getFreeLoanRate(entitlements)

  const { metrics, contracts, answers } =
    await getUnresolvedContractMetricsContractsAnswers(pg, [userId])
  // Value answers at their live probability, as request-loan does.
  const contractsById = keyContractsWithLiveAnswers(contracts, answers)
  // Equity and debt count the same loans, as in request-loan.
  const debtMetrics = withoutNegativeLoans(metrics)
  // Perps neither receive loans nor collateralize them — exclude from equity.
  const { value: portfolioValueNet } = getUnresolvedStatsForToken(
    'MANA',
    filterLoanEquityMetrics(debtMetrics, contractsById),
    contractsById
  )
  // Reported so the UI can explain the gap vs. the sitewide portfolio value.
  const perpValueExcluded = sumExcludedPerpEquity(metrics, contractsById)

  // Total loan includes both free loans and margin loans
  const currentFreeLoan = sumBy(debtMetrics, (m) => m.loan ?? 0)
  const currentMarginLoan = sumBy(debtMetrics, (m) => m.marginLoan ?? 0)
  const currentLoan = currentFreeLoan + currentMarginLoan
  // getUnresolvedStatsForToken returns value net of loans; add them back for gross display.
  const portfolioValue = portfolioValueNet + currentLoan

  // Calculate equity from net portfolio value (already excludes loans).
  // Using equity prevents the compounding loop where borrowing increases borrowing capacity.
  // Note: Balance is not included since loans are taken against positions.
  const equity = Math.max(0, portfolioValueNet)

  // Daily limit resets at midnight PT
  const midnightPT = getMidnightPacific()
  const todayLoansResult = await pg.oneOrNone<{ total: number }>(
    `select coalesce(sum(amount), 0)::float as total
     from txns
     where to_id = $1
     and category IN ('MARGIN_LOAN', 'LOAN')
     and created_time >= $2`,
    [userId, midnightPT.toISOString()]
  )
  const todayLoans = todayLoansResult?.total ?? 0

  // Calculate limits based on equity, the same way request-loan checks them
  const {
    maxLoan: maxGeneralLoan,
    dailyLimit,
    availableTotal: available,
    availableToday,
  } = getGeneralLoanHeadroom(equity, maxLoanPercent, currentLoan, todayLoans)

  // Get last free loan claim time
  const lastClaimResult = await pg.oneOrNone<{ last_free_loan_claim: Date }>(
    `SELECT last_free_loan_claim FROM users WHERE id = $1`,
    [userId]
  )
  const lastClaimTime = lastClaimResult?.last_free_loan_claim ?? null
  const canClaimFreeLoan = canClaimDailyFreeLoan(lastClaimTime)

  // Calculate free loan available
  const eligibleMetrics = metrics.filter((m) => {
    const contract = contractsById[m.contractId]
    if (!contract) return false
    if (contract.token !== 'MANA') return false
    if (contract.isResolved) return false
    if ((contract as Contract).mechanism === 'perp') return false // perps excluded from loans
    if ((m.payout ?? 0) <= 0 && (m.invested ?? 0) <= 0) return false
    return isMarketEligibleForLoan({
      visibility: contract.visibility,
      isRanked: contract.isRanked,
      uniqueBettorCount: contract.uniqueBettorCount ?? 0,
      createdTime: contract.createdTime,
    }).eligible
  })

  // Margin loans also stop at each eligible position's loan-to-value cap
  // (request-loan sizes against it too), which can bind before the limits
  // above.
  const maxPositionLoanToValue = getMaxPositionLoanToValue(maxLoanPercent)
  const marginLoanCapacity = getMarginLoanCapacity(
    getMarginLoanPositions(metrics, contractsById),
    maxPositionLoanToValue
  )

  const freeLoanAvailable = canClaimFreeLoan
    ? Math.min(
        calculateTotalFreeLoanAvailable(
          eligibleMetrics.map((m) => ({
            payout: m.payout ?? 0,
            invested: m.invested ?? 0,
          })),
          freeLoanRate
        ),
        available,
        availableToday
      )
    : 0

  return {
    maxGeneralLoan,
    currentLoan,
    available,
    dailyLimit,
    todayLoans,
    availableToday,
    // New fields for free/margin loan breakdown
    currentFreeLoan,
    currentMarginLoan,
    freeLoanAvailable,
    canClaimFreeLoan: canClaimFreeLoan && freeLoanAvailable >= 1,
    hasMarginLoanAccess,
    marginLoanCapacity,
    maxPositionLoanToValue,
    // Equity-based calculation fields (equity = portfolioValue - loans)
    equity,
    portfolioValue,
    perpValueExcluded,
  }
}
