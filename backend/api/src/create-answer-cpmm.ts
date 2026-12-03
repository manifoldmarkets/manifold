import { followContractInternal } from 'api/follow-contract'
import {
  getUnfilledBets,
  getUnfilledBetsAndUserBalances,
  updateMakers,
} from 'api/helpers/bets'
import { Answer, getMaximumAnswers } from 'common/answer'
import { getCpmmInitialLiquidity } from 'common/antes'
import { getBanTypesForAction, isUserBanned } from 'common/ban-utils'
import { Bet, getNewBetId, LimitBet, maker } from 'common/bet'
import {
  AddAnswerRefusal,
  addAnswerToCpmmMulti2Pools,
  addCpmmMultiLiquidityAnswersSumToOne,
  getCpmmLiquidity,
  getCpmmProbability,
} from 'common/calculate-cpmm'
import {
  Contract,
  CPMMMultiContract,
  isMultiCpmm,
  Visibility,
} from 'common/contract'
import { ContractMetric } from 'common/contract-metric'
import { isAdminId } from 'common/envs/constants'
import { noFees } from 'common/fees'
import { getBetDownToOneMultiBetInfo } from 'common/new-bet'
import { answerNeedsApproval, PendingAnswer } from 'common/pending-answer'
import { canStaffAddSportsAnswers } from 'common/sports'
import { convertBet } from 'common/supabase/bets'
import { getAnswerCostFromLiquidity } from 'common/tier'
import { User } from 'common/user'
import { filterDefined } from 'common/util/array'
import { EPSILON, floatingEqual } from 'common/util/math'
import { removeUndefinedProps } from 'common/util/object'
import { randomString } from 'common/util/random'
import { groupBy, partition, sumBy, uniq } from 'lodash'
import { createNewAnswerOnContractNotification } from 'shared/create-notification'
import { betsQueue } from 'shared/helpers/fn-queue'
import { createPendingAnswerNotification } from 'shared/notifications/create-pending-answer-notifications'
import { submitPendingAnswer } from 'shared/pending-answers'
import {
  bulkUpdateContractMetricsQuery,
  getContractMetrics,
} from 'shared/helpers/user-contract-metrics'
import {
  getAnswersForContract,
  insertAnswer,
  updateAnswer,
  updateAnswers,
} from 'shared/supabase/answers'
import {
  bulkInsertBets,
  bulkInsertBetsQuery,
  cancelLimitOrders,
  insertBet,
} from 'shared/supabase/bets'
import { updateContract } from 'shared/supabase/contracts'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import {
  getNewAnswerLiquidityIssue,
  insertLiquidityAdjustments,
} from 'shared/helpers/liquidity-shares'
import {
  broadcastUserUpdates,
  bulkIncrementBalancesQuery,
  incrementBalance,
  UserUpdate,
} from 'shared/supabase/users'
import { FieldVal } from 'shared/supabase/utils'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { getContractSupabase, getUser, log } from 'shared/utils'
import {
  broadcastNewAnswer,
  broadcastOrders,
  broadcastPendingAnswersChanged,
  broadcastUpdatedAnswers,
  broadcastUpdatedContract,
  broadcastUpdatedMetrics,
  broadcastUpdatedUser,
} from 'shared/websockets/helpers'
import { APIError, APIHandler } from './helpers/endpoint'
import {
  getActiveUserBans,
  onlyUsersWhoCanPerformAction,
} from './helpers/rate-limit'
import { redeemShares } from './redeem-shares'

// (GPnn labels cite machine-checked proofs: https://github.com/evand/manifold-math/tree/main/cpmm-multi-2/proofs)
export const createAnswerCPMM: APIHandler<'market/:contractId/answer'> =
  onlyUsersWhoCanPerformAction('createAnswer', async (props, auth) => {
    const { contractId, text } = props
    // Adding answers to someone else's creator-only market is a staff power:
    // a signed-in session only. With an API key, staff are ordinary users.
    const staffPowers = auth.creds?.kind !== 'key'
    return await betsQueue.enqueueFn(
      () => createAnswerCpmmFull(contractId, text, auth.uid, staffPowers),
      [contractId, auth.uid]
    )
  })
const createAnswerCpmmFull = async (
  contractId: string,
  text: string,
  userId: string,
  staffPowers: boolean
) => {
  log('Received ' + contractId + ' ' + text)
  const contract = await verifyContract(contractId, userId, staffPowers)
  if (
    contract.outcomeType === 'MULTIPLE_CHOICE' &&
    answerNeedsApproval(contract, userId)
  )
    return await holdAnswerForApproval(contract, text, userId)
  const { newAnswerId, continuation } = await createAnswerCpmmMain(
    contract,
    text,
    userId
  )
  return { result: { newAnswerId }, continue: continuation }
}

// Where the market's creator reviews new answers, anyone else's is kept as a
// pending answer (common/pending-answer.ts) instead of being added: nothing
// is charged and no pool changes until it's approved, which comes back
// through createApprovedAnswer below.
const holdAnswerForApproval = async (
  contract: CPMMMultiContract,
  text: string,
  userId: string
) => {
  const pg = createSupabaseDirectClient()
  const { pendingAnswer, submitter } = await submitPendingAnswer(
    pg,
    contract,
    text,
    userId
  )
  broadcastPendingAnswersChanged(contract.id)
  const continuation = async () => {
    await createPendingAnswerNotification(contract, submitter, pendingAnswer)
  }
  return { result: { pendingAnswer }, continue: continuation }
}

// A pending answer being approved, for createAnswerCpmmMain.
type PendingAnswerApproval = {
  pendingAnswerId: number
  // The most its submitter agreed to pay for it (PendingAnswer.maxCost).
  maxCost: number
  // The creator or mod approving it; null when the wait they gave it ran out
  // and it's approved automatically.
  reviewerId: string | null
}

// Adds an answer that was held for approval, now that it has it, charging
// its submitter what adding it costs today. Throws, changing nothing, if the
// answer can't be added as things stand, or if it has been reviewed already.
export const createApprovedAnswer = async (
  pendingAnswer: PendingAnswer,
  reviewerId: string | null
) => {
  const { id, contractId, userId, text, maxCost } = pendingAnswer
  return await betsQueue.enqueueFn(async () => {
    log('Approving pending answer ' + id + ' on ' + contractId)
    // The checks adding an answer starts with (onlyUsersWhoCanPerformAction),
    // made of its submitter as they are now: someone banned since they
    // submitted it doesn't get an answer added. Worded for whoever is told.
    const submitter = await getUser(userId)
    if (!submitter || submitter.userDeleted)
      throw new APIError(
        403,
        reviewerId
          ? 'The user who submitted this answer no longer has an account'
          : 'Your account has been deleted'
      )
    const bans = await getActiveUserBans(userId)
    if (
      getBanTypesForAction('createAnswer').some((type) =>
        isUserBanned(bans, type)
      )
    )
      throw new APIError(
        403,
        reviewerId
          ? 'The user who submitted this answer is banned from creating answers'
          : 'You are banned from creating answers'
      )
    // A reviewer's approval covers a market that has since been made
    // creator-only. An automatic one doesn't: it adds the answer only where
    // its submitter could add it themselves.
    // The submitter's own staff powers don't come into it: the reviewer's
    // approval is what lets the answer in.
    const contract = await verifyContract(
      contractId,
      userId,
      false,
      reviewerId !== null
    )
    return await createAnswerCpmmMain(contract, text, userId, {
      pendingAnswerId: id,
      maxCost,
      reviewerId,
    })
  }, [contractId, userId])
}

const verifyContract = async (
  contractId: string,
  creatorId: string,
  staffPowers: boolean,
  approvedByReviewer = false
) => {
  const contract = await getContractSupabase(contractId)
  if (!contract) throw new APIError(404, 'Contract not found')
  if (contract.token !== 'MANA') {
    throw new APIError(403, 'Cannot add answers to sweepstakes question')
  }
  if (!isMultiCpmm(contract))
    throw new APIError(403, 'Requires a cpmm multiple choice contract')
  if (contract.outcomeType === 'NUMBER')
    throw new APIError(403, 'Cannot create new answers for numeric contracts')

  const { closeTime } = contract
  if (closeTime && Date.now() > closeTime)
    throw new APIError(403, 'Trading is closed')

  const addAnswersMode = contract.addAnswersMode

  if (!addAnswersMode || addAnswersMode === 'DISABLED') {
    throw new APIError(400, 'Adding answers is disabled')
  }

  if (
    contract.addAnswersMode === 'ONLY_CREATOR' &&
    contract.creatorId !== creatorId &&
    !(
      staffPowers &&
      (isAdminId(creatorId) || canStaffAddSportsAnswers(contract, creatorId))
    ) &&
    !approvedByReviewer
  ) {
    throw new APIError(403, 'Only the creator or an admin can create an answer')
  }

  return contract
}

// Websocket messages for the writes made inside the transaction, sent once it
// has committed. A serializable attempt can fail after its writes (another
// user's bet on the market commits mid-attempt) and be retried: broadcasting
// as each write ran would announce an answer, prices, cancelled orders,
// balances and liquidity that were rolled back. The client's new-answer hook
// keys answers by id, so it would show the phantom answer until a reload, and
// an attempt that fails for good (a 403 after the balance debit, or a third
// serialization failure) would leave the creator's balance and the market's
// liquidity wrong on every open page with no correcting message.
type PendingBroadcasts = {
  // The creator's balance and deposits after the answer fee (incrementBalance).
  creator?: Partial<User> & { id: string }
  newAnswer?: Answer
  // One entry per updateAnswer(s) call, sent as separate messages in that
  // order: the client applies the first update it finds for an answer in a
  // message, so two updates to Other must not be merged into one.
  answerUpdates: (Partial<Answer> & { id: string })[][]
  cancelledOrders: LimitBet[]
  // Balances and metrics of the Other holders whose positions
  // convertOtherAnswerShares refined and redeemed (empty when none were).
  userUpdates: UserUpdate[]
  metrics: ContractMetric[]
  // The contract's totalLiquidity after the answer fee was added to it.
  contract?: {
    visibility: Visibility
    update: Partial<Contract> & { id: string }
  }
}

const newPendingBroadcasts = (): PendingBroadcasts => ({
  answerUpdates: [],
  cancelledOrders: [],
  userUpdates: [],
  metrics: [],
})

// The creator's balance first, as before; then the answer, its prices and the
// cancelled orders in write order; then the Other holders' positions, which
// refer to the new answer; then the contract's liquidity.
const sendPendingBroadcasts = (
  contractId: string,
  pending: PendingBroadcasts
) => {
  if (pending.creator) broadcastUpdatedUser(pending.creator)
  if (pending.newAnswer) broadcastNewAnswer(pending.newAnswer)
  for (const updates of pending.answerUpdates) {
    broadcastUpdatedAnswers(contractId, updates)
  }
  broadcastOrders(pending.cancelledOrders)
  broadcastUserUpdates(pending.userUpdates)
  broadcastUpdatedMetrics(pending.metrics)
  if (pending.contract) {
    broadcastUpdatedContract(
      pending.contract.visibility,
      pending.contract.update
    )
  }
}

const createAnswerCpmmMain = async (
  contract: Awaited<ReturnType<typeof verifyContract>>,
  text: string,
  creatorId: string,
  // Set when this is a pending answer being approved: `creatorId` is then
  // its submitter, who may not be the one making the request.
  approval?: PendingAnswerApproval
) => {
  const { shouldAnswersSumToOne } = contract
  // Errors about the answer's creator are worded for whoever sees them: the
  // creator themself, unless someone else is approving their pending answer.
  const forReviewer = !!approval?.reviewerId

  // Chosen once, so a retried attempt inserts the same answer rather than a
  // second one under another id.
  const id = randomString()

  // At Postgres's default READ COMMITTED level, not the helper's SERIALIZABLE,
  // as in add-liquidity. On a big market this transaction reads thousands of
  // bets and metrics (every position in Other), so Postgres widens its read
  // locks to whole tables, and any serializable bet committing anywhere on the
  // site meanwhile aborts it: at ~10 bets a second, every attempt failed. The
  // row locks below order it against the writers it actually overlaps with
  // instead.
  const { newAnswer, user, pending, cost } = await runTransactionWithRetries(
    async (pgTrans) => {
      const pending = newPendingBroadcasts()
      // Taken first, as bets take it (lockContractAndGetBetData): bets and
      // sells on this market wait for this transaction before reading, and
      // liquidity adds, multi-sells and resolutions wait when they write the
      // row, then retry or fail to serialize. The mechanism picks the split
      // below, and a liquidity add can convert a cpmm-multi-1 market to
      // cpmm-multi-2 after `contract` was read, so it's read here, under the
      // lock.
      const {
        mechanism,
        resolved,
        closeTime,
        totalLiquidity: lockedLiquidity,
      } = await pgTrans.one<
        Pick<CPMMMultiContract, 'mechanism'> & {
          resolved: boolean
          closeTime: number | null
          totalLiquidity: number | null
        }
      >(
        `select mechanism,
            (resolution is not null or resolution_time is not null) as resolved,
            (extract(epoch from close_time) * 1000)::float8 as "closeTime",
            (data->>'totalLiquidity')::float8 as "totalLiquidity"
          from contracts where id = $1 for update`,
        [contract.id]
      )
      // verifyContract read the market before this transaction waited for
      // the lock; a resolution since then has paid out the pools this answer
      // is about to change.
      if (resolved) throw new APIError(403, 'This market has already resolved')
      const currentContract = { ...contract, mechanism }

      // An approval claims its pending answer here, in the transaction that
      // adds the answer, so the two commit or roll back together: an answer
      // that can't be added stays pending. Two approvals of one pending
      // answer (a double click, or the creator's and the automatic one) queue
      // on the contract lock above, and the second finds it's no longer
      // pending. So does one that lost to a denial or a withdrawal, which
      // change the same row in a single statement.
      if (approval) {
        const claimed = await pgTrans.oneOrNone(
          `update pending_answers
           set status = 'approved',
             reviewed_time = now(),
             reviewer_id = $2,
             answer_id = $3
           where id = $1 and status = 'pending'
           returning id`,
          [approval.pendingAnswerId, approval.reviewerId, id]
        )
        if (!claimed)
          throw new APIError(409, 'This answer has already been reviewed')
      }

      // Every row this transaction overwrites with values computed from what
      // it read (the answers' pools, the open orders' fills, the positions)
      // is locked before it's read, along with the creator, whose balance is
      // checked below. A writer that doesn't take the contract lock (the
      // per-answer drizzle, loans, cancelling an order) then either commits
      // first and is read here, or waits for this transaction, where under
      // SERIALIZABLE the overlap aborted one of them. Balances change by
      // atomic increments and need no lock. count(*), so the rows stay here.
      await pgTrans.multi(
        `select count(*) from (
          select 1 from answers where contract_id = $1 for update
        ) a;
        select count(*) from (
          select 1 from contract_bets
          where contract_id = $1 and is_filled = false and is_cancelled = false
          for update
        ) b;
        select count(*) from (
          select 1 from user_contract_metrics where contract_id = $1 for update
        ) m;
        select 1 from users where id = $2 for update`,
        [contract.id, creatorId]
      )
      // Checked once every lock is held: waiting for them can run past the
      // close.
      if (closeTime != null && Date.now() > closeTime)
        throw new APIError(403, 'Trading is closed')

      // The answer's cost, from the market and its answers as they are under
      // the locks: a withdrawal or another answer committed since the market
      // was first read changes it, and the cost is what goes into the pools
      // and what the answer's LP shares are priced for.
      const answers = await getAnswersForContract(pgTrans, contract.id)
      const answerCost = getAnswerCostFromLiquidity(
        lockedLiquidity ?? contract.totalLiquidity,
        answers.length
      )

      // The submitter of a pending answer agreed to what an answer cost when
      // they submitted it. The cost steps up with the market's liquidity, as
      // much as tenfold, so an approval never charges them more than that.
      if (approval && answerCost > approval.maxCost)
        throw new APIError(
          403,
          `Adding an answer now costs M${answerCost}, more than the M${approval.maxCost} it cost when this one was submitted. It can be submitted again at the new cost.`
        )

      const user = await getUser(creatorId, pgTrans)
      if (!user)
        throw new APIError(
          401,
          forReviewer
            ? "The submitter's account was not found"
            : 'Your account was not found'
        )

      if (user.balance < answerCost)
        throw new APIError(
          403,
          forReviewer
            ? `${user.name} doesn't have the M${answerCost} it costs to add this answer`
            : 'Insufficient balance, need M' + answerCost
        )

      pending.creator = await incrementBalance(
        pgTrans,
        user.id,
        { balance: -answerCost, totalDeposits: -answerCost },
        { broadcast: false }
      )

      const unresolvedAnswers = answers.filter((a) => !a.resolution)
      const maxAnswers = getMaximumAnswers(shouldAnswersSumToOne)
      if (unresolvedAnswers.length >= maxAnswers) {
        throw new APIError(
          403,
          `Cannot add an answer: Maximum number (${maxAnswers}) of open answers reached.`
        )
      }

      const poolYes = answerCost
      const poolNo = answerCost
      const totalLiquidity = answerCost
      const prob = 0.5

      const n = answers.length
      const createdTime = Date.now()
      const newAnswer: Answer = removeUndefinedProps({
        id,
        index: n,
        contractId: contract.id,
        createdTime,
        userId: user.id,
        text,
        isOther: false,
        poolYes,
        poolNo,
        p: 0.5, // balanced pool at p=0.5; v2 lossless split sets per-answer p (PR2 late add-on)
        prob,
        totalLiquidity,
        subsidyPool: 0,
        probChanges: { day: 0, week: 0, month: 0 },
        volume: 0,
      })

      const updatedAnswers: Answer[] = []
      if (shouldAnswersSumToOne) {
        if (mechanism === 'cpmm-multi-2') {
          await createAnswerAndSumAnswersToOneV2(
            pgTrans,
            currentContract,
            answers,
            newAnswer,
            answerCost,
            pending
          )
        } else {
          await createAnswerAndSumAnswersToOne(
            pgTrans,
            user,
            currentContract,
            answers,
            newAnswer,
            answerCost,
            pending
          )
        }
        const updatedAnswers = await getAnswersForContract(pgTrans, contract.id)
        const redeemed = await convertOtherAnswerShares(
          pgTrans,
          currentContract,
          updatedAnswers,
          newAnswer.id
        )
        pending.userUpdates = redeemed.userUpdates
        pending.metrics = redeemed.updatedMetrics
      } else {
        pending.newAnswer = await insertAnswer(pgTrans, newAnswer, {
          broadcast: false,
        })
      }

      const updatedContract = (await updateContract(
        pgTrans,
        contract.id,
        { totalLiquidity: FieldVal.increment(answerCost) },
        { broadcast: false }
      )) as CPMMMultiContract
      // What updateContract would have broadcast: the updated field read back
      // from the row.
      pending.contract = {
        visibility: updatedContract.visibility,
        update: {
          id: contract.id,
          totalLiquidity: updatedContract.totalLiquidity,
        },
      }

      const lp = getCpmmInitialLiquidity(
        user.id,
        currentContract,
        answerCost,
        createdTime,
        newAnswer.id
      )

      // On a market that keeps LP shares, the LP shares the answer's
      // liquidity is issued, under the locks taken above, once the answer is
      // in: at what the pools are worth now less the answer's own riskless
      // Ṁ(answerCost) in every outcome, i.e. the old pools at the prices the
      // split left (getNewAnswerLiquidityIssue). Priced before the split, the
      // split's own repricing of the old pools would go to the answer's
      // creator. Elsewhere main's row, at par.
      const priced = await getNewAnswerLiquidityIssue(
        pgTrans,
        contract.id,
        user.id,
        answerCost,
        newAnswer.id
      )
      await insertLiquidityAdjustments(pgTrans, currentContract, priced)
      await insertLiquidity(pgTrans, {
        ...lp,
        ...(priced ? { shares: priced.shares } : {}),
      })

      return { newAnswer, updatedAnswers, user, pending, cost: answerCost }
    },
    3,
    { mode: 'default' }
  )
  sendPendingBroadcasts(contract.id, pending)
  if (approval) broadcastPendingAnswersChanged(contract.id)

  const continuation = async () => {
    await createNewAnswerOnContractNotification(
      newAnswer.id,
      user,
      text,
      contract,
      // Whoever just approved it knows.
      approval?.reviewerId ?? undefined
    )
    const pg = createSupabaseDirectClient()
    await followContractInternal(pg, contract.id, true, creatorId)
  }
  return { newAnswerId: newAnswer.id, cost, continuation }
}

async function createAnswerAndSumAnswersToOne(
  pgTrans: SupabaseTransaction,
  user: User,
  contract: CPMMMultiContract,
  answers: Answer[],
  newAnswer: Answer,
  answerCost: number,
  pending: PendingBroadcasts
) {
  const [otherAnswers, answersWithoutOther] = partition(
    answers,
    (a) => a.isOther
  )
  const otherAnswer = otherAnswers[0]
  if (!otherAnswer) {
    throw new APIError(
      500,
      '"Other" answer not found, and is required for adding new answers.'
    )
  }

  // 1. Create a mana budget including answerCost, and shares from Other.
  // 2. Keep track of excess Yes and No shares of Other. Other has been divided
  // into three pieces: mana, excessYesShares, excessNoShares.
  // 3a. Recreate liquidity for the new answer and other by spending mana.
  // 3b. Add excessYesShares to both other and the new answer's pools.
  // These Yes shares can be copied because, conceptually, if the new answer is split out of Other,
  // then original yes shares in Other should pay out if either it or Other is chosen.
  // Note that the new answer has up to answerCost liquidity, while the remainder of liquidity,
  // which could be a lot, is spent on the other answer.
  // 4. Convert excess No shares in Other into Yes shares in all the previous answers and add them
  // to previous answers' pools.
  // 5. Probability sum is now greater than 1. Bet it down equally.
  // Proof of >1 prob sum:
  // a. If there are excess Yes shares, then old answer probs are unchanged, so
  // prob of new answer + prob of other answer must be > than previous prob of other answer. Empirically true...
  // b. If there are excess No shares, then new answer & other answer each has 50% prob.
  // 6. Betting it down to 1 produces mana, which we then insert as subsidy.
  const mana = answerCost + Math.min(otherAnswer.poolYes, otherAnswer.poolNo)
  const excessYesShares = Math.max(0, otherAnswer.poolYes - otherAnswer.poolNo)
  const excessNoShares = Math.max(0, otherAnswer.poolNo - otherAnswer.poolYes)

  const answerCostOrHalf = Math.min(answerCost, mana / 2)
  const newAnswerPool = {
    YES: answerCostOrHalf + excessYesShares,
    NO: answerCostOrHalf,
  }
  const newOtherPool = {
    YES: mana - answerCostOrHalf + excessYesShares,
    NO: mana - answerCostOrHalf,
  }

  const newAnswerProb = getCpmmProbability(newAnswerPool, 0.5)
  const otherProb = getCpmmProbability(newOtherPool, 0.5)
  const n = answers.length

  newAnswer = {
    ...newAnswer,
    index: n - 1,
    poolYes: newAnswerPool.YES,
    poolNo: newAnswerPool.NO,
    prob: newAnswerProb,
    totalLiquidity: answerCostOrHalf,
  }

  const updatedOtherAnswerProps = {
    totalLiquidity: newOtherPool.NO,
    index: n,
  }

  const updatedOtherAnswer = {
    ...otherAnswer,
    ...updatedOtherAnswerProps,
    poolYes: newOtherPool.YES,
    poolNo: newOtherPool.NO,
    prob: otherProb,
  }

  const updatedPreviousAnswers = answersWithoutOther.map((a) => ({
    ...a,
    poolYes: a.poolYes + excessNoShares,
  }))

  const answersWithNewAnswer = [
    ...updatedPreviousAnswers,
    newAnswer,
    updatedOtherAnswer,
  ]
  const { unfilledBets, balanceByUserId, contractMetrics } =
    await getUnfilledBetsAndUserBalances(pgTrans, contract, user.id)

  // Cancel limit orders on Other answer.
  const [unfilledBetsOnOther, unfilledBetsExcludingOther] = partition(
    unfilledBets,
    (b) => b.answerId === otherAnswer.id
  )

  const { betResults, extraMana } = getBetDownToOneMultiBetInfo(
    contract,
    answersWithNewAnswer,
    unfilledBetsExcludingOther,
    balanceByUserId
  )

  log('New answer', { newAnswer })
  log('Other answer', { updatedOtherAnswer })
  log('extraMana ' + extraMana)
  log('bet amounts', {
    amounts: betResults.map((r) =>
      sumBy(r.takers.slice(0, r.takers.length - 1), (t) => t.amount)
    ),
    shares: betResults.map((r) =>
      sumBy(r.takers.slice(0, r.takers.length - 1), (t) => t.shares)
    ),
  })

  const poolsByAnswer = Object.fromEntries(
    betResults.map((r) => [
      r.answer.id,
      r.cpmmState.pool as { YES: number; NO: number },
    ])
  )
  for (const [answerId, pool] of Object.entries(poolsByAnswer)) {
    const { YES: poolYes, NO: poolNo } = pool
    const prob = poolNo / (poolYes + poolNo)
    log('After arbitrage answer ', {
      answerText: newAnswer.text,
      answerId,
      poolYes,
      poolNo,
      prob,
    })
  }
  const newPoolsByAnswer = addCpmmMultiLiquidityAnswersSumToOne(
    poolsByAnswer,
    extraMana
  )

  const answerUpdates: Pick<Answer, 'id' | 'poolNo' | 'poolYes' | 'prob'>[] = []
  const allOrdersToCancel: LimitBet[] = []
  const makerIDsByTakerBetId: Record<string, maker[]> = {}
  let allUpdatedMetrics: ContractMetric[] = []
  for (const result of betResults) {
    const { answer, bet, makers, ordersToCancel } = result

    const { insertedBet: betRow, updatedMetrics } = await insertBet(
      {
        userId: user.id,
        isApi: false,
        ...bet,
      },
      pgTrans,
      contractMetrics
    )
    allUpdatedMetrics = updatedMetrics
    const pool = newPoolsByAnswer[answer.id]
    const { YES: poolYes, NO: poolNo } = pool
    const prob = getCpmmProbability(pool, 0.5)
    answerUpdates.push({
      id: answer.id,
      poolYes,
      poolNo,
      prob,
    })
    if (makers) {
      makerIDsByTakerBetId[betRow.bet_id] = makers
    }

    allOrdersToCancel.push(...ordersToCancel)
  }
  const {
    betsToInsert: makerRedemptionBetsToInsert,
    updatedMetrics: makerRedemptionAndFillUpdatedMetrics,
    balanceUpdates: makerRedemptionAndFillBalanceUpdates,
    bulkUpdateLimitOrdersQuery,
  } = await updateMakers(
    makerIDsByTakerBetId,
    contract,
    allUpdatedMetrics,
    pgTrans
  )

  const makerRedemptionBetsQuery = bulkInsertBetsQuery(
    makerRedemptionBetsToInsert
  )
  const makerMetricsQuery = bulkUpdateContractMetricsQuery(
    makerRedemptionAndFillUpdatedMetrics
  )
  const makerBalanceUpdatesQuery = bulkIncrementBalancesQuery(
    makerRedemptionAndFillBalanceUpdates
  )

  const makerUpdateResults = await pgTrans.multi(`
    ${makerRedemptionBetsQuery}; --0
    ${makerMetricsQuery}; --1
    ${makerBalanceUpdatesQuery}; --2
    ${bulkUpdateLimitOrdersQuery}; --3
  `)

  const makerUserUpdates = makerUpdateResults[2] as UserUpdate[]
  for (const userUpdate of makerUserUpdates) {
    if (
      userUpdate.balance < -EPSILON &&
      userUpdate.balance < balanceByUserId[userUpdate.id]
    ) {
      throw new APIError(403, 'Maker has insufficient balance.')
    }
  }

  log('inserting new answer')
  pending.newAnswer = await insertAnswer(pgTrans, newAnswer, {
    broadcast: false,
  })
  log('updating index and liquidity of Other')
  pending.answerUpdates.push([
    await updateAnswer(pgTrans, otherAnswer.id, updatedOtherAnswerProps, {
      broadcast: false,
    }),
  ])

  for (const answer of answerUpdates) {
    log('Updating answer ', answer)
  }
  await updateAnswers(pgTrans, contract.id, answerUpdates, { broadcast: false })
  pending.answerUpdates.push(answerUpdates)

  allOrdersToCancel.push(...unfilledBetsOnOther)
  pending.cancelledOrders = await cancelLimitOrders(
    pgTrans,
    allOrdersToCancel,
    { broadcast: false }
  )
}

// A probability as a percentage, with the decimals that tell it from 0% or
// 100%: one, or two significant ones of its distance from the nearer edge. A
// level something has to get above is rounded up and one it has to get below
// down. Only a few ulps of the product are taken as rounding (98.9 held as
// 98.89999999999999 stays 98.9), so a level a hair above 1.1% shows as 1.2%.
const percent = (prob: number, round?: 'up' | 'down') => {
  const value = prob * 100
  const edge = Math.min(value, 100 - value)
  const decimals =
    edge >= 1 || !(edge > 0)
      ? 1
      : Math.min(10, Math.ceil(-Math.log10(edge)) + 1)
  const scale = 10 ** decimals
  const steps =
    round === 'up'
      ? Math.ceil(value * scale * (1 - 4 * Number.EPSILON))
      : round === 'down'
      ? Math.floor(value * scale * (1 + 4 * Number.EPSILON))
      : Math.round(value * scale)
  return (steps / scale).toFixed(decimals).replace(/\.?0+$/, '') + '%'
}

// What stopped addAnswerToCpmmMulti2Pools, for the person adding the answer.
// It refuses only where the prices have no room for a new answer to open at
// any price: Other is too low to give one, and the listed answers can't. The
// level Other needs is worked out for the sets the split's search stopped at,
// on the pools as they are, so it's what Other needs give or take a few
// percent of it: "about".
export const addAnswerRefusalMessage = (
  refusal: AddAnswerRefusal,
  answers: Answer[]
) => {
  if (refusal.cause === 'pools')
    return "Can't add an answer: one of this market's answers has a pool that's empty, or too small or too large to price."
  if (refusal.cause === 'precision')
    return "Can't add an answer: this market's pools are too large or too small to split without rounding errors."
  const otherIs = percent(refusal.otherProb)
  if (refusal.cause === 'other-pool')
    return `Can't add an answer: Other's pool holds too few NO shares to be split at its price of ${otherIs}.`
  const { otherProbNeeded, answerId, answerProb, answerProbNeeded } = refusal
  const otherNeeds = percent(otherProbNeeded, 'up')
  // Where one answer holds nearly all of the price, it's what a trader sees
  // in the way: name it, with the price it has to come down to.
  const favourite =
    answerProb !== undefined && answerProb >= 0.9
      ? answers.find((a) => a.id === answerId)
      : undefined
  if (
    favourite &&
    answerProb !== undefined &&
    answerProbNeeded !== undefined &&
    answerProbNeeded > 0
  ) {
    const text =
      favourite.text.length > 60
        ? favourite.text.slice(0, 57) + '...'
        : favourite.text
    return `Can't add an answer while "${text}" is at ${percent(
      answerProb
    )}. There's no room for a new answer to open: Other is at ${otherIs} and needs about ${otherNeeds}, which takes "${text}" down to about ${percent(
      answerProbNeeded,
      'down'
    )}.`
  }
  return `Can't add an answer while Other is at ${otherIs}. It needs about ${otherNeeds}: the listed answers can't give up enough of their prices to make room for a new one.`
}

// cpmm-multi-2: split "Other" into the new answer and a new Other with
// addAnswerToCpmmMulti2Pools, which keeps every share in the pools (so each
// liquidity provider's share of them is unchanged) and puts the fee for the
// answer into the new answer's pool. The new answer opens at half of what
// Other has, or 2% if that's more (newAnswerOpeningProb), out of Other while
// Other can spare it, and otherwise partly out of the listed answers; lower
// where the pools can't back that, and not at all (a 403 that says why,
// nothing charged) where they have no room for it at any price.
// Users' own positions in Other are refined the same way by
// convertOtherAnswerShares.
async function createAnswerAndSumAnswersToOneV2(
  pgTrans: SupabaseTransaction,
  contract: CPMMMultiContract,
  answers: Answer[],
  newAnswer: Answer,
  answerCost: number,
  pending: PendingBroadcasts
) {
  const otherAnswer = answers.find((a) => a.isOther)
  if (!otherAnswer) {
    throw new APIError(
      500,
      '"Other" answer not found, and is required for adding new answers.'
    )
  }

  const split = addAnswerToCpmmMulti2Pools(
    Object.fromEntries(
      answers.map((a) => [
        a.id,
        { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
      ])
    ),
    otherAnswer.id,
    newAnswer.id,
    answerCost
  )
  if (split.refusal)
    throw new APIError(403, addAnswerRefusalMessage(split.refusal, answers))
  const { pools } = split
  const poolFields = (answerId: string) => {
    const { pool, p } = pools[answerId]
    return {
      poolYes: pool.YES,
      poolNo: pool.NO,
      p,
      prob: getCpmmProbability(pool, p),
    }
  }

  const n = answers.length
  const newAnswerFields = poolFields(newAnswer.id)
  pending.newAnswer = await insertAnswer(
    pgTrans,
    {
      ...newAnswer,
      ...newAnswerFields,
      index: n - 1,
      totalLiquidity: getCpmmLiquidity(
        pools[newAnswer.id].pool,
        pools[newAnswer.id].p
      ),
      subsidyPool: 0,
    },
    { broadcast: false }
  )
  const answerUpdates = answers.map((a) => ({ id: a.id, ...poolFields(a.id) }))
  await updateAnswers(pgTrans, contract.id, answerUpdates, { broadcast: false })
  pending.answerUpdates.push(answerUpdates)
  pending.answerUpdates.push([
    await updateAnswer(
      pgTrans,
      otherAnswer.id,
      {
        index: n,
        totalLiquidity: getCpmmLiquidity(
          pools[otherAnswer.id].pool,
          pools[otherAnswer.id].p
        ),
      },
      { broadcast: false }
    ),
  ])

  // Other's resting limit orders were priced against the old Other. Listed
  // answers keep theirs while their prices hold. Where they give some of their
  // price to the new answer (addAnswerToCpmmMulti2Pools), the YES orders their
  // new prices have passed are cancelled rather than left crossed. Every
  // listed answer gives price once Other is below 3%, so the market's order
  // book is read once rather than once per answer while the contract row is
  // locked.
  const unfilledBetsByAnswer = groupBy(
    await getUnfilledBets(pgTrans, contract.id),
    (bet) => bet.answerId
  )
  const ordersToCancel = [...(unfilledBetsByAnswer[otherAnswer.id] ?? [])]
  for (const a of answers) {
    if (a.isOther) continue
    const prob = poolFields(a.id).prob
    const was = getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
    if (floatingEqual(prob, was)) continue
    const orders = unfilledBetsByAnswer[a.id] ?? []
    ordersToCancel.push(
      ...orders.filter((bet) => bet.outcome === 'YES' && bet.limitProb > prob)
    )
  }
  pending.cancelledOrders = await cancelLimitOrders(pgTrans, ordersToCancel, {
    broadcast: false,
  })
}

// Returns the balance and metric updates of the users whose refined positions
// were redeemed, for the caller to broadcast once its transaction commits.
async function convertOtherAnswerShares(
  pgTrans: SupabaseDirectClient,
  contract: CPMMMultiContract,
  answers: Answer[],
  newAnswerId: string
): Promise<{ userUpdates: UserUpdate[]; updatedMetrics: ContractMetric[] }> {
  const now = Date.now()

  const contractId = answers[0].contractId
  const newAnswer = answers.find((a) => a.id === newAnswerId)!
  const otherAnswer = answers.find((a) => a.isOther)!

  const bets = await pgTrans.map(
    `select * from contract_bets where contract_id = $1 and answer_id = $2`,
    [contractId, otherAnswer.id],
    convertBet
  )

  const betsByUserId = groupBy(bets, (b) => b.userId)
  const newBets: Bet[] = []

  // Gain YES shares in new answer for each YES share in Other.
  for (const [userId, bets] of Object.entries(betsByUserId)) {
    const position = sumBy(
      bets,
      (b) => b.shares * (b.outcome === 'YES' ? 1 : -1)
    )
    if (!floatingEqual(position, 0) && position > 0) {
      const freeYesSharesBet: Bet = {
        id: getNewBetId(),
        contractId,
        userId,
        answerId: newAnswer.id,
        outcome: 'YES',
        shares: position,
        amount: 0,
        isCancelled: false,
        isFilled: true,
        loanAmount: 0,
        probBefore: newAnswer.prob,
        probAfter: newAnswer.prob,
        createdTime: now,
        fees: noFees,
        isRedemption: true,
        isApi: false,
      }
      newBets.push(freeYesSharesBet)
    }
  }

  // Convert NO shares in Other answer to YES shares in all other answers (excluding new answer).
  for (const [userId, bets] of Object.entries(betsByUserId)) {
    const now = Date.now()
    const noPosition = sumBy(
      bets,
      (b) => b.shares * (b.outcome === 'YES' ? -1 : 1)
    )
    if (!floatingEqual(noPosition, 0) && noPosition > 0) {
      const convertNoSharesBet: Bet = {
        id: getNewBetId(),
        contractId,
        userId,
        answerId: otherAnswer.id,
        outcome: 'NO',
        shares: -noPosition,
        amount: 0,
        isCancelled: false,
        isFilled: true,
        loanAmount: 0,
        probBefore: otherAnswer.prob,
        probAfter: otherAnswer.prob,
        createdTime: now,
        fees: noFees,
        isRedemption: true,
        isApi: false,
      }
      newBets.push(convertNoSharesBet)

      const previousAnswers = answers.filter(
        (a) => a.id !== newAnswer.id && a.id !== otherAnswer.id
      )
      for (const answer of previousAnswers) {
        const gainYesSharesBet: Bet = {
          id: getNewBetId(),
          contractId,
          userId,
          answerId: answer.id,
          outcome: 'YES',
          shares: noPosition,
          amount: 0,
          isCancelled: false,
          isFilled: true,
          loanAmount: 0,
          probBefore: answer.prob,
          probAfter: answer.prob,
          createdTime: now,
          fees: noFees,
          isRedemption: true,
          isApi: false,
        }
        newBets.push(gainYesSharesBet)
      }
    }
  }
  const contractMetrics = await getContractMetrics(
    pgTrans,
    newBets.map((b) => b.userId),
    contractId,
    filterDefined(newBets.map((b) => b.answerId)),
    true
  )

  const { updatedMetrics } = await bulkInsertBets(
    pgTrans,
    newBets,
    contractMetrics
  )

  // Redeem shares for users who may now have both YES and NO on the same answers
  // This happens when a user had NO on Other AND NO on other answers - the conversion
  // gives them YES shares on previous answers, creating YES+NO pairs that should redeem
  const userIds = uniq(newBets.map((b) => b.userId))
  const {
    betsToInsert: redemptionBets,
    updatedMetrics: redemptionUpdatedMetrics,
    balanceUpdates,
  } = await redeemShares(pgTrans, userIds, contract, newBets, updatedMetrics)

  if (redemptionBets.length > 0) {
    log('Redeeming shares after convertOtherAnswerShares', {
      redemptionBetsCount: redemptionBets.length,
      balanceUpdatesCount: balanceUpdates.length,
    })

    // Insert redemption bets, update metrics, and update balances in one query
    // Note: We use the query builders instead of bulkInsertBets to avoid
    // double-updating metrics (redeemShares already calculated the final metrics)
    const insertBetsQuery = bulkInsertBetsQuery(redemptionBets)
    const metricsQuery = bulkUpdateContractMetricsQuery(
      redemptionUpdatedMetrics
    )
    const balanceQuery = bulkIncrementBalancesQuery(balanceUpdates)

    const results = await pgTrans.multi(
      `${insertBetsQuery}; ${metricsQuery}; ${balanceQuery}`
    )

    const userUpdates = results[2] as UserUpdate[]
    return { userUpdates, updatedMetrics: redemptionUpdatedMetrics }
  }

  return { userUpdates: [], updatedMetrics: [] }
}
