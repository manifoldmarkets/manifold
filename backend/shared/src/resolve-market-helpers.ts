import { APIError } from 'common/api/utils'
import { getConditionStatus } from 'common/conditional-market'
import { getConditionalChildren } from './conditional-markets'
import { Answer } from 'common/answer'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from 'common/antes'
import { calculateUpdatedMetricsForContracts } from 'common/calculate-metrics'
import {
  Contract,
  contractPath,
  ContractToken,
  CPMMMultiContract,
  isMultiCpmm,
  MarketContract,
} from 'common/contract'
import { ContractMetric } from 'common/contract-metric'
import { PROFIT_FEE_FRACTION } from 'common/economy'
import { isAdminId, isModId } from 'common/envs/constants'
import { LiquidityProvision } from 'common/liquidity-provision'
import { getPayouts, groupPayoutsByUser, Payout } from 'common/payouts'
import { LOAN_DAILY_INTEREST_RATE, MS_PER_DAY } from 'common/loans'
import { getLoanTrackingForContract } from './helpers/user-contract-loans'
import { convertTxn } from 'common/supabase/txns'
import { CancelUniqueBettorBonusTxn, Txn } from 'common/txn'
import { User } from 'common/user'
import { sumExactlyIfPossible } from 'common/util/math'
import { removeUndefinedProps } from 'common/util/object'
import { groupBy, keyBy, mapValues, sum, sumBy, uniqBy } from 'lodash'
import { trackPublicEvent } from 'shared/analytics'
import { recordContractEdit } from 'shared/record-contract-edit'
import { getResolutionEditKey } from 'shared/resolution-edit-key'
import { createContractResolvedNotifications } from './create-notification'
import { bulkUpdateContractMetricsQuery } from './helpers/user-contract-metrics'
import { updateAnswer, updateAnswers } from './supabase/answers'
import {
  createSupabaseDirectClient,
  SERIAL_MODE,
  SupabaseTransaction,
} from './supabase/init'
import {
  broadcastUserUpdates,
  bulkIncrementBalancesQuery,
  UserUpdate,
} from './supabase/users'
import { bulkInsertQuery, updateDataQuery } from './supabase/utils'
import {
  runTxnOutsideBetQueueIgnoringBalance,
  TxnData,
  txnToRow,
} from './txn/run-txn'
import {
  getContract,
  getUser,
  getContractAndMetricsAndLiquidities,
  isProd,
  log,
  revalidateStaticProps,
} from './utils'
import {
  broadcastUpdatedAnswers,
  broadcastUpdatedContract,
  broadcastUpdatedMetrics,
} from './websockets/helpers'

export type ResolutionParams = {
  outcome: string
  probabilityInt?: number
  answerId?: string
  value?: number
  resolutions?: { [key: string]: number }
  // Whether an admin or mod resolver skips the cancel debit check. The API
  // passes false for an API-key caller (default true for jobs and scripts).
  staffOverrides?: boolean
  conditionCancelled?: boolean
}

// The least liquidity payout a resolution notice tells its provider of.
export const LIQUIDITY_PAYOUT_NOTICE_MIN = 0.001

export const resolveMarketHelper = async (
  unresolvedContract: MarketContract,
  resolver: User,
  creator: User,
  {
    value,
    resolutions,
    probabilityInt,
    outcome,
    answerId,
    staffOverrides = true,
    conditionCancelled = false,
  }: ResolutionParams,
  // Synchronous diagnostic observer for acquisition, transaction and post-commit
  // stages. It does not control reservation release or retries.
  onTransactionState?: (state: 'started' | 'committed') => void,
  // The caller's last check, on this transaction's read of the contract and
  // before anything is written: throw to resolve nothing. The F1 resolver uses
  // it so another answer resolved after its snapshot stops a podium payout.
  assertResolvable?: (
    contract: MarketContract,
    tx: SupabaseTransaction
  ) => void | Promise<void>,
  cascade?: {
    tx: SupabaseTransaction
    afterCommit: (() => Promise<void>)[]
    balances: UserUpdate[]
  }
): Promise<{ contract: MarketContract }> => {
  const pg = createSupabaseDirectClient()

  // TODO: Why not add this to front of bet queue?
  const afterCommit = cascade?.afterCommit ?? []
  const balances = cascade?.balances ?? []
  const resolveInTransaction = async (tx: SupabaseTransaction) => {
    onTransactionState?.('started')
    const { id: contractId } = unresolvedContract
    if (unresolvedContract.condition && !cascade)
      await tx.oneOrNone('select 1 from contracts where id = $1 for update', [
        unresolvedContract.condition.contractId,
      ])
    // The market's row first, in a statement of its own, as bets, adds, the
    // drizzle and a withdrawal take it before they write the answers: a
    // resolution that wrote an answer first could hold it while one of them
    // waits for it, holding the market's row this then waits for. Taken
    // first, the other waits, or this fails to serialize, but neither is
    // stuck on the other.
    await tx.oneOrNone(`select 1 from contracts where id = $1 for update`, [
      contractId,
    ])
    const {
      contract: c,
      liquidities,
      contractMetrics,
    } = await getContractAndMetricsAndLiquidities(
      tx,
      unresolvedContract,
      answerId
    )
    const isIndieMC = isMultiCpmm(c) && !c.shouldAnswersSumToOne

    unresolvedContract = c as MarketContract
    if (unresolvedContract.isResolved) {
      throw new APIError(403, 'Contract is already resolved')
    }
    // Re-check the answer against this transaction's read of the contract:
    // the caller validated it against a snapshot taken outside the transaction.
    if (answerId && isIndieMC) {
      const answer = c.answers.find((a) => a.id === answerId)
      if (!answer)
        throw new APIError(403, `${answerId} is not a valid answer ID`)
      if (answer.resolution || answer.resolutionTime)
        throw new APIError(403, `${answerId} answer is already resolved`)
    }
    if (
      unresolvedContract.condition &&
      !conditionCancelled &&
      outcome !== 'CANCEL'
    ) {
      const condition = unresolvedContract.condition
      const source = await getContract(tx, condition.contractId)
      if (!source || getConditionStatus(source, condition) !== 'met')
        throw new APIError(
          403,
          'The source market must resolve to the required outcome first.'
        )
    }
    await assertResolvable?.(unresolvedContract, tx)

    const resolutionTime = Date.now()
    const { closeTime } = unresolvedContract
    const newCloseTime = closeTime
      ? Math.min(closeTime, resolutionTime)
      : closeTime

    // Fetch loan tracking data for loan deduction calculation
    const loanTracking = await getLoanTrackingForContract(
      tx,
      contractId,
      answerId
    )

    const {
      resolutionProbability,
      payouts: basePayouts,
      traderPayouts,
      liquidityPayouts,
      withheldLiquidityRefund,
    } = getPayoutInfo(
      outcome,
      unresolvedContract,
      resolutions,
      probabilityInt,
      answerId,
      contractMetrics,
      liquidities,
      loanTracking
    )
    // Expected now and then: an answer listed after a subsidy had drizzled
    // into the older ones is cancelled. A large amount, or many in a row on
    // one market, is someone trying to be refunded a subsidy that the other
    // answers also pay out.
    if (withheldLiquidityRefund) {
      log.warn('Cancelled answer held less than its liquidity refunds', {
        contractId,
        answerId,
        resolverId: resolver.id,
        withheldLiquidityRefund,
      })
    }

    const payouts = basePayouts.filter((p) => p.payout !== 0)
    // Keep MKT resolution prob for consistency's sake
    const probBeforeResolution =
      outcome === 'MKT'
        ? resolutionProbability
        : unresolvedContract.mechanism === 'cpmm-1'
        ? unresolvedContract.prob
        : unresolvedContract.answers.find((a) => a.id === answerId)?.prob
    const newProb =
      outcome === 'YES' ? 1 : outcome === 'NO' ? 0 : probBeforeResolution
    let updatedContractAttrs: Partial<Contract> & { id: string } =
      removeUndefinedProps({
        id: unresolvedContract.id,
        isResolved: true,
        resolution: outcome,
        conditionCancelled: conditionCancelled || undefined,
        conditionCloseTime: conditionCancelled
          ? unresolvedContract.closeTime
          : undefined,
        resolutionValue: value,
        resolutionTime,
        closeTime: newCloseTime,
        prob: newProb,
        resolutionProbability: probBeforeResolution,
        resolutions,
        resolverId: resolver.id,
        subsidyPool: 0,
        lastUpdatedTime: newCloseTime,
      })
    let updateAnswerAttrs: Partial<Answer> | undefined

    if (isMultiCpmm(unresolvedContract) && answerId) {
      // Only resolve the contract if all other answers are resolved.
      const allOtherAnswers = unresolvedContract.answers.filter(
        (a) => a.id !== answerId
      )
      const allOtherAnswersResolved = allOtherAnswers.every((a) => a.resolution)

      const marketCancelled =
        allOtherAnswers.every((a) => a.resolution === 'CANCEL') &&
        outcome === 'CANCEL'
      const finalResolution = marketCancelled ? 'CANCEL' : 'MKT'
      // Decrement contract's subsidyPool by this answer's share (divide by UNRESOLVED answers)
      const unresolvedAnswers = unresolvedContract.answers.filter(
        (a) => !a.resolutionTime
      )
      const numUnresolved = unresolvedAnswers.length || 1
      const subsidyPoolShare =
        (unresolvedContract.subsidyPool ?? 0) / numUnresolved
      const newContractSubsidyPool =
        (unresolvedContract.subsidyPool ?? 0) - subsidyPoolShare
      if (allOtherAnswersResolved) {
        updatedContractAttrs = {
          ...updatedContractAttrs,
          resolution: finalResolution,
        }
      } else {
        // Only update subsidyPool when not fully resolved
        updatedContractAttrs = removeUndefinedProps({
          id: unresolvedContract.id,
          subsidyPool: newContractSubsidyPool,
        })
      }
      updateAnswerAttrs = removeUndefinedProps({
        resolution: outcome,
        resolutionTime,
        resolutionProbability: probBeforeResolution,
        prob: newProb,
        resolverId: resolver.id,
      }) as Partial<Answer>
      // We have to update the denormalized answer data on the contract for the updateContractMetrics call
      updatedContractAttrs = {
        ...updatedContractAttrs,
        answers: unresolvedContract.answers.map((a) =>
          a.id === answerId
            ? {
                ...a,
                ...updateAnswerAttrs,
              }
            : a
        ),
      } as Partial<CPMMMultiContract> & { id: string }
    } else if (
      isMultiCpmm(unresolvedContract) &&
      updatedContractAttrs.isResolved
    ) {
      updateAnswerAttrs = removeUndefinedProps({
        resolutionTime,
        resolverId: resolver.id,
      }) as Partial<Answer>
      // We have to update the denormalized answer data on the contract for the updateContractMetrics call
      updatedContractAttrs = {
        ...updatedContractAttrs,
        answers: unresolvedContract.answers.map((a) => ({
          ...a,
          ...updateAnswerAttrs,
          prob: resolutions ? (resolutions[a.id] ?? 0) / 100 : a.prob,
          resolutionProbability: a.prob,
        })),
      } as Partial<CPMMMultiContract> & { id: string }
    }

    const resolvedContract = {
      ...unresolvedContract,
      ...updatedContractAttrs,
    } as MarketContract

    // handle exploit where users can get negative payouts
    const negPayoutThreshold =
      resolvedContract.uniqueBettorCount < 100 ? -10 : -1000

    const userPayouts = groupPayoutsByUser(payouts)
    log('user payouts', { userPayouts })

    const negativePayouts = Object.values(userPayouts).filter(
      (p) => p < negPayoutThreshold
    )

    log('negative payouts', { negativePayouts })

    // Announced once the transaction has committed, not here: a try that
    // rolls back (a serialization failure the caller retries) would
    // otherwise announce answers resolved that never were.
    let answerUpdates: (Partial<Answer> & { id: string })[] = []
    if (updateAnswerAttrs && answerId) {
      const props = removeUndefinedProps({
        ...updateAnswerAttrs,
        subsidyPool: 0,
      })
      answerUpdates = [
        await updateAnswer(tx, answerId, props, { broadcast: false }),
      ]
    } else if (updateAnswerAttrs && isMultiCpmm(resolvedContract)) {
      answerUpdates = resolvedContract.answers.map((a) =>
        removeUndefinedProps({
          id: a.id,
          ...updateAnswerAttrs,
          prob: a.prob,
          resolutionProbability: a.resolutionProbability,
          subsidyPool: 0,
        })
      )
      await updateAnswers(tx, contractId, answerUpdates, { broadcast: false })
    }
    const { metricsByContract } = calculateUpdatedMetricsForContracts(
      [{ contract: resolvedContract, metrics: contractMetrics }],
      isIndieMC
    )
    const updatedContractMetrics = metricsByContract[resolvedContract.id] ?? []
    const updateMetricsQuery = bulkUpdateContractMetricsQuery(
      updatedContractMetrics
    )
    const { token } = resolvedContract
    const payoutFees =
      token === 'CASH'
        ? assessProfitFees(traderPayouts, updatedContractMetrics, answerId)
        : []

    const { balanceUpdatesQuery, insertTxnsQuery, balanceUpdates } =
      getPayUsersQueries(
        payouts,
        contractId,
        answerId,
        token,
        payoutFees,
        resolutionTime
      )
    const contractUpdateQuery = updateDataQuery(
      'contracts',
      'id',
      updatedContractAttrs
    )

    // The market as this resolution found it, under this resolution's key and
    // in its transaction, so the record exists exactly when the resolution
    // does. It holds the pending subsidy the resolution took (the market's
    // pool and the answers open to share it, each answer's own), which is
    // what unresolving it puts back. Before anything is paid: it fails if
    // another resolution holds the key.
    await recordContractEdit(
      unresolvedContract,
      resolver.id,
      Object.keys(updatedContractAttrs ?? {}),
      getResolutionEditKey(answerId, resolutionTime),
      tx
    )

    log('updating contract & processing payouts', { updatedContractAttrs })
    const results = await tx.multi(`
      ${balanceUpdatesQuery}; -- 1
      ${insertTxnsQuery}; -- 2
      ${contractUpdateQuery}; -- 3
      ${updateMetricsQuery}; -- 4
      `)
    const userUpdates = results[0] as UserUpdate[]
    if (
      outcome === 'CANCEL' &&
      !(staffOverrides && (isAdminId(resolver.id) || isModId(resolver.id)))
    ) {
      checkForNegativeBalancesAndPayouts(userUpdates, balanceUpdates)
    }

    // TODO: we may want to support clawing back trader bonuses on MC markets too
    const bonusUserUpdates: UserUpdate[] = []
    if (!answerId && outcome === 'CANCEL') {
      await undoUniqueBettorRewardsIfCancelResolution(
        tx,
        resolvedContract,
        (updates) => bonusUserUpdates.push(...updates)
      )
    }

    // Who is told of their payout: everyone paid, but a provider whose
    // liquidity payout is under Ṁ0.001 is told of none of it, on any market,
    // binary ones included (as the owner wants: before LP shares, a binary
    // market left out only a whole winning pool under Ṁ0.001, and told a
    // provider of a smaller part of a larger one). Payouts that small are
    // paid now, and left out of the notice.
    const notifiedPayouts = [
      ...liquidityPayouts
        .filter((p) => p.payout >= LIQUIDITY_PAYOUT_NOTICE_MIN)
        .map((p) => ({ ...p, deposit: p.payout })),
      ...traderPayouts,
    ]

    balances.push(...userUpdates, ...bonusUserUpdates)
    for (const child of await getConditionalChildren(tx, contractId)) {
      if (
        !child ||
        child.deleted ||
        child.isResolved ||
        !child.condition ||
        getConditionStatus(resolvedContract, child.condition) !== 'failed'
      )
        continue
      const childCreator = await getUser(child.creatorId, tx)
      if (!childCreator)
        throw new APIError(500, 'Conditional market creator missing')
      await resolveMarketHelper(
        child as MarketContract,
        resolver,
        childCreator,
        { outcome: 'CANCEL', conditionCancelled: true, staffOverrides },
        undefined,
        undefined,
        { tx, afterCommit, balances }
      )
    }

    return {
      resolvedContract,
      notifiedPayouts,
      updatedContractAttrs,
      userUpdates,
      updatedContractMetrics,
      answerUpdates,
      bonusUserUpdates,
    }
  }
  const {
    resolvedContract,
    notifiedPayouts,
    updatedContractAttrs,
    updatedContractMetrics,
    answerUpdates,
  } = cascade
    ? await resolveInTransaction(cascade.tx)
    : await pg.tx({ mode: SERIAL_MODE }, resolveInTransaction)

  afterCommit.push(async () => {
    if (answerUpdates.length > 0)
      broadcastUpdatedAnswers(resolvedContract.id, answerUpdates)
    broadcastUpdatedContract(resolvedContract.visibility, updatedContractAttrs)
    broadcastUpdatedMetrics(updatedContractMetrics)
    const userPayoutsWithoutLoans = groupPayoutsByUser(notifiedPayouts)

    await trackPublicEvent(resolver.id, 'resolve market', {
      resolution: outcome,
      contractId: resolvedContract.id,
    })

    await revalidateStaticProps(contractPath(resolvedContract))
    const userIdToContractMetric = keyBy(
      updatedContractMetrics.filter((m) =>
        answerId ? m.answerId === answerId : m.answerId == null
      ),
      'userId'
    )
    await createContractResolvedNotifications(
      resolvedContract,
      resolver,
      creator,
      outcome,
      probabilityInt,
      value,
      answerId,
      {
        userIdToContractMetric,
        userPayouts: userPayoutsWithoutLoans,
        creatorPayout: 0,
        resolutionProbability: resolvedContract.resolutionProbability,
        resolutions,
      }
    )
  })
  if (!cascade) {
    onTransactionState?.('committed')
    // A user may be paid by the source and multiple conditional markets.
    // Publish only the last balance written in the committed transaction.
    const finalBalances = finalUserBalances(balances)
    if (finalBalances.length > 0) broadcastUserUpdates(finalBalances)
    let firstError: unknown
    for (const notify of afterCommit) {
      try {
        await notify()
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError) throw firstError
  }
  return { contract: resolvedContract }
}

/**
 * One final balance per user from balance rows in the order a transaction
 * wrote them: each user's rows merged, later columns over earlier ones (the
 * clawback's row has no spice balance; the payout's has).
 */
export const finalUserBalances = (rows: UserUpdate[]): UserUpdate[] =>
  Object.values(groupBy(rows, (row) => row.id)).map((own) =>
    own.reduce((merged, row) => ({ ...merged, ...removeUndefinedProps(row) }))
  )

export const getPayoutInfo = (
  outcome: string | undefined,
  unresolvedContract: Contract,
  resolutions: { [key: string]: number } | undefined,
  probabilityInt: number | undefined,
  answerId: string | undefined,
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[],
  loanTracking?: {
    user_id: string
    contract_id: string
    answer_id: string | null
    loan_day_integral: number
    last_loan_update_time: number
  }[]
) => {
  const resolutionProbability =
    probabilityInt !== undefined ? probabilityInt / 100 : undefined

  const resolutionProbs = resolutions
    ? (() => {
        const total = sum(Object.values(resolutions))
        return mapValues(resolutions, (p) => p / total)
      })()
    : undefined

  // Calculate loan payouts with interest from loan tracking data
  const loanPayouts = getLoanPayoutsWithInterest(
    contractMetrics,
    loanTracking ?? [],
    answerId
  )

  // Calculate payouts using contract metrics instead of bets
  const { traderPayouts, liquidityPayouts, withheldLiquidityRefund } =
    getPayouts(
      outcome,
      unresolvedContract,
      contractMetrics,
      liquidities,
      resolutionProbs,
      resolutionProbability,
      answerId
    )

  const payoutsWithoutLoans = [
    ...liquidityPayouts.map((p) => ({ ...p, deposit: p.payout })),
    ...traderPayouts,
  ]

  if (!isProd())
    console.log(
      'trader payouts:',
      traderPayouts,
      'liquidity payout:',
      liquidityPayouts,
      'loan payouts:',
      loanPayouts
    )

  const payouts = [...payoutsWithoutLoans, ...loanPayouts].filter(
    (p) => p.payout !== 0
  )

  return {
    payoutsWithoutLoans,
    contractMetrics,
    resolutionProbs,
    resolutionProbability,
    payouts,
    traderPayouts,
    liquidityPayouts,
    withheldLiquidityRefund,
  }
}

type LoanTrackingData = {
  user_id: string
  contract_id: string
  answer_id: string | null
  loan_day_integral: number
  last_loan_update_time: number
}

const getLoanPayoutsWithInterest = (
  contractMetrics: ContractMetric[],
  loanTracking: LoanTrackingData[],
  answerId?: string
): Payout[] => {
  const now = Date.now()
  // Include metrics with either free loans or margin loans
  const metricsWithLoans = contractMetrics
    .filter((metric) => (metric.loan ?? 0) > 0 || (metric.marginLoan ?? 0) > 0)
    .filter((metric) => (answerId ? metric.answerId === answerId : true))

  const trackingByKey = keyBy(
    loanTracking,
    (t) => `${t.user_id}-${t.answer_id ?? ''}`
  )

  const metricsByUser = groupBy(metricsWithLoans, (metric) => metric.userId)

  const loansByUser = mapValues(metricsByUser, (metrics) =>
    sumBy(metrics, (metric) => {
      const freeLoan = metric.loan ?? 0
      const marginLoan = metric.marginLoan ?? 0

      if (freeLoan === 0 && marginLoan === 0) return 0

      const key = `${metric.userId}-${metric.answerId ?? ''}`
      const tracking = trackingByKey[key]

      // Free loan (loan field) - never has interest
      const freeLoanDeduction = -freeLoan

      // Margin loan (marginLoan field) - has interest
      let marginLoanDeduction = -marginLoan
      if (marginLoan > 0 && tracking) {
        // Finalize the integral up to now
        const daysSinceLastUpdate =
          (now - tracking.last_loan_update_time) / MS_PER_DAY
        const finalIntegral =
          tracking.loan_day_integral + marginLoan * daysSinceLastUpdate

        // Calculate interest only on margin loan
        const interest = finalIntegral * LOAN_DAILY_INTEREST_RATE
        marginLoanDeduction = -(marginLoan + interest)
      }

      return freeLoanDeduction + marginLoanDeduction
    })
  )

  return Object.entries(loansByUser).map(([userId, payout]) => ({
    userId,
    payout,
  }))
}

async function undoUniqueBettorRewardsIfCancelResolution(
  pg: SupabaseTransaction,
  contract: Contract,
  // The creator's balance change, to announce after the commit.
  onUserUpdates: (updates: UserUpdate[]) => void
) {
  const bonusTxnsOnThisContract = await pg.map<Txn>(
    `select * from txns where category = 'UNIQUE_BETTOR_BONUS'
      and to_id = $1
      and data->'data'->>'contractId' = $2`,
    [contract.creatorId, contract.id],
    convertTxn
  )

  log('total bonusTxnsOnThisContract ' + bonusTxnsOnThisContract.length)
  const totalBonusAmount = sumBy(bonusTxnsOnThisContract, (txn) => txn.amount)
  log('totalBonusAmount to be withdrawn ' + totalBonusAmount)

  if (totalBonusAmount === 0) {
    log('No bonus to cancel')
    return
  }

  const undoBonusTxn = {
    fromId: contract.creatorId,
    fromType: 'USER',
    toId: isProd()
      ? HOUSE_LIQUIDITY_PROVIDER_ID
      : DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
    toType: 'BANK',
    amount: totalBonusAmount,
    token: 'M$',
    category: 'CANCEL_UNIQUE_BETTOR_BONUS',
    data: {
      contractId: contract.id,
      ...(contract.conditionCancelled
        ? { resolutionTime: contract.resolutionTime }
        : {}),
    },
  } as Omit<CancelUniqueBettorBonusTxn, 'id' | 'createdTime'>

  const txn = await runTxnOutsideBetQueueIgnoringBalance(
    pg,
    undoBonusTxn,
    false,
    onUserUpdates
  )
  log(`Cancel Bonus txn for user: ${contract.creatorId} completed: ${txn.id}`)
}

export const getPayUsersQueries = (
  payouts: Payout[],
  contractId: string,
  answerId: string | undefined,
  token: ContractToken,
  payoutFees: Payout[],
  // Of the resolution paying out, recorded on each payout so that unresolving
  // it takes back these payouts and no others.
  resolutionTime?: number
) => {
  const payoutCash = token === 'CASH'
  const payoutToken = token === 'CASH' ? 'CASH' : 'M$'
  const mergedPayouts = checkAndMergePayouts(payouts)
  const payoutStartTime = Date.now()

  const balanceUpdates: {
    id: string
    balance?: number
    spiceBalance?: number
    totalDeposits?: number
    totalCashDeposits?: number
  }[] = []
  const txns: TxnData[] = []

  for (const { userId, payout, deposit } of mergedPayouts) {
    const userPayoutFees = payoutFees.filter((t) => t.userId === userId)
    if (userPayoutFees.length > 1) {
      throw new APIError(
        500,
        `Multiple payout fees for user: ${userId} on contract: ${contractId}`
      )
    }
    const payoutFee = userPayoutFees[0]?.payout ?? 0
    balanceUpdates.push({
      id: userId,
      [payoutCash ? 'cashBalance' : 'balance']: payout + payoutFee,
      [payoutCash ? 'totalCashDeposits' : 'totalDeposits']: deposit ?? 0,
    })

    txns.push({
      category: 'CONTRACT_RESOLUTION_PAYOUT',
      fromType: 'CONTRACT',
      fromId: contractId,
      toType: 'USER',
      toId: userId,
      amount: payout,
      token: payoutToken,
      data: removeUndefinedProps({
        deposit: deposit ?? 0,
        payoutStartTime,
        answerId,
        resolutionTime,
      }),
      description: 'Contract payout for resolution: ' + contractId,
    })
  }

  for (const { userId, payout } of payoutFees) {
    const balanceUpdate = balanceUpdates.find((b) => b.id === userId)
    if (!balanceUpdate) {
      balanceUpdates.push({
        id: userId,
        [payoutCash ? 'cashBalance' : 'balance']: payout,
      })
    }

    txns.push({
      category: 'CONTRACT_RESOLUTION_FEE',
      fromType: 'USER',
      fromId: userId,
      toType: 'BANK',
      toId: isProd()
        ? HOUSE_LIQUIDITY_PROVIDER_ID
        : DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
      amount: -payout,
      token: payoutToken,
      data: removeUndefinedProps({
        contractId,
        payoutStartTime,
        answerId,
      }),
    })
  }

  const balanceUpdatesQuery = bulkIncrementBalancesQuery(balanceUpdates)
  const insertTxnsQuery = bulkInsertQuery('txns', txns.map(txnToRow), false)

  return { balanceUpdatesQuery, insertTxnsQuery, balanceUpdates }
}

const checkAndMergePayouts = (payouts: Payout[]) => {
  for (const { payout, deposit } of payouts) {
    if (!isFinite(payout)) {
      throw new Error('Payout is not finite: ' + payout)
    }
    if (deposit !== undefined && !isFinite(deposit)) {
      throw new Error('Deposit is not finite: ' + deposit)
    }
  }

  // Each user's payouts added up exactly (sumExactlyIfPossible), so that a
  // large trading payout or loan, or a cancellation's large rows, can't
  // round away a small change in what else they are paid: the sum is off
  // by half an ulp of itself at most.
  const groupedPayouts = groupBy(payouts, 'userId')
  return Object.values(
    mapValues(groupedPayouts, (payouts, userId) => ({
      userId,
      payout: sumExactlyIfPossible(payouts.map((p) => p.payout)),
      deposit: sumExactlyIfPossible(payouts.map((p) => p.deposit ?? 0)),
    }))
  ).filter((p) => p!.payout !== 0 || p!.deposit !== 0)
}

const assessProfitFees = (
  payouts: Payout[],
  contractMetrics: Omit<ContractMetric, 'id'>[],
  answerId: string | undefined
) => {
  return uniqBy(payouts, 'userId')
    .map((payout) => {
      const contractMetric = contractMetrics.find(
        (m) => m.userId === payout.userId && m.answerId === (answerId ?? null)
      )
      if (!contractMetric) {
        throw new APIError(
          500,
          'Contract metric not found for user: ' + payout.userId
        )
      }

      const tax = contractMetric.profit * PROFIT_FEE_FRACTION
      return {
        userId: payout.userId,
        payout: contractMetric.profit > 0 ? -tax : 0,
      }
    })
    .filter((p) => p.payout !== 0)
}

export const checkForNegativeBalancesAndPayouts = (
  userUpdates: UserUpdate[],
  balanceDeltas: {
    id: string
    balance?: number
  }[]
) => {
  const negativeBalanceUsers = userUpdates.filter(
    (user) => user.balance !== undefined && user.balance < 0
  )
  // Only throw error if the balance update itself is below -1000
  const significantNegativeUpdatesOnNegativeBalanceUsers =
    negativeBalanceUsers.filter((user) => {
      const delta = balanceDeltas.find((d) => d.id === user.id)
      return delta && delta.balance !== undefined && delta.balance < -1000
    })

  if (significantNegativeUpdatesOnNegativeBalanceUsers.length > 0) {
    throw new APIError(
      400,
      `Negative balances & payouts too large as a result. Please tag @mods for help resolving this market.`
    )
  }
}
