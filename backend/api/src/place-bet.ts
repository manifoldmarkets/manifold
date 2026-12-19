import {
  fetchContractBetDataAndValidate,
  getMakerIdsFromBetResult,
  getRoundedLimitProb,
  getUniqueBettorBonusQuery,
  getUserBalancesAndMetrics,
  lockContractAndGetBetData,
  updateMakers,
} from 'api/helpers/bets'
import { onCreateBets } from 'api/on-create-bet'
import { Answer, answerP } from 'common/answer'
import { ValidatedAPIParams } from 'common/api/schema'
import { Bet, getNewBetId, LimitBet, maker } from 'common/bet'
import { MarginalBet } from 'common/calculate-metrics'
import {
  CPMM_MULTI_2_UNPRICED_ERROR,
  cpmmMultiTradeMissesSumToOne,
} from 'common/calculate-cpmm-arbitrage'
import {
  CpmmState,
  getCpmmProbability,
  isDrainedPool,
} from 'common/calculate-cpmm'
import {
  CPMM_MIN_POOL_QTY,
  MarketContract,
  MultiContract,
  isMultiCpmm,
} from 'common/contract'
import { ContractMetric } from 'common/contract-metric'
import { FLAT_TRADE_FEE } from 'common/fees'
import {
  BetInfo,
  CandidateBet,
  getBinaryCpmmBetInfo,
  getNewMultiCpmmBetInfo,
} from 'common/new-bet'
import { convertBet } from 'common/supabase/bets'
import { convertContract } from 'common/supabase/contracts'
import { convertTxn } from 'common/supabase/txns'
import { UniqueBettorBonusTxn } from 'common/txn'
import { User } from 'common/user'
import { filterDefined } from 'common/util/array'
import { EPSILON, floatingEqual } from 'common/util/math'
import { removeUndefinedProps } from 'common/util/object'
import { first, isEqual, maxBy, sumBy } from 'lodash'
import { betsQueue, ordersQueue } from 'shared/helpers/fn-queue'
import {
  bulkUpdateContractMetricsQuery,
  bulkUpdateUserMetricsWithNewBetsOnly,
  getContractMetrics,
} from 'shared/helpers/user-contract-metrics'
import { partialAnswerToRow } from 'shared/supabase/answers'
import { getBonusBannedUserIds } from 'shared/supabase/user-bans'
import {
  bulkInsertBetsQuery,
  cancelLimitOrdersQuery,
  insertZeroAmountLimitBet,
} from 'shared/supabase/bets'
import {
  createSupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import {
  broadcastUserUpdates,
  bulkIncrementBalancesQuery,
  incrementStreakQuery,
  UserUpdate,
} from 'shared/supabase/users'
import { bulkUpdateQuery, updateDataQuery } from 'shared/supabase/utils'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { log } from 'shared/utils'
import {
  broadcastUpdatedAnswers,
  broadcastUpdatedContract,
} from 'shared/websockets/helpers'
import { APIError, AuthedUser, type APIHandler } from './helpers/endpoint'
import { redeemShares } from './redeem-shares'

export const placeBet: APIHandler<'bet'> = async (props, auth) => {
  const isApi = auth.creds.kind === 'key'
  const { deps, contractId, dryRun } = props

  if (deps === undefined || dryRun) {
    return queueDependenciesThenBet(props, auth, isApi)
  }

  // Worst thing that could happen from wrong deps is contention
  const fullDeps = [auth.uid, contractId, ...(deps ?? [])]
  return await betsQueue.enqueueFn(() => {
    return placeBetMain(props, auth.uid, isApi)
  }, fullDeps)
}

const queueDependenciesThenBet = async (
  props: ValidatedAPIParams<'bet'>,
  auth: AuthedUser,
  isApi: boolean
) => {
  const { dryRun, contractId } = props
  const minimalDeps = [auth.uid, contractId]
  return await ordersQueue.enqueueFn(async () => {
    const { contract, answers, unfilledBets, balanceByUserId } =
      await fetchContractBetDataAndValidate(
        createSupabaseDirectClient(),
        props,
        auth.uid,
        isApi
      )
    // Simulate bet to see whose limit orders you match.
    const simulatedResult = calculateBetResult(
      props,
      contract,
      answers,
      unfilledBets,
      balanceByUserId
    )
    if (dryRun)
      return {
        result: {
          ...simulatedResult.newBet,
          betId: 'dry-run',
        },
        continue: () => Promise.resolve(),
      }

    const makerIds = getMakerIdsFromBetResult(simulatedResult)
    return await betsQueue.enqueueFn(async () => {
      return placeBetMain(props, auth.uid, isApi)
    }, [...minimalDeps, ...makerIds])
  }, minimalDeps)
}

export const placeBetMain = async (
  body: ValidatedAPIParams<'bet'>,
  uid: string,
  isApi: boolean
) => {
  const startTime = Date.now()
  const { contractId, replyToCommentId, deterministic, answerId, silent } = body
  // Fetch data outside transaction first to avoid locking all limit orderers
  const { user, contract, creator, answers, unfilledBets, balanceByUserId } =
    await fetchContractBetDataAndValidate(
      createSupabaseDirectClient(),
      body,
      uid,
      isApi
    )
  // Simulate bet to see whose limit orders you match.
  const simulatedResult = calculateBetResult(
    body,
    contract,
    answers,
    unfilledBets,
    balanceByUserId
  )
  const simulatedMakerIds = getMakerIdsFromBetResult(simulatedResult)

  const result = await runTransactionWithRetries(async (pgTrans) => {
    log(`Inside main transaction for ${uid} placing a bet on ${contractId}.`)
    // Re-read pool/answers/open limit orders under a FOR UPDATE lock on the
    // contract row, so each retry recomputes against current state rather than the
    // possibly-stale pre-transaction read.
    const {
      contract: lockedContract,
      answers: lockedAnswers,
      unfilledBets: lockedUnfilledBets,
      balanceByUserId: lockedMakerBalances,
    } = await lockContractAndGetBetData(pgTrans, body, uid)
    // Refetch just user balance and metrics in transaction, since queue only enforces contract and bets not changing.
    const { balanceByUserId, contractMetrics } =
      await getUserBalancesAndMetrics(
        pgTrans,
        [uid, ...simulatedMakerIds], // Fetch just the makers that matched in the simulation.
        lockedContract,
        answerId
      )
    user.balance = balanceByUserId[uid]
    if (user.balance < body.amount)
      throw new APIError(403, 'Insufficient balance.')

    // The other makers keep the balances read with their orders above. Taking
    // them to have all they need, as this did, fills any order the simulation
    // passed by because its maker was out of balance. The check below then
    // refuses the bet, and refuses it again every time it is retried.
    for (const [userId, balance] of Object.entries(lockedMakerBalances)) {
      if (!(userId in balanceByUserId)) balanceByUserId[userId] = balance
    }
    const newBetResult = calculateBetResult(
      body,
      lockedContract,
      lockedAnswers,
      lockedUnfilledBets,
      balanceByUserId
    )
    log(`Calculated new bet information for ${user.username} - auth ${uid}.`)
    const { newBet } = newBetResult
    if (!newBet.amount && !newBet.orderAmount && !newBet.shares) {
      throw new APIError(400, 'Betting allowed only between 1-99%.')
    }
    const actualMakerIds = getMakerIdsFromBetResult(newBetResult)
    log(
      'simulated makerIds',
      simulatedMakerIds,
      'actualMakerIds',
      actualMakerIds
    )
    if (!isEqual(simulatedMakerIds, actualMakerIds)) {
      log.warn('Matched limit orders changed from simulated values.')
      throw new APIError(503, 'Please try betting again.')
    }

    const betGroupId =
      isMultiCpmm(lockedContract) && lockedContract.shouldAnswersSumToOne
        ? getNewBetId()
        : undefined

    return await executeNewBetResult(
      pgTrans,
      newBetResult,
      lockedContract,
      user,
      creator,
      isApi,
      contractMetrics,
      balanceByUserId,
      replyToCommentId,
      betGroupId,
      deterministic,
      false,
      isApi ? undefined : silent
    )
  })

  const { newBet, betId, betGroupId } = result

  log(`Main transaction finished - auth ${uid}.`)
  // metrics.inc('app/bet_count', { contract_id: contractId })

  const continuation = async () => {
    await onCreateBets(result)
  }

  const time = Date.now() - startTime
  log(`Place bet took ${time}ms.`)

  return {
    result: { ...newBet, betId, betGroupId },
    continue: continuation,
  }
}

export const calculateBetResult = (
  body: ValidatedAPIParams<'bet'>,
  contract: MarketContract,
  answers: Answer[] | undefined,
  unfilledBets: LimitBet[],
  balanceByUserId: Record<string, number>
) => {
  const { amount, expiresMillisAfter } = body
  const { outcomeType, mechanism } = contract

  if (mechanism == 'cpmm-1') {
    // eslint-disable-next-line prefer-const
    let { outcome, limitProb, expiresAt } = body
    if (expiresAt && expiresAt < Date.now())
      throw new APIError(400, 'Bet cannot expire in the past.')

    if (limitProb !== undefined && outcomeType === 'BINARY') {
      const isRounded = floatingEqual(
        Math.round(limitProb * 100),
        limitProb * 100
      )
      if (!isRounded)
        throw new APIError(
          400,
          'limitProb must be in increments of 0.01 (i.e. whole percentage points)'
        )

      limitProb = Math.round(limitProb * 100) / 100
    }

    return getBinaryCpmmBetInfo(
      contract,
      outcome,
      amount,
      limitProb,
      unfilledBets,
      balanceByUserId,
      expiresAt,
      expiresMillisAfter
    )
  } else if (isMultiCpmm(contract)) {
    const { shouldAnswersSumToOne } = contract
    if (!body.answerId || !answers) {
      throw new APIError(400, 'answerId must be specified for multi bets')
    }

    const { answerId, outcome, limitProb, expiresAt } = body
    if (expiresAt && expiresAt < Date.now())
      throw new APIError(403, 'Bet cannot expire in the past.')
    const answer = answers.find((a) => a.id === answerId)
    if (!answer) throw new APIError(404, 'Answer not found')
    if (answer.resolution)
      throw new APIError(403, 'Answer is resolved and cannot be bet on')
    if (shouldAnswersSumToOne && answers.length < 2)
      throw new APIError(
        403,
        'Cannot bet until at least two answers are added.'
      )

    const roundedLimitProb = getRoundedLimitProb(limitProb)

    return getNewMultiCpmmBetInfo(
      contract,
      answers,
      answer,
      outcome,
      amount,
      roundedLimitProb,
      unfilledBets,
      balanceByUserId,
      expiresAt,
      expiresMillisAfter
    )
  } else {
    throw new APIError(
      400,
      'Contract type/mechanism not supported (or is no longer)'
    )
  }
}

export type NewBetResult = BetInfo & {
  makers?: maker[]
  ordersToCancel?: LimitBet[]
  otherBetResults?: {
    answer: Answer
    bet: CandidateBet<Bet>
    cpmmState: CpmmState
    makers: maker[]
    ordersToCancel: LimitBet[]
  }[]
}
// The taker's bets in legs of a request, as executeNewBetResult will write
// them. A multi-sell or a multi-bet runs one leg for each answer, one after
// another: each is given the legs still to come.
export const getTakerBetsOfLegs = (
  legs: NewBetResult[],
  userId: string
): MarginalBet[] =>
  legs.flatMap((leg) =>
    [leg.newBet, ...(leg.otherBetResults ?? []).map((r) => r.bet)].map(
      (bet) => ({ ...bet, userId })
    )
  )

export const executeNewBetResult = async (
  pgTrans: SupabaseTransaction,
  newBetResult: NewBetResult,
  contract: MarketContract,
  user: User,
  creator: User | undefined,
  isApi: boolean,
  contractMetrics: ContractMetric[],
  balanceByUserId: Record<string, number>,
  replyToCommentId?: string,
  betGroupId?: string,
  deterministic?: boolean,
  firstBetInMultiBet?: boolean,
  silent?: boolean,
  isMultiBet?: boolean,
  // The taker's bets in the legs of the same request that come after this
  // one, so are not stored yet (getTakerBetsOfLegs). A numeric market's
  // redemption counts them: this leg must not redeem shares a later leg sells.
  laterLegBets: MarginalBet[] = []
) => {
  const {
    newBet,
    otherBetResults,
    newPool,
    newTotalLiquidity,
    newP,
    makers,
    ordersToCancel,
  } = newBetResult
  const { mechanism } = contract
  if (
    mechanism == 'cpmm-1' &&
    (!newP ||
      !isFinite(newP) ||
      Math.min(...Object.values(newPool ?? {})) < CPMM_MIN_POOL_QTY)
  ) {
    throw new APIError(403, 'Trade too large for current liquidity pool.')
  }
  // A cpmm-multi-2 answer's p can sit as far from 0.5 as a binary market's, and a
  // big enough trade drains a pool side outright. Refuse it as a binary market
  // would, rather than let the answer write guard fail it with a 500. Not at
  // cpmm-1's CPMM_MIN_POOL_QTY: these pools open with far smaller sides.
  if (
    mechanism === 'cpmm-multi-2' &&
    [newPool, ...(otherBetResults ?? []).map((r) => r.cpmmState.pool)].some(
      (pool) => pool && isDrainedPool(pool)
    )
  ) {
    throw new APIError(403, 'Trade too large for current liquidity pool.')
  }
  // A single-answer cpmm-multi-2 trade the arbitrage couldn't price leaves the
  // probabilities missing summing to one, as one through an answer split off a
  // tiny Other can. Refuse it rather than write it. (A multi-answer trade
  // writes its legs one call at a time.)
  if (
    mechanism === 'cpmm-multi-2' &&
    isMultiCpmm(contract) &&
    contract.shouldAnswersSumToOne &&
    !isMultiBet &&
    newBet.answerId &&
    newPool &&
    cpmmMultiTradeMissesSumToOne(contract.answers, {
      [newBet.answerId]: newPool,
      ...Object.fromEntries(
        (otherBetResults ?? []).map((r) => [r.answer.id, r.cpmmState.pool])
      ),
    })
  ) {
    throw new APIError(403, CPMM_MULTI_2_UNPRICED_ERROR)
  }

  if (
    !isFinite(newBet.amount) ||
    !isFinite(newBet.shares) ||
    !isFinite(newBet.probAfter)
  ) {
    throw new APIError(
      500,
      'Bet calculation produced invalid number, please try again later.'
    )
  }

  const candidateBet = removeUndefinedProps({
    id: getNewBetId(),
    userId: user.id,
    isApi,
    silent,
    replyToCommentId,
    betGroupId,
    ...newBet,
  })

  // Just an unfilled limit order, no need to update metrics, maker shares, contract, etc.
  if (newBet.amount === 0) {
    const betRow = await insertZeroAmountLimitBet(candidateBet, pgTrans)
    log(`Inserted limit bet for ${user.username} - auth ${user.id}.`)
    return {
      contract,
      newBet,
      betId: betRow.bet_id,
      makers,
      cancelledLimitOrders: [],
      fullBets: [convertBet(betRow)],
      user,
      betGroupId,
      streakIncremented: false,
      updatedMetrics: [],
      bonusTxn: undefined,
      userUpdates: undefined,
      contractUpdate: undefined,
      answerUpdates: undefined,
      updatedMakers: [],
    }
  }
  const apiFee = isApi ? FLAT_TRADE_FEE : 0
  const betsToInsert: Bet[] = [candidateBet]
  const allOrdersToCancel: LimitBet[] = filterDefined(ordersToCancel ?? [])
  const userBalanceUpdates = [
    {
      id: user.id,
      balance: -newBet.amount - apiFee + (newBet.loanAmount ?? 0),
    },
  ]
  const makersByTakerBetId: Record<string, maker[]> = {
    [candidateBet.id]: makers ?? [],
  }
  const answerUpdates: {
    id: string
    poolYes: number
    poolNo: number
    prob: number
    volume: number
  }[] = []

  const sumsToOne = isMultiCpmm(contract) && contract.shouldAnswersSumToOne
  let bonusTxnQuery = 'select 1 where false'
  if (
    (!isMultiBet || firstBetInMultiBet) &&
    !contractMetrics.find(
      (m) =>
        m.userId === user.id &&
        (sumsToOne ? true : m.answerId == candidateBet.answerId)
    )
  ) {
    // The bonus goes to the answer's creator, or else the market's.
    const answerCreatorId =
      newBet.answerId && 'answers' in contract
        ? (contract.answers as Answer[]).find((a) => a.id == newBet.answerId)
            ?.userId
        : undefined
    const bonusBannedUserIds = await getBonusBannedUserIds(
      pgTrans,
      filterDefined([answerCreatorId, contract.creatorId])
    )
    const { balanceUpdate, txnQuery } = getUniqueBettorBonusQuery(
      contract,
      user,
      newBet,
      creator,
      bonusBannedUserIds
    )
    if (balanceUpdate) {
      userBalanceUpdates.push(balanceUpdate)
    }
    bonusTxnQuery = txnQuery
  }

  if (otherBetResults) {
    const otherBetsToInsert = filterDefined(
      otherBetResults.map((result) => {
        const { answer, bet, cpmmState, ordersToCancel, makers } = result
        // const { probBefore, probAfter } = bet
        // const smallEnoughToIgnore =
        //   probBefore < 0.001 &&
        //   probAfter < 0.001 &&
        //   Math.abs(probAfter - probBefore) < 0.00001

        // if (deterministic || !smallEnoughToIgnore || Math.random() < 0.01) {
        const candidateBet = removeUndefinedProps({
          id: getNewBetId(),
          userId: user.id,
          isApi,
          betGroupId,
          ...bet,
        })

        const { YES: poolYes, NO: poolNo } = cpmmState.pool
        // Use the answer's own p (cpmm-multi-2) so the denormalized `prob`
        // matches the read-path `probability`; p=0.5 ⇒ byte-identical for v1.
        const prob = getCpmmProbability(cpmmState.pool, answerP(answer))
        answerUpdates.push({
          id: answer.id,
          poolYes,
          poolNo,
          prob,
          volume: answer.volume + Math.abs(bet.amount),
        })
        makersByTakerBetId[candidateBet.id] = makers
        allOrdersToCancel.push(...ordersToCancel)
        return candidateBet
        // }

        // allOrdersToCancel.push(...ordersToCancel)
        // return undefined
      })
    )
    betsToInsert.push(...otherBetsToInsert)
  }

  // Multi-cpmm-1 contract: add main bet's answer update
  if (newBet.answerId && newPool) {
    const { YES: poolYes, NO: poolNo } = newPool
    const answer = (contract as MultiContract).answers.find(
      (a) => a.id === newBet.answerId
    )
    if (!answer) throw new APIError(404, 'Answer not found')
    // newP is only set for cpmm-1; for multi the per-answer p is unchanged by a
    // buy/sell, so use answer.p (= 0.5 for cpmm-multi-1 ⇒ byte-identical). This
    // keeps the denormalized `prob` consistent with the read-path `probability`.
    const prob = getCpmmProbability(newPool, answerP(answer))
    answerUpdates.push({
      id: newBet.answerId,
      poolYes,
      poolNo,
      prob,
      volume: answer.volume + Math.abs(newBet.amount),
    })
  }

  const isUniqueBettor =
    (!isMultiBet || firstBetInMultiBet) &&
    !contractMetrics.find((m) => m.userId === user.id)
  const lastBetTime =
    maxBy(betsToInsert, (b) => b.createdTime)?.createdTime ?? Date.now()
  const contractUpdate: Partial<MarketContract> & { id: string } =
    removeUndefinedProps({
      id: contract.id,
      lastBetTime,
      volume: contract.volume + sumBy(betsToInsert, (b) => Math.abs(b.amount)),
      lastUpdatedTime: lastBetTime,
      uniqueBettorCount: contract.uniqueBettorCount + (isUniqueBettor ? 1 : 0),
      ...(contract.mechanism === 'cpmm-1'
        ? {
            pool: newPool,
            p: newP,
            totalLiquidity: newTotalLiquidity,
            prob:
              newPool && newP ? getCpmmProbability(newPool, newP) : undefined,
          }
        : isMultiCpmm(contract) &&
          answerUpdates.length > 0 &&
          contract.answers.length > 0
        ? {
            answers: contract.answers.map((answer) => {
              const update = answerUpdates.find((au) => au.id === answer.id)
              return update
                ? {
                    ...answer,
                    poolYes: update.poolYes,
                    poolNo: update.poolNo,
                    prob: update.prob,
                    volume: update.volume,
                  }
                : answer
            }),
          }
        : {}),
    })

  const metrics =
    isMultiBet && !firstBetInMultiBet
      ? await getContractMetrics(
          pgTrans,
          [user.id],
          contract.id,
          filterDefined(betsToInsert.map((b) => b.answerId)),
          true
        )
      : contractMetrics

  const updatedMetrics = await bulkUpdateUserMetricsWithNewBetsOnly(
    pgTrans,
    betsToInsert,
    metrics,
    false
  )

  const {
    betsToInsert: makerRedemptionBetsToInsert,
    updatedMetrics: makerRedemptionAndFillUpdatedMetrics,
    balanceUpdates: makerRedemptionAndFillBalanceUpdates,
    bulkUpdateLimitOrdersQuery,
    updatedMakers,
    fillsAsBets: makerFillsAsBets,
  } = await updateMakers(
    makersByTakerBetId,
    contract,
    updatedMetrics,
    pgTrans,
    [...betsToInsert, ...laterLegBets]
  )
  // Create redemption bets for bettor w/o limit fills if needed:
  const {
    betsToInsert: bettorRedemptionBetsToInsert,
    updatedMetrics: bettorRedemptionUpdatedMetrics,
    balanceUpdates: bettorRedemptionBalanceUpdates,
  } = await redeemShares(
    pgTrans,
    [user.id],
    contract,
    [candidateBet],
    makerRedemptionAndFillUpdatedMetrics,
    // Not stored yet either: what was just redeemed for the makers, what was
    // just filled of their orders (the taker's own among them), and the
    // taker's bets in the legs to come.
    [...makerRedemptionBetsToInsert, ...makerFillsAsBets, ...laterLegBets]
  )

  const userBalanceUpdatesQuery = bulkIncrementBalancesQuery([
    ...userBalanceUpdates,
    ...makerRedemptionAndFillBalanceUpdates,
    ...bettorRedemptionBalanceUpdates,
  ])
  const insertedBets = [
    ...betsToInsert,
    ...makerRedemptionBetsToInsert,
    ...bettorRedemptionBetsToInsert,
  ]
  const insertBetsQuery = bulkInsertBetsQuery(insertedBets)
  const newMetrics = bettorRedemptionUpdatedMetrics.filter((m) => {
    const existingMetric = metrics.find(
      (m2) =>
        m2.userId === m.userId &&
        m2.answerId === m.answerId &&
        m2.contractId === m.contractId
    )
    return !existingMetric || !isEqual(existingMetric, m)
  })
  const metricsQuery = bulkUpdateContractMetricsQuery(newMetrics)
  const streakIncrementedQuery = incrementStreakQuery(user, newBet.createdTime)
  const contractUpdateQuery = updateDataQuery('contracts', 'id', contractUpdate)
  const answerUpdateQuery = bulkUpdateQuery(
    'answers',
    ['id'],
    answerUpdates.map(partialAnswerToRow)
  )
  const { query: cancelLimitsQuery, bets: cancelledLimitOrders } =
    cancelLimitOrdersQuery(allOrdersToCancel)
  const startTime = Date.now()
  const results = await pgTrans.multi(
    `
    ${userBalanceUpdatesQuery}; --0
    ${streakIncrementedQuery}; --1
    ${insertBetsQuery}; --2
    ${metricsQuery}; --3
    ${contractUpdateQuery}; --4
    ${answerUpdateQuery}; --5
    ${cancelLimitsQuery}; --6
    ${bulkUpdateLimitOrdersQuery}; --7
    ${bonusTxnQuery}; --8
     `
  )
  log(`placeBet bulk insert/update took ${Date.now() - startTime}ms`)
  const userUpdates = results[0] as UserUpdate[]
  if (userUpdates.length) {
    // A sale repays the loan on the shares it sells, which leaves the seller
    // short where those shares are now worth less than that loan.
    const loanAmount = newBet.loanAmount ?? 0
    const loanRepaid = Number.isFinite(loanAmount)
      ? Math.max(-loanAmount, 0)
      : 0
    for (const userUpdate of userUpdates) {
      const startBalance = balanceByUserId[userUpdate.id]
      // if negative balances, make sure the balance is higher than when they started
      const isShort = (balance: number) =>
        balance < -EPSILON && balance < startBalance
      if (isShort(userUpdate.balance)) {
        // The loan is why only if the trader would not be short without
        // repaying it. A trader can also be short as the maker of their own
        // orders.
        const shortForLoan =
          userUpdate.id === user.id && !isShort(userUpdate.balance + loanRepaid)
        throw new APIError(
          403,
          shortForLoan
            ? 'Insufficient balance to cover loans'
            : 'Maker has insufficient balance.'
        )
      }
    }
  }
  const streakIncremented = results[1][0].streak_incremented
  const newContract = results[4].map(convertContract)[0]
  const bonusTxn = first(results[8].map(convertTxn)) as
    | UniqueBettorBonusTxn
    | undefined

  // On normal contracts, we do this in on-create-bet
  if (isMultiBet) {
    broadcastUserUpdates(userUpdates)
    broadcastUpdatedContract(newContract.visibility, contractUpdate)
    broadcastUpdatedAnswers(newContract.id, answerUpdates)
  }

  return {
    contract,
    newBet,
    betId: betsToInsert[0].id,
    makers,
    cancelledLimitOrders: cancelledLimitOrders,
    fullBets: insertedBets,
    user,
    betGroupId,
    streakIncremented,
    bonusTxn,
    updatedMetrics: bettorRedemptionUpdatedMetrics,
    answerUpdates,
    contractUpdate,
    userUpdates,
    updatedMakers,
  }
}
