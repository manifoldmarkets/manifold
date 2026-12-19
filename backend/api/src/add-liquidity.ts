import { getNewLiquidityProvision } from 'common/add-liquidity'
import { APIError, type APIHandler } from './helpers/endpoint'
import { requireSignedInSessionForCashMarket } from './helpers/cash-market-session'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'
import { SUBSIDY_FEE } from 'common/economy'
import { runTxnInBetQueue } from 'shared/txn/run-txn'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { SupabaseTransaction } from 'shared/supabase/init'
import { getContract, getUser } from 'shared/utils'
import { onCreateLiquidityProvision } from './on-update-liquidity-provision'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { getAddLiquidityFields } from 'common/liquidity-units'
import { convertLiquidity } from 'common/supabase/liquidity'
import {
  convertsToCpmmMulti2,
  CPMM_MULTI_2_CONVERSION_UPDATE,
  INDEPENDENT_LIQUIDITY_EARMARK_ENABLED,
  isMultiCpmm,
  usesLpUnits,
} from 'common/contract'
import {
  marketKeepsLpUnits,
  reconcileOwnPending,
} from 'shared/helpers/liquidity-shares'
import { FieldVal } from 'shared/supabase/utils'
import { updateContract } from 'shared/supabase/contracts'
import { addSubsidyToOpenAnswers, getAnswer } from 'shared/supabase/answers'
import { broadcastUpdatedAnswers } from 'shared/websockets/helpers'
import { convertAnswer } from 'common/supabase/contracts'
import { Row } from 'common/supabase/utils'
import { Answer } from 'common/answer'

export const addLiquidity: APIHandler<'market/:contractId/add-liquidity'> =
  onlyUsersWhoCanPerformAction(
    'addLiquidity',
    async ({ contractId, amount, answerId }, auth) => {
      await requireSignedInSessionForCashMarket(
        auth,
        contractId,
        'add liquidity'
      )
      return addContractLiquidity(contractId, amount, auth.uid, answerId)
    }
  )

export const addContractLiquidity = async (
  contractId: string,
  amount: number,
  userId: string,
  // When set, subsidize a single answer (its own binary CPMM) rather than the whole market.
  answerId?: string
) => {
  // One transaction, so nothing can interleave with the balance check and the
  // writes. The contract row is locked before any answer row, as bets,
  // answer creation, the market drizzle and resolution lock them. Retried on a
  // deadlock (runTransactionWithRetries); resolution isn't, so a resolution
  // that loses one (on a user's row, say) fails with an error and has to be
  // run again, as against a bet. At Postgres's
  // default READ COMMITTED level, as before, not the helper's SERIALIZABLE:
  // this transaction's snapshot starts before it waits in the bets queue, so
  // under SERIALIZABLE every bet committing meanwhile would abort it, where
  // READ COMMITTED applies its increments to the bet's row version.
  const run = async (tx: SupabaseTransaction) => {
    const contract = await getContract(tx, contractId)
    if (!contract) throw new APIError(404, 'Contract not found')

    // Block adding liquidity when trading for the relevant token is disabled site-wide
    const systemStatus = await tx.oneOrNone(
      `select status from system_trading_status where token = $1`,
      [contract.token]
    )
    if (!systemStatus?.status) {
      throw new APIError(
        403,
        `Trading with ${contract.token} is currently disabled.`
      )
    }

    // isMultiCpmm covers both cpmm-multi-1 and cpmm-multi-2; the subsidy lands in
    // subsidyPool (on an independent market, its open answers') + an LP-provision
    // row, and the drizzle job injects it into the pools (losslessly via the V2
    // float-p add for cpmm-multi-2; see 2b.6).
    // Only markets of neither kind reach this, so the message needn't name cpmm-multi-2.
    if (contract.mechanism !== 'cpmm-1' && !isMultiCpmm(contract))
      throw new APIError(403, 'Only cpmm-1 and cpmm-multi-1 are supported')

    // Per-answer subsidy: only meaningful for multi-choice CPMM (each answer is its own binary
    // pool). Validate the answer belongs to this contract before we move any mana.
    if (answerId !== undefined) {
      if (!isMultiCpmm(contract))
        throw new APIError(
          403,
          'answerId is only supported for multiple-choice CPMM markets'
        )
      // A cpmm-multi-2 answer takes the subsidy losslessly by floating its own p.
      // A cpmm-multi-1 answer is pinned at p = 0.5, so the drizzle would throw
      // most of a subsidy away on an answer far from 50% (80% of its value at
      // 10%). Only allow it where it's lossless: cpmm-multi-2 markets, or ones
      // this add converts to cpmm-multi-2.
      if (
        contract.mechanism !== 'cpmm-multi-2' &&
        !convertsToCpmmMulti2(contract)
      )
        throw new APIError(
          403,
          "Liquidity can't be added to a single answer on this market: it was created before multiple choice markets supported it."
        )
      const answer = await getAnswer(tx, answerId)
      if (!answer || answer.contractId !== contractId)
        throw new APIError(404, 'Answer not found on this contract')
      // A resolved answer has paid out its pools and subsidy, and never pays
      // out again, so a subsidy added to it would be lost.
      if (answer.resolution)
        throw new APIError(403, 'This answer is already resolved')
    }

    const { closeTime } = contract
    if (closeTime && Date.now() > closeTime)
      throw new APIError(403, 'Trading is closed')

    if (!isFinite(amount)) throw new APIError(400, 'Invalid amount')

    const user = await getUser(userId, tx)
    if (!user) throw new APIError(401, 'Your account was not found')
    if (user.userDeleted)
      throw new APIError(403, 'Your account has been deleted')

    if (user.balance < amount) throw new APIError(403, 'Insufficient balance')

    await runTxnInBetQueue(tx, {
      fromId: userId,
      amount: amount,
      toId: contractId,
      toType: 'CONTRACT',
      category: 'ADD_SUBSIDY',
      token: contract.token === 'CASH' ? 'CASH' : 'M$',
      fromType: 'USER',
    })

    const subsidyAmount = (1 - SUBSIDY_FEE) * amount

    // The market's row, locked now, in a statement of its own and after the
    // debit above (taken before it, the lock would wait on a bet that holds
    // the bets queue's slot for the market while waiting for the row); then
    // the market read again under it. The read at the top took no lock, and a
    // conversion to cpmm-multi-2 (the admin tool's, or another user's add)
    // can have committed since: a linked market that now keeps LP shares has
    // to be recorded as one, or this add is counted at par alongside rows
    // that hold shares. Nothing changes the mechanism while this holds the
    // row.
    await tx.oneOrNone(`select 1 from contracts where id = $1 for update`, [
      contractId,
    ])
    const locked = await getContract(tx, contractId)
    if (!locked) throw new APIError(404, 'Contract not found')
    if (locked.mechanism !== 'cpmm-1' && !isMultiCpmm(locked))
      throw new APIError(403, 'Only cpmm-1 and cpmm-multi-1 are supported')

    // Lazy v1 -> v2 conversion: an explicit user addLiquidity is THE conversion trigger for a
    // cpmm-multi-1 market (the scheduler drizzle never converts — it must not flip fill semantics
    // under resting orders; see migration policy). Conversion is lossless in state: a cpmm-multi-1
    // market IS a cpmm-multi-2 market with every answer p = 0.5, so flipping the mechanism string is
    // the whole migration. p is nullable-defaulting-0.5 on read, and the first v2 drizzle deepen
    // persists each answer's concrete floated p. The mechanism flip is the API-visible version event
    // that switches reads/bets/drizzle to the v2 (lossless + reversible-fill) path. Gated behind its
    // own kill switch, separate from v2 creation, so it stays inert until deliberately enabled.
    const shouldConvertToV2 = convertsToCpmmMulti2(locked)
    // The market as this add leaves it.
    const kind = {
      mechanism: shouldConvertToV2 ? 'cpmm-multi-2' : locked.mechanism,
      shouldAnswersSumToOne:
        'shouldAnswersSumToOne' in locked
          ? locked.shouldAnswersSumToOne
          : undefined,
    }

    // On a market that can keep LP shares, under the lock, before anything
    // of this add is counted: pending the rows say they own beyond what a
    // bucket holds is brought down to it, so this deposit is its provider's
    // own whole (reconcileOwnPending); and whether the market keeps LP
    // shares, which decides how the add is recorded.
    let keepsUnits = false
    if (usesLpUnits(kind)) {
      await reconcileOwnPending(tx, contractId)
      keepsUnits = await marketKeepsLpUnits(tx, contractId)
    }

    // A resolution that committed after this transaction read the market has
    // already paid out its pools and pending subsidy, and would strand this
    // subsidy. Each branch below updates the market's row first, so this read
    // is current: a resolution that has committed shows here, and one still
    // to come has to wait for this transaction, then fails to serialize
    // rather than pay out without it. Resolving the whole market leaves each
    // answer's resolution unset, so the answer's own guard below can't see it.
    const refuseIfResolved = async () => {
      const { resolved } = await tx.one<{ resolved: boolean }>(
        `select (resolution is not null or resolution_time is not null) as resolved
        from contracts where id = $1`,
        [contractId]
      )
      if (resolved) throw new APIError(403, 'This market has already resolved')
    }

    let updatedAnswers: Answer[] = []
    // The answers a whole-market add on an independent market went to.
    let answerIds: string[] | undefined
    if (answerId !== undefined) {
      // contract-level totalLiquidity still tracks the whole market's subsidy; the conversion
      // trigger applies just as for a whole-market add. Update the contract row before the
      // answer row, the order bets, answer creation, the drizzle (drizzleMarket) and resolution
      // lock them in.
      await updateContract(tx, contractId, {
        totalLiquidity: FieldVal.increment(subsidyAmount),
        ...(shouldConvertToV2 ? CPMM_MULTI_2_CONVERSION_UPDATE : {}),
      })
      await refuseIfResolved()
      // Per-answer: the subsidy lands in THAT answer's subsidyPool (drizzleAnswer deepens it
      // losslessly), and in its totalLiquidity, as addHouseSubsidyToAnswer does. An atomic
      // increment, so it can't interleave with the scheduler's drizzleAnswer, which
      // read-modify-writes subsidyPool under a row lock in another process. The resolution
      // check here also covers an answer resolved on its own since the check above. Both
      // columns are nullable: a null counts as 0, or the sum would be null and the add lost.
      const updated = await tx.oneOrNone<Row<'answers'>>(
        `update answers
        set
          total_liquidity = coalesce(total_liquidity, 0) + $1,
          subsidy_pool = coalesce(subsidy_pool, 0) + $1
        where id = $2 and resolution is null
        returning *`,
        [subsidyAmount, answerId]
      )
      if (!updated) throw new APIError(403, 'This answer is already resolved')
      updatedAnswers = [convertAnswer(updated)]
    } else if (
      INDEPENDENT_LIQUIDITY_EARMARK_ENABLED &&
      isMultiCpmm(locked) &&
      !locked.shouldAnswersSumToOne
    ) {
      // An independent market's answers take the subsidy now, in equal shares
      // among those open, as their own pending subsidy: an answer added later
      // gets none of it, and a cancelled answer refunds exactly its share.
      // Contract row first, as above.
      await updateContract(tx, contractId, {
        totalLiquidity: FieldVal.increment(subsidyAmount),
        ...(shouldConvertToV2 ? CPMM_MULTI_2_CONVERSION_UPDATE : {}),
      })
      await refuseIfResolved()
      updatedAnswers = await addSubsidyToOpenAnswers(
        tx,
        contractId,
        subsidyAmount
      )
      // Resolving the last open answer resolves the market.
      if (updatedAnswers.length === 0)
        throw new APIError(403, 'This market has already resolved')
      answerIds = updatedAnswers.map((a) => a.id)
    } else {
      await updateContract(tx, contractId, {
        subsidyPool: FieldVal.incrementFromZero(subsidyAmount),
        totalLiquidity: FieldVal.increment(subsidyAmount),
        ...(shouldConvertToV2 ? CPMM_MULTI_2_CONVERSION_UPDATE : {}),
      })
      await refuseIfResolved()
    }

    // On a market that keeps LP shares, the add is the provider's own
    // pending liquidity, with no shares yet: the drizzle issues them part by
    // part as it deploys it, at what the pools are worth then
    // (getAddLiquidityFields). Nothing is priced now. Otherwise main's row,
    // counted at par.
    const newLiquidityProvision = {
      ...getNewLiquidityProvision(
        userId,
        subsidyAmount,
        locked,
        answerId,
        answerIds
      ),
      ...getAddLiquidityFields(kind, subsidyAmount, keepsUnits),
    }

    const liquidityRow = await insertLiquidity(tx, newLiquidityProvision)
    const liquidity = convertLiquidity(liquidityRow)

    return {
      result: liquidity,
      continue: async () => {
        // The increments above skip updateAnswer, and with it the broadcast,
        // so send the answers' new pending subsidy here, once it's committed.
        // Without it, open pages count the subsidy as active until a reload.
        // Only what the add changed: a bet or the drizzle can have changed
        // and announced the rest of the row since it was read here.
        if (updatedAnswers.length > 0)
          broadcastUpdatedAnswers(
            contractId,
            updatedAnswers.map(({ id, subsidyPool, totalLiquidity }) => ({
              id,
              subsidyPool,
              totalLiquidity,
            }))
          )
        await onCreateLiquidityProvision(liquidity)
      },
    }
  }
  return await runTransactionWithRetries(run, 3, { mode: 'default' })
}
