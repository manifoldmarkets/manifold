import { APIError, type APIHandler } from './helpers/endpoint'
import {
  onlyUsersWhoCanPerformAction,
  throwIfBannedFromAction,
} from './helpers/rate-limit'
import { SupabaseTransaction } from 'shared/supabase/init'
import { getUser, log } from 'shared/utils'
import {
  distributeMarginLoan,
  getGeneralLoanHeadroom,
  getMarginLoanCapacity,
  getMarginLoanPositions,
  getMaxPositionLoanToValue,
  getMidnightPacific,
  sizeGeneralLoan,
} from 'common/loans'
import { MarginLoanTxn } from 'common/txn'
import { exactDecimalSum } from 'common/util/math'
import { txnToRow } from 'shared/txn/run-txn'
import { convertPortfolioHistory } from 'common/supabase/portfolio-metrics'
import { getInsertQuery } from 'shared/supabase/utils'
import {
  broadcastUserUpdates,
  bulkIncrementBalancesQuery,
  UserUpdate,
} from 'shared/supabase/users'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { betsQueue } from 'shared/helpers/fn-queue'
import {
  accrueLoanTrackingQuery,
  assertLoanMarketsUnresolved,
  assertLoansRecorded,
  assertLoansSwitchedOn,
  getTransactionStartTime,
  incrementLoanFieldsQuery,
  LoanMarketResolvedError,
} from 'shared/helpers/user-contract-loans'
import {
  canAccessMarginLoans,
  getMaxLoanNetWorthPercent,
} from 'common/supporter-config'
import { type Row } from 'common/supabase/utils'
import { getActiveSupporterEntitlements } from 'shared/supabase/entitlements'
import { getLoanPortfolio } from './helpers/loan-portfolio'

const requestLoanMain: APIHandler<'request-loan'> = async (props, auth) => {
  const { amount, clampToLimit, contractId, answerId: _answerId } = props

  if (amount <= 0) {
    throw new APIError(400, 'Loan amount must be positive')
  }

  const user = await getUser(auth.uid)
  if (!user) {
    throw new APIError(404, `User ${auth.uid} not found`)
  }

  // Market-specific loan - DISABLED
  if (contractId) {
    throw new APIError(
      400,
      'Per-market loans are currently disabled. Loans are automatically taken when you trade beyond your balance.'
    )
  }

  const loan = await betsQueue.enqueueFn(async () => {
    return runTransactionWithRetries(
      async (tx) => {
        // Lock the user row to serialize loan requests (and bets, which update
        // the balance before writing metrics) for this user across replicas.
        // Every loan input is read after this lock: computing from a snapshot
        // taken before it let concurrent requests each pay out while recording
        // the debt only once.
        await tx.oneOrNone('select 1 from users where id = $1 for update', [
          user.id,
        ])
        // The request may have waited in the queue since it was let in. A ban
        // that landed meanwhile still stops the payout.
        await throwIfBannedFromAction(user.id, 'trade', tx)
        const now = Date.now()

        await assertLoansSwitchedOn(tx)

        // Check if user has margin loan access (Pro or Premium tier required)
        const entitlements = await getActiveSupporterEntitlements(tx, auth.uid)

        if (!canAccessMarginLoans(entitlements)) {
          throw new APIError(
            403,
            'Margin loans require a Manifold membership. Upgrade at manifold.markets/shop'
          )
        }

        // Get tier-specific max loan percent
        const maxLoanPercent = getMaxLoanNetWorthPercent(entitlements)

        const portfolioMetricRow = await tx.oneOrNone<
          Row<'user_portfolio_history_latest'>
        >(
          `select *
         from user_portfolio_history_latest
         where user_id = $1`,
          [auth.uid]
        )
        const portfolioMetric = portfolioMetricRow
          ? convertPortfolioHistory(portfolioMetricRow)
          : null
        if (!portfolioMetric) {
          throw new APIError(404, `No portfolio found for user ${auth.uid}`)
        }

        // The day the loan's txn will be stamped with, not the app clock
        const midnightPT = getMidnightPacific(await getTransactionStartTime(tx))

        const { loanAmount, distributions } = await planGeneralLoan(
          tx,
          user.id,
          amount,
          !!clampToLimit,
          maxLoanPercent,
          midnightPT
        )
        const { txnQuery, balanceUpdateQuery } = payUserLoan(
          user.id,
          loanAmount
        )

        // Loan tracking must accrue against the old marginLoan, so it runs
        // before the increment.
        const loanTrackingQ = accrueLoanTrackingQuery(
          user.id,
          distributions,
          now
        )
        const incrementLoansQ = incrementLoanFieldsQuery(
          user.id,
          distributions.map((d) => ({
            contractId: d.contractId,
            answerId: d.answerId,
            marginLoanDelta: d.loanAmount,
          }))
        )

        const res = await tx.multi(
          `${balanceUpdateQuery};
           ${txnQuery};
           ${loanTrackingQ};
           ${incrementLoansQ}`
        )
        assertLoansRecorded(res[3], distributions)
        await assertLoanMarketsUnresolved(tx, distributions)
        await assertLoansSwitchedOn(tx, { untilCommit: true })
        const userUpdates = res[0] as UserUpdate[]
        return { userUpdates, loanAmount, distributions }
      },
      3,
      {
        mode: 'default',
        isExpectedError: (error) => error instanceof APIError,
        // Plan the loan again without the market that resolved.
        isRetryableError: (error) => error instanceof LoanMarketResolvedError,
      }
    )
  }, [auth.uid])
  const { userUpdates, loanAmount, distributions } = loan

  broadcastUserUpdates(userUpdates)
  log(`User ${user.id} took general loan of ${loanAmount}`)

  return {
    success: true,
    amount: loanAmount,
    distributed: distributions,
  }
}

// Must be called with the user row locked: the limits and the distribution
// are only valid against loan state no other request can change.
// Borrowing is a trading action, as in claim-free-loan.
export const requestLoan: APIHandler<'request-loan'> =
  onlyUsersWhoCanPerformAction('trade', requestLoanMain)

const planGeneralLoan = async (
  tx: SupabaseTransaction,
  userId: string,
  amount: number,
  clampToLimit: boolean,
  maxLoanPercent: number,
  midnightPT: Date
) => {
  const { metrics, contractsById, loanTotal, equity } = await getLoanPortfolio(
    tx,
    userId
  )

  // Daily limit is 10% of equity per day, resetting at midnight PT.
  const todayLoansResult = await tx.oneOrNone<{ total: number }>(
    `select coalesce(sum(amount), 0)::float as total
     from txns
     where to_id = $1
     and category IN ('MARGIN_LOAN', 'LOAN')
     and created_time >= $2`,
    [userId, midnightPT.toISOString()]
  )
  const todayLoans = todayLoansResult?.total ?? 0

  // Only unresolved MANA markets that meet the eligibility criteria take the
  // loan. Perps are inherently leveraged and never do.
  const positions = getMarginLoanPositions(metrics, contractsById)

  if (positions.length === 0) {
    throw new APIError(
      400,
      'No eligible markets to distribute loan across. Markets must be listed, ranked, have >10 traders, and be at least 24 hours old.'
    )
  }

  // Each position can owe at most getMaxPositionLoanToValue of its current
  // value, so selling one doesn't cost more in loan repayment than it brings
  // in. The total and daily limits count every position, but only these take
  // the loan, so their room can run out first.
  const capacity = getMarginLoanCapacity(positions, maxLoanPercent)

  // Total limit is tier-specific. Use the live loanTotal so validation
  // matches the UI display.
  const { maxLoan, dailyLimit, availableTotal, availableToday } =
    getGeneralLoanHeadroom(equity, maxLoanPercent, loanTotal, todayLoans)
  const sized = sizeGeneralLoan(amount, clampToLimit, {
    availableTotal,
    availableToday,
    availableRoom: capacity,
  })
  if ('exceeded' in sized) {
    throw new APIError(
      400,
      sized.exceeded === 'total'
        ? `Loan amount exceeds maximum. Max loan: ${maxLoan.toFixed(
            2
          )}, current loan: ${loanTotal.toFixed(
            2
          )}, available: ${formatAvailable(availableTotal)}`
        : sized.exceeded === 'daily'
        ? `Daily loan limit exceeded. You can borrow up to ${dailyLimit.toFixed(
            2
          )} per day (resets at midnight PT). You've already borrowed ${todayLoans.toFixed(
            2
          )} today. Available today: ${formatAvailable(availableToday)}`
        : `Loan amount exceeds what your eligible positions can carry. Each position can owe up to ${Math.round(
            getMaxPositionLoanToValue(maxLoanPercent) * 100
          )}% of its current value. Available: ${formatAvailable(capacity)}`
    )
  }

  const distributions = distributeMarginLoan(
    sized.loanAmount,
    positions,
    maxLoanPercent
  )
  // There is room, so only an amount too small to split gives nothing.
  if (distributions.length === 0) {
    throw new APIError(400, 'Loan amount is too small')
  }

  // Pay out exactly what the positions will owe.
  const loanAmount = exactDecimalSum(distributions.map((d) => d.loanAmount))
  return { loanAmount, distributions }
}

// Rounded down, so that asking for the amount shown isn't refused as well. The
// tiny extra keeps 1.15, which times 100 is 114.99999999999999, at 1.15.
const formatAvailable = (amount: number) =>
  (Math.floor(amount * 100 + 1e-6) / 100).toFixed(2)

const payUserLoan = (userId: string, payout: number) => {
  const loanTxn: Omit<MarginLoanTxn, 'id' | 'createdTime'> = {
    fromId: 'BANK',
    fromType: 'BANK',
    toId: userId,
    toType: 'USER',
    amount: payout,
    token: 'M$',
    category: 'MARGIN_LOAN',
    data: {
      // Distinguishes correct loans from erroneous old loans that were marked as deposits instead of profit.
      countsAsProfit: true,
    },
  }
  const balanceUpdate = {
    id: loanTxn.toId,
    balance: payout,
  }
  const balanceUpdateQuery = bulkIncrementBalancesQuery([balanceUpdate])
  const txnQuery = getInsertQuery('txns', txnToRow(loanTxn))
  return {
    txnQuery,
    balanceUpdateQuery,
  }
}
