import { APIError, type APIHandler } from './helpers/endpoint'
import {
  createSupabaseDirectClient,
  pgp,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { getUser, log } from 'shared/utils'
import { isMultiCpmm } from 'common/contract'
import {
  calculateMaxGeneralLoanAmount,
  calculateDailyLoanLimit,
  calculateMarketLoanMax,
  calculatePositionFreeLoan,
  canClaimDailyFreeLoan,
  canTakeLoans,
  filterLoanEquityMetrics,
  isMarketEligibleForLoan,
  getMidnightPacific,
} from 'common/loans'
import { Contract } from 'common/contract'
import { isUserBanned, getUserBanMessage } from 'common/ban-utils'
import { UserBan } from 'common/user'
import { Txn } from 'common/txn'
import { txnToRow } from 'shared/txn/run-txn'
import { filterDefined } from 'common/util/array'
import {
  getUnresolvedContractMetricsContractsAnswers,
  getUnresolvedStatsForToken,
} from 'shared/update-user-portfolio-histories-core'
import { keyBy, sumBy } from 'lodash'
import { getInsertQuery } from 'shared/supabase/utils'
import {
  broadcastUserUpdates,
  bulkIncrementBalancesQuery,
  UserUpdate,
} from 'shared/supabase/users'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { betsQueue } from 'shared/helpers/fn-queue'
import {
  assertLoanMarketsUnresolved,
  getTransactionStartTime,
  incrementLoanFieldsQuery,
  LoanMarketResolvedError,
} from 'shared/helpers/user-contract-loans'
import {
  getFreeLoanRate,
  getMaxLoanNetWorthPercent,
} from 'common/supporter-config'
import { getActiveSupporterEntitlements } from 'shared/supabase/entitlements'

export const claimFreeLoan: APIHandler<'claim-free-loan'> = async (_, auth) => {
  const pg = createSupabaseDirectClient()
  const userId = auth.uid

  const user = await getUser(userId)
  if (!user) {
    throw new APIError(404, `User ${userId} not found`)
  }

  // Daily free loans are open to everyone, verified or not — they're borrowed
  // against the user's own positions. Accounts under an admin hold
  // ('requires_verification') or explicitly blocked ('ineligible', which
  // includes superbans and legacy expired/denied verification) are held back.
  if (!canTakeLoans(user)) {
    throw new APIError(
      403,
      'Your account is not eligible for daily free loans. Complete identity verification, or contact info@manifold.markets if you think this is a mistake.'
    )
  }

  // Bans are tracked in user_bans, NOT in bonusEligibility, so this check is
  // independent of the one above rather than redundant with it: a trading ban
  // can exist on an account whose bonusEligibility looks fine, and borrowing is
  // a trading action. Same active-ban predicate used by the bet path.
  const userBans = await pg.manyOrNone<UserBan>(
    `select *
     from user_bans
     where user_id = $1
       and ended_at is null
       and (end_time is null or end_time > now())`,
    [userId]
  )
  if (isUserBanned(userBans, 'trading')) {
    const banMessage = getUserBanMessage(userBans, 'trading')
    throw new APIError(
      403,
      banMessage
        ? `You are banned from trading. Reason: ${banMessage}`
        : 'You are banned from trading'
    )
  }

  // Get last claim time
  const lastClaimResult = await pg.oneOrNone<{ last_free_loan_claim: Date }>(
    `SELECT last_free_loan_claim FROM users WHERE id = $1`,
    [userId]
  )
  const lastClaimTime = lastClaimResult?.last_free_loan_claim ?? null

  // Check if user can claim (hasn't claimed since midnight PT)
  if (!canClaimDailyFreeLoan(lastClaimTime)) {
    throw new APIError(
      400,
      'You have already claimed your daily free loan today'
    )
  }

  const { userUpdates, amount, distributions } =
    await betsQueue.enqueueFn(async () => {
      return runTransactionWithRetries(
        async (tx) => {
          // Lock the user row to serialize concurrent loan operations for this
          // user. Every loan input is read after this lock, so the amount and
          // distribution can't be computed from state another request is about
          // to change.
          await tx.oneOrNone('select 1 from users where id = $1 for update', [
            userId,
          ])

          // Check if loans are globally disabled. Read here, not before the
          // queue, so that switching loans off also stops the ones waiting.
          const loanStatus = await tx.oneOrNone<{ status: boolean }>(
            `SELECT status FROM system_trading_status WHERE token = 'LOAN'`
          )
          if (loanStatus?.status === false) {
            throw new APIError(503, 'Free loans are temporarily disabled')
          }

          // Re-check claim availability under the lock, against the day the
          // claim will be stamped with (NOW() below), not the app clock.
          const txStart = await getTransactionStartTime(tx)
          const lockedRow = await tx.oneOrNone<{
            last_free_loan_claim: Date | null
          }>(`SELECT last_free_loan_claim FROM users WHERE id = $1`, [userId])
          if (
            !canClaimDailyFreeLoan(
              lockedRow?.last_free_loan_claim ?? null,
              txStart
            )
          ) {
            throw new APIError(
              400,
              'You have already claimed your daily free loan today'
            )
          }

          // Fetch user's supporter entitlements to determine loan rate
          const entitlements = await getActiveSupporterEntitlements(tx, userId)
          const freeLoanRate = getFreeLoanRate(entitlements)
          const maxLoanPercent = getMaxLoanNetWorthPercent(entitlements)

          const midnightPT = getMidnightPacific(txStart)

          const { amount, distributions } = await planFreeLoan(
            tx,
            userId,
            freeLoanRate,
            maxLoanPercent,
            midnightPT
          )

          // Create transaction for the loan
          const txn: Omit<Txn, 'id' | 'createdTime'> = {
            category: 'LOAN',
            fromType: 'BANK',
            fromId: 'BANK',
            toType: 'USER',
            toId: userId,
            amount,
            token: 'M$',
            data: {
              distributions: distributions.map((d) => ({
                contractId: d.contractId,
                answerId: d.answerId,
                amount: d.loanAmount,
              })),
            },
            description: 'Daily free loan claim',
          }

          const txnQuery = getInsertQuery('txns', txnToRow(txn))
          const balanceUpdateQuery = bulkIncrementBalancesQuery([
            { id: userId, balance: amount },
          ])
          // Increment loan field (NOT marginLoan) relative to the stored value
          const incrementLoansQ = incrementLoanFieldsQuery(
            userId,
            distributions.map((d) => ({
              contractId: d.contractId,
              answerId: d.answerId,
              loanDelta: d.loanAmount,
            }))
          )
          const updateLastClaimQuery = pgp.as.format(
            `UPDATE users SET last_free_loan_claim = NOW() WHERE id = $1`,
            [userId]
          )

          const res = await tx.multi(
            `${balanceUpdateQuery};
           ${txnQuery};
           ${incrementLoansQ};
           ${updateLastClaimQuery}`
          )
          await assertLoanMarketsUnresolved(tx, distributions)
          const userUpdates = res[0] as UserUpdate[]
          return { userUpdates, amount, distributions }
        },
        3,
        {
          mode: 'default',
          isExpectedError: (error) => error instanceof APIError,
          // Plan the loan again without the market that resolved.
          isRetryableError: (error) => error instanceof LoanMarketResolvedError,
        }
      )
    }, [userId])

  broadcastUserUpdates(userUpdates)
  log(`User ${userId} claimed daily free loan of ${amount}`)

  return {
    success: true,
    amount,
    distributed: distributions.map((d) => ({
      contractId: d.contractId,
      answerId: d.answerId,
      amount: d.loanAmount,
    })),
  }
}

// Must be called with the user row locked: the limits and the distribution
// are only valid against loan state no other request can change.
const planFreeLoan = async (
  tx: SupabaseTransaction,
  userId: string,
  freeLoanRate: number,
  maxLoanPercent: number,
  midnightPT: Date
) => {
  // Get all unresolved contract metrics and contracts
  const { metrics, contracts } =
    await getUnresolvedContractMetricsContractsAnswers(tx, [userId])
  const contractsById = keyBy(contracts, 'id')

  // Calculate portfolio value (net of loans) and loan totals.
  // Perps neither receive loans nor collateralize them — exclude from equity.
  const { value: portfolioValueNet } = getUnresolvedStatsForToken(
    'MANA',
    filterLoanEquityMetrics(metrics, contractsById),
    contractsById
  )

  // Calculate equity from net portfolio value (already excludes loans).
  // Using equity prevents the compounding loop where borrowing increases borrowing capacity.
  // Note: Balance is not included since loans are taken against positions.
  const equity = Math.max(0, portfolioValueNet)

  // Calculate limits based on equity (tier-specific max loan)
  const maxLoan = calculateMaxGeneralLoanAmount(equity, maxLoanPercent)
  const dailyLimit = calculateDailyLoanLimit(equity)

  // Get today's loans (since midnight PT)
  const todayLoansResult = await tx.oneOrNone<{ total: number }>(
    `select coalesce(sum(amount), 0)::float as total
     from txns
     where to_id = $1
     and category IN ('MARGIN_LOAN', 'LOAN')
     and created_time >= $2`,
    [userId, midnightPT.toISOString()]
  )
  const todayLoans = todayLoansResult?.total ?? 0

  // Filter to eligible MANA markets with positions
  const eligibleMetrics = metrics.filter((m) => {
    const contract = contractsById[m.contractId]
    if (!contract) return false
    if (contract.token !== 'MANA') return false
    if (contract.isResolved) return false
    if ((contract as Contract).mechanism === 'perp') return false // perps excluded from loans
    if ((m.payout ?? 0) <= 0 && (m.invested ?? 0) <= 0) return false

    // Check market eligibility
    const eligibility = isMarketEligibleForLoan({
      visibility: contract.visibility,
      isRanked: contract.isRanked,
      uniqueBettorCount: contract.uniqueBettorCount ?? 0,
      createdTime: contract.createdTime,
    })
    return eligibility.eligible
  })

  if (eligibleMetrics.length === 0) {
    throw new APIError(400, 'No eligible positions to claim free loan on')
  }

  // Calculate per-market/per-answer limits
  // For sums-to-one markets: limit applies to total across all answers (shared liquidity pool)
  // For independent markets: limit applies per answer

  // Group metrics by contractId
  const metricsGroupedByContract: Record<string, typeof metrics> = {}
  for (const m of metrics) {
    if (!metricsGroupedByContract[m.contractId]) {
      metricsGroupedByContract[m.contractId] = []
    }
    metricsGroupedByContract[m.contractId].push(m)
  }

  // Calculate loan info - for sums-to-one markets, aggregate across all answers
  // For independent markets, calculate per-answer
  type LoanLimitInfo = {
    currentLoan: number
    positionValue: number
    maxLoan: number
    remainingCapacity: number
  }

  // Per-market aggregate info (for sums-to-one markets)
  const marketLoanInfo: Record<string, LoanLimitInfo> = {}
  // Per-answer info (for independent markets)
  const answerLoanInfo: Record<string, LoanLimitInfo> = {}

  for (const contractId in metricsGroupedByContract) {
    const contractMetrics = metricsGroupedByContract[contractId]
    const contract = contractsById[contractId]
    const isIndependent =
      contract && isMultiCpmm(contract) && !contract.shouldAnswersSumToOne

    if (isIndependent) {
      // For independent markets, calculate limits per answer
      for (const m of contractMetrics) {
        const key = `${m.contractId}-${m.answerId ?? ''}`
        const currentLoan = (m.loan ?? 0) + (m.marginLoan ?? 0)
        const positionValue = m.payout ?? 0
        const maxLoan = calculateMarketLoanMax(equity)
        answerLoanInfo[key] = {
          currentLoan,
          positionValue,
          maxLoan,
          remainingCapacity: Math.max(0, maxLoan - currentLoan),
        }
      }
    } else {
      // For sums-to-one markets, aggregate across all answers
      const currentLoan = sumBy(
        contractMetrics,
        (m) => (m.loan ?? 0) + (m.marginLoan ?? 0)
      )
      const positionValue = sumBy(contractMetrics, (m) => m.payout ?? 0)
      const maxLoan = calculateMarketLoanMax(equity)
      marketLoanInfo[contractId] = {
        currentLoan,
        positionValue,
        maxLoan,
        remainingCapacity: Math.max(0, maxLoan - currentLoan),
      }
    }
  }

  // Calculate free loan per position, capped by appropriate limit
  const positionFreeLoan = eligibleMetrics.map((m) => {
    const baseFreeLoan = calculatePositionFreeLoan(
      m.payout ?? 0,
      m.invested ?? 0,
      freeLoanRate
    )

    const contract = contractsById[m.contractId]
    const isIndependent =
      contract && isMultiCpmm(contract) && !contract.shouldAnswersSumToOne

    if (isIndependent) {
      // For independent markets, use per-answer limit
      const key = `${m.contractId}-${m.answerId ?? ''}`
      const info = answerLoanInfo[key]
      if (!info) {
        return { metric: m, freeLoan: baseFreeLoan }
      }
      const freeLoan = Math.min(baseFreeLoan, info.remainingCapacity)
      // Reduce remaining capacity for this answer
      info.remainingCapacity = Math.max(0, info.remainingCapacity - freeLoan)
      return { metric: m, freeLoan }
    } else {
      // For sums-to-one markets, use per-market limit (shared capacity)
      const info = marketLoanInfo[m.contractId]
      if (!info) {
        return { metric: m, freeLoan: baseFreeLoan }
      }
      const freeLoan = Math.min(baseFreeLoan, info.remainingCapacity)
      // Reduce remaining capacity for this market
      info.remainingCapacity = Math.max(0, info.remainingCapacity - freeLoan)
      return { metric: m, freeLoan }
    }
  })

  // Sum up current loans
  const currentFreeLoan = sumBy(metrics, (m) => m.loan ?? 0)
  const currentMarginLoan = sumBy(metrics, (m) => m.marginLoan ?? 0)
  const totalLoan = currentFreeLoan + currentMarginLoan

  // Calculate total free loan available (before applying limits)
  const totalFreeLoanAvailable = sumBy(positionFreeLoan, (p) => p.freeLoan)

  // Apply limits
  const availableUnderCap = Math.max(0, maxLoan - totalLoan)
  const availableToday = Math.max(0, dailyLimit - todayLoans)
  const amount = Math.min(
    totalFreeLoanAvailable,
    availableUnderCap,
    availableToday
  )

  if (amount < 1) {
    throw new APIError(400, 'No free loan available to claim (minimum 1 mana)')
  }

  // Distribute proportionally by free loan contribution
  const totalContribution = sumBy(positionFreeLoan, (p) => p.freeLoan)
  const distributions = filterDefined(
    positionFreeLoan.map((p) => {
      if (p.freeLoan <= 0) return undefined
      const proportion = p.freeLoan / totalContribution
      const loanAmount = amount * proportion
      if (loanAmount <= 0) return undefined
      return {
        contractId: p.metric.contractId,
        answerId: p.metric.answerId,
        loanAmount,
      }
    })
  )

  return { amount, distributions }
}
