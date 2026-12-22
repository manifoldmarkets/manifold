import { keyBy, sumBy } from 'lodash'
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
  getTotalLoan,
  isMarketEligibleForLoan,
  getMidnightPacific,
  sumExcludedPerpEquity,
} from 'common/loans'
import {
  canAccessMarginLoans,
  getFreeLoanRate,
  getMaxLoanNetWorthPercent,
} from 'common/supporter-config'
import { getActiveSupporterEntitlements } from 'shared/supabase/entitlements'
import { getUnresolvedStatsForToken } from 'shared/update-user-portfolio-histories-core'
import { Contract } from 'common/contract'
import { convertPortfolioHistory } from 'common/supabase/portfolio-metrics'
import { type Row } from 'common/supabase/utils'
import { getLoanPortfolio } from './helpers/loan-portfolio'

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

  const {
    metrics,
    contracts,
    contractsById,
    freeLoan: currentFreeLoan,
    marginLoan: currentMarginLoan,
    loanTotal: currentLoan,
    portfolioValue,
    equity,
  } = await getLoanPortfolio(pg, userId)
  // Reported so the UI can explain the gap vs. the sitewide portfolio value.
  const perpValueExcluded = sumExcludedPerpEquity(metrics, contractsById)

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
    if (m.collectable === false) return false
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
  const marginLoanCapacity = getMarginLoanCapacity(
    getMarginLoanPositions(metrics, contractsById),
    maxLoanPercent
  )

  // claim-free-loan has these limits too, but values an answer by the copy on
  // its market, which can lag the live probability. So the offer does as well.
  const contractsAsClaimed = keyBy(contracts, 'id')
  const { value: valueAsClaimed } = getUnresolvedStatsForToken(
    'MANA',
    filterLoanEquityMetrics(metrics, contractsAsClaimed),
    contractsAsClaimed
  )
  const freeLoanHeadroom = getGeneralLoanHeadroom(
    Math.max(0, valueAsClaimed),
    maxLoanPercent,
    sumBy(metrics, getTotalLoan),
    todayLoans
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
        freeLoanHeadroom.availableTotal,
        freeLoanHeadroom.availableToday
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
    maxPositionLoanToValue: getMaxPositionLoanToValue(maxLoanPercent),
    // Equity-based calculation fields (equity = portfolioValue - loans)
    equity,
    portfolioValue,
    perpValueExcluded,
  }
}
