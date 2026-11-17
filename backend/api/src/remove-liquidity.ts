import { sortBy, sumBy } from 'lodash'
import {
  getCpmmMulti2SumToOneMaxPayout,
  getCpmmMulti2SumToOneRemovalLimit,
  getCpmmProbability,
  getLiquidityProvidersNetTotal,
  getCpmmMultiSumToOnePoolValue,
  getCpmmPoolValue,
  getLiquidityWithdrawalBurns,
  getLiquidityWithdrawalNetCap,
  getLiquidityWithdrawalShares,
  liquiditySettlementRoundsExactly,
  maximumRemovableLiquidity,
  removeCpmmLiquidity,
  removeCpmmMulti2SumToOneLiquidity,
  withdrawalKeepsProviderNets,
  withdrawalKeepsProviderShares,
} from 'common/calculate-cpmm'
import { LOAN_DAILY_INTEREST_RATE } from 'common/loans'
import { Answer, answerP } from 'common/answer'
import {
  Contract,
  CPMMMultiContract,
  isMultiCpmm,
  LINKED_MULTI_POOL_WITHDRAWAL_ENABLED,
} from 'common/contract'
import { formatMoneyWithDecimals } from 'common/util/format'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { updateContract } from 'shared/supabase/contracts'
import { FieldVal } from 'shared/supabase/utils'
import { broadcastUserUpdates, UserUpdate } from 'shared/supabase/users'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { getContract, getUser, log } from 'shared/utils'
import { APIError, type APIHandler } from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'
import { getNewLiquidityProvision } from 'common/add-liquidity'
import { convertLiquidity } from 'common/supabase/liquidity'
import { LiquidityProvision } from 'common/liquidity-provision'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { updateAnswers } from 'shared/supabase/answers'
import {
  broadcastNewSubsidy,
  broadcastUpdatedAnswers,
  broadcastUpdatedContract,
} from 'shared/websockets/helpers'
import { createLiquidityReturnedNotifications } from 'shared/notifications/create-liquidity-returned-notifications'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from 'common/antes'

// A multiple choice market whose answers sum to one, on cpmm-multi-2. Its
// providers are paid out of every answer's pool and every pending subsidy
// together, each in proportion to their net contribution to the market
// (getMultiLiquidityPoolPayouts), whichever answer wins. So mana taken out of
// the market's pending subsidy comes out of what every outcome pays them by
// the same amount, as it does on a binary market, and so does mana taken out
// of the pools by removeCpmmMulti2SumToOneLiquidity.
const isLinkedMultiCpmm2 = (
  contract: Contract
): contract is CPMMMultiContract =>
  isMultiCpmm(contract) &&
  contract.mechanism === 'cpmm-multi-2' &&
  contract.outcomeType === 'MULTIPLE_CHOICE' &&
  contract.shouldAnswersSumToOne

export const removeLiquidity: APIHandler<'market/:contractId/remove-liquidity'> =
  onlyUsersWhoCanPerformAction(
    'removeLiquidity',
    async ({ contractId, amount }, auth) =>
      removeContractLiquidity(contractId, amount, auth.uid)
  )

// Withdraws `totalAmount` of a market's liquidity for `userId`, who has to be
// its creator (or, on a CASH market, the house), and gives it back to every
// provider in proportion. Pending liquidity goes first, then the pools.
export const removeContractLiquidity = async (
  contractId: string,
  totalAmount: number,
  userId: string
) => {
  const user = await getUser(userId)
  if (!user) throw new APIError(404, 'User not found')
  if (user.userDeleted) throw new APIError(403, 'Your account has been deleted')

  const result = await runTransactionWithRetries(async (pgTrans) => {
    // The market's row first, as a bet locks it (lockContractAndGetBetData)
    // and the unresolve does: a bet, the drizzle, a liquidity add, a
    // resolution or an unresolve that writes the row after this waits for
    // the withdrawal to commit, and one that wrote it first makes this
    // fail to serialize and start over on what it wrote.
    await pgTrans.oneOrNone(
      `select 1 from contracts where id = $1 for update`,
      [contractId]
    )
    const contract = await getContract(pgTrans, contractId)
    if (!contract) throw new APIError(404, `Contract not found`)

    const linked = isLinkedMultiCpmm2(contract)
    if (contract.mechanism !== 'cpmm-1' && !linked)
      throw new APIError(
        403,
        'Liquidity can only be withdrawn from binary markets and from cpmm-multi-2 multiple choice markets whose answers sum to one'
      )

    // Resolution pays each liquidity provider out of pool[outcome] +
    // subsidyPool but never zeroes contract.pool, so a resolved market's
    // pool is still fully funded. Withdrawing against it here would pay the
    // providers a second time (the REMOVE_SUBSIDY txns are drawn from the
    // contract with no balance check). Re-checked inside the transaction so
    // a withdraw racing a resolution can't slip through on a stale read.
    if (contract.isResolved)
      throw new APIError(403, 'Cannot remove liquidity from a resolved market')
    if (contract.deleted) throw new APIError(403, 'Market is deleted')
    // A linked market resolves all of its answers at once, so none should
    // be resolved on an open one. If one is, its pools have paid out on
    // their own terms, and the payout reasoning above doesn't hold.
    if (
      linked &&
      contract.answers.some((a) => a.resolution || a.resolutionTime)
    )
      throw new APIError(
        403,
        'Cannot remove liquidity from a market with a resolved answer'
      )

    // TODO: this should be based on liquidity providers instead ...
    if (contract.token === 'CASH') {
      if (
        userId !== HOUSE_LIQUIDITY_PROVIDER_ID &&
        userId !== DEV_HOUSE_LIQUIDITY_PROVIDER_ID
      ) {
        throw new APIError(
          403,
          'Only Manifold account is allowed to remove sweepcash liquidity. Complain to Sinclair'
        )
      }
    } else {
      if (userId !== contract.creatorId)
        throw new APIError(403, 'You are not the creator of this market')
    }

    // A withdrawal goes back to every provider in proportion to their LP
    // shares, not all to the withdrawer, who could otherwise take out
    // liquidity other people added (getLiquidityWithdrawalShares). Read
    // under the market's lock, after which an add has to wait to write
    // the row it updates before its provision.
    const liquidities = await pgTrans.map(
      `select * from contract_liquidity where contract_id = $1`,
      [contractId],
      convertLiquidity
    )
    const shares = getLiquidityWithdrawalShares(liquidities, totalAmount)
    if (!shares[userId])
      throw new APIError(
        403,
        "You don't have any liquidity in this market to withdraw"
      )
    const netTotal = getLiquidityProvidersNetTotal(liquidities)
    // No provider may be paid back more than they have put in, net: a
    // cancellation refunds each one their net (withdrawalKeepsProviderNets).
    if (!withdrawalKeepsProviderNets(liquidities, totalAmount))
      throw new APIError(
        403,
        `That would pay a provider back more than they have put into this market: at most ${formatMoneyWithDecimals(
          Math.floor(getLiquidityWithdrawalNetCap(liquidities) * 100) / 100
        )} can be withdrawn`
      )
    // Pending liquidity is kept as an exact decimal and read back as a
    // float, so taking all of what was read can leave a residue of a few
    // 1e-15 either way. Anything that small counts as none, and taking it
    // all empties it outright, below.
    const storedPending = contract.subsidyPool ?? 0
    if (!Number.isFinite(storedPending) || storedPending < -1e-9)
      throw new APIError(
        500,
        `This market's pending liquidity is ${storedPending}`
      )
    const pendingLiquidity = Math.max(0, storedPending)

    const poolsByAnswer = linked
      ? Object.fromEntries(
          contract.answers.map((a) => [
            a.id,
            { pool: { YES: a.poolYes, NO: a.poolNo }, p: answerP(a) },
          ])
        )
      : {}
    // The most the pools and pending liquidity pay the providers in any
    // outcome (getMultiLiquidityPoolPayouts, getLiquidityPoolPayouts).
    const maxPayout =
      (linked
        ? getCpmmMulti2SumToOneMaxPayout(poolsByAnswer) +
          sumBy(contract.answers, (a) => Math.max(0, a.subsidyPool ?? 0))
        : contract.mechanism === 'cpmm-1'
        ? Math.max(contract.pool.YES, contract.pool.NO)
        : NaN) + pendingLiquidity
    // The largest of the providers' own trading positions on this market,
    // which settlement adds to their liquidity payout in one sum: shares,
    // what they invested and sold (a cancellation pays the difference), and
    // loans, margin loans twice for the interest settlement charges on them
    // (0.03% a day, so twice covers about 9 years of it) plus the interest
    // already accrued. With the most the pools pay and what a cancellation
    // refunds, it bounds every amount a provider can be credited
    // (settlementScale). Read under the market's lock, so no bet moves them
    // before this commits.
    const largestPosition = await pgTrans.one(
      `select coalesce(max(scale), 0) as scale from (
         select m.user_id,
           sum(
             abs(coalesce(m.total_shares_yes, 0))
             + abs(coalesce(m.total_shares_no, 0))
             + abs(m.loan) + 2 * abs(m.margin_loan)
             + abs(coalesce((m.data->>'totalAmountInvested')::numeric, 0))
             + abs(coalesce((m.data->>'totalAmountSold')::numeric, 0))
           ) + coalesce((
             select sum(abs(l.loan_day_integral)) from user_contract_loans l
             where l.contract_id = $1 and l.user_id = m.user_id
           ), 0) * $3 as scale
         from user_contract_metrics m
         where m.contract_id = $1 and m.user_id = any($2)
         group by m.user_id
       ) as positions`,
      [contractId, Object.keys(shares), LOAN_DAILY_INTEREST_RATE],
      (r: { scale: string | number | null }) => Number(r.scale ?? 0)
    )
    const settlementScale = maxPayout + netTotal + largestPosition
    // What the pools and pending liquidity are worth at market prices: the
    // withdrawal burns that fraction of everyone's LP shares
    // (getLiquidityWithdrawalBurns), so a share keeps its value.
    const poolValue = linked
      ? getCpmmMultiSumToOnePoolValue(
          poolsByAnswer,
          pendingLiquidity +
            sumBy(contract.answers, (a) => Math.max(0, a.subsidyPool ?? 0))
        )
      : contract.mechanism === 'cpmm-1'
      ? getCpmmPoolValue(contract.pool, contract.p, pendingLiquidity)
      : NaN
    // What each provider ends with, in any outcome, has to stay within
    // LIQUIDITY_WITHDRAWAL_MAX_ERROR of what they'd have been paid without
    // this (withdrawalKeepsProviderShares): the burns are in proportion, so
    // only their rounding moves anyone's share, and further the closer this
    // comes to everything; and a market whose providers could be credited
    // amounts too large for a double to hold that bound gives nothing back.
    if (!liquiditySettlementRoundsExactly(maxPayout, settlementScale))
      throw new APIError(
        403,
        "This market's payouts are too large to withdraw from exactly"
      )
    // Whether pending liquidity and the pools can give `amount`, floors and
    // prices kept (the removal below).
    const poolsCanGive = (amount: number) =>
      amount <= pendingLiquidity ||
      (linked
        ? LINKED_MULTI_POOL_WITHDRAWAL_ENABLED &&
          !removeCpmmMulti2SumToOneLiquidity(
            poolsByAnswer,
            amount - pendingLiquidity
          ).error
        : contract.mechanism === 'cpmm-1' &&
          !removeCpmmLiquidity(
            contract.pool,
            contract.p,
            amount - pendingLiquidity
          ).error)
    // The most that can be withdrawn now, for a refusal to name: rounded
    // down to the cent and checked against every rule here, so that the
    // amount named goes through.
    const fits = (amount: number) =>
      amount > 0 &&
      withdrawalKeepsProviderNets(liquidities, amount) &&
      withdrawalKeepsProviderShares(
        liquidities,
        amount,
        poolValue,
        maxPayout,
        settlementScale
      ) &&
      poolsCanGive(amount)
    const mostWithdrawable = () => {
      const fromPools = linked
        ? LINKED_MULTI_POOL_WITHDRAWAL_ENABLED
          ? getCpmmMulti2SumToOneRemovalLimit(poolsByAnswer)
          : 0
        : contract.mechanism === 'cpmm-1'
        ? maximumRemovableLiquidity(contract.pool)
        : 0
      let most =
        Math.floor(
          Math.min(
            pendingLiquidity + fromPools,
            getLiquidityWithdrawalNetCap(liquidities)
          ) * 100
        ) / 100
      if (most > 0 && !fits(most)) {
        // Down to where every check passes: the share check binds the
        // closer a withdrawal comes to everything, below these limits.
        let lo = 0
        let hi = most
        for (let i = 0; i < 60; i++) {
          const mid = (lo + hi) / 2
          if (fits(mid)) lo = mid
          else hi = mid
        }
        most = Math.floor(lo * 100) / 100
      }
      for (let i = 0; i < 3 && most > 0 && !fits(most); i++)
        most = (Math.round(most * 100) - 1) / 100
      return fits(most) ? most : 0
    }
    // An amount the pools can't give is refused below, saying why.
    if (
      poolsCanGive(totalAmount) &&
      !withdrawalKeepsProviderShares(
        liquidities,
        totalAmount,
        poolValue,
        maxPayout,
        settlementScale
      )
    )
      throw new APIError(
        403,
        `That is too close to everything in this market to keep each provider's share exact: at most ${formatMoneyWithDecimals(
          mostWithdrawable()
        )} can be withdrawn from this market now`
      )

    // Every provider's account has to be there to be paid. The credit
    // below wouldn't notice one that isn't (its CONTRACT -> USER check
    // reads the wrong result), and the provision that takes the share off
    // them would be written anyway. FOR KEY SHARE keeps the rows from
    // being deleted until this commits and blocks no balance update.
    const recipientIds = sortBy(Object.keys(shares))
    const found = await pgTrans.map(
      `select id from users where id = any($1) order by id for key share`,
      [recipientIds],
      (r: { id: string }) => r.id
    )
    const missing = recipientIds.filter((id) => !found.includes(id))
    if (missing.length > 0)
      throw new APIError(
        500,
        `Liquidity provider ${missing.join(', ')} of this market was not found`
      )

    const takeFromPending = Math.min(pendingLiquidity, totalAmount)
    const takeFromPool = totalAmount - takeFromPending

    // The answers' new pools, to announce once this commits.
    let answerUpdates: (Partial<Answer> & { id: string })[] = []
    if (takeFromPool > 0 && linked) {
      if (!LINKED_MULTI_POOL_WITHDRAWAL_ENABLED)
        throw new APIError(
          403,
          `Only liquidity still waiting to be added to the answers can be withdrawn from this market for now, which is ${formatMoneyWithDecimals(
            pendingLiquidity
          )}`
        )
      // Out of the answers' pools, holding every price and taking the same
      // amount off every outcome (removeCpmmMulti2SumToOneLiquidity). Read
      // under the market's lock: a bet locks it before the answers, so
      // none has moved them since; the drizzle and a resolution write the
      // answers first, and one doing so now fails one of the two to
      // serialize, or deadlocks, and that one starts over.
      const removal = removeCpmmMulti2SumToOneLiquidity(
        poolsByAnswer,
        takeFromPool
      )
      if (!removal.newPoolsByAnswer)
        throw new APIError(
          403,
          `${removal.error}: at most ${formatMoneyWithDecimals(
            mostWithdrawable()
          )} can be withdrawn from this market now`
        )
      answerUpdates = Object.entries(removal.newPoolsByAnswer).map(
        ([id, { pool, p }]) => ({
          id,
          poolYes: pool.YES,
          poolNo: pool.NO,
          p,
          prob: getCpmmProbability(pool, p),
        })
      )
      // Announced after the commit, below.
      await updateAnswers(pgTrans, contractId, answerUpdates, {
        broadcast: false,
      })
    } else if (takeFromPool > 0) {
      if (contract.mechanism !== 'cpmm-1')
        throw new APIError(500, 'Only binary markets have a single pool')
      const { newPool, newP, error } = removeCpmmLiquidity(
        contract.pool,
        contract.p,
        takeFromPool
      )

      if (error) {
        throw new APIError(403, `Remaining liquidity too low`)
      }

      await updateContract(
        pgTrans,
        contractId,
        { pool: newPool, p: newP },
        { broadcast: false }
      )
    }

    // Announced after the commit, below, as everything this writes is.
    const updated = await updateContract(
      pgTrans,
      contractId,
      {
        // An absolute 0 is safe under the market's lock: nothing has written
        // the row since it was read.
        subsidyPool:
          takeFromPending >= pendingLiquidity
            ? 0
            : FieldVal.increment(-takeFromPending),
        totalLiquidity: FieldVal.increment(-totalAmount),
      },
      { broadcast: false }
    )
    const changed = [
      'subsidyPool',
      'totalLiquidity',
      ...(takeFromPool > 0 && !linked ? ['pool', 'p'] : []),
    ]
    const contractUpdate = {
      id: contractId,
      ...Object.fromEntries(
        changed.map((k) => [
          k,
          (updated as unknown as Record<string, unknown>)[k] ?? null,
        ])
      ),
    }

    // The shares each provider gives up, worked out as the check above did.
    const burns = getLiquidityWithdrawalBurns(
      liquidities,
      totalAmount,
      poolValue
    )
    const provisions: LiquidityProvision[] = []
    // Balance updates to announce once this commits, from this attempt
    // only: one that fails to serialize and starts over announced nothing.
    const userUpdates: UserUpdate[] = []
    for (const providerId of recipientIds) {
      const share = shares[providerId]
      // Outside the bets queue: this transaction holds the market's row,
      // and a bet waiting in the queue's slot for the market can be the one
      // waiting for that row, which neither would ever give up. These are
      // credits, increments to the providers' rows, so they need no place
      // in the queue, and Postgres sees any wait on those rows.
      await runTxnOutsideBetQueue(
        pgTrans,
        {
          fromType: 'CONTRACT',
          fromId: contract.id,
          toType: 'USER',
          toId: providerId,
          category: 'REMOVE_SUBSIDY',
          amount: share,
          token: contract.token === 'CASH' ? 'CASH' : 'M$',
        },
        false,
        (updates) => userUpdates.push(...updates)
      )

      // Paid out of their shares, the same fraction of everyone's.
      const newLiquidityProvision = {
        ...getNewLiquidityProvision(providerId, -1 * share, contract),
        shares: -(burns[providerId] ?? 0),
        ...(providerId !== userId ? { withdrawnBy: userId } : {}),
      }

      const liquidityRow = await insertLiquidity(pgTrans, newLiquidityProvision)
      provisions.push(convertLiquidity(liquidityRow))
    }

    log(
      'removed subsidy of',
      formatMoneyWithDecimals(totalAmount),
      'from',
      contract.slug,
      'returned to',
      provisions.length,
      'providers'
    )

    return { contract, provisions, userUpdates, answerUpdates, contractUpdate }
  })
  const { contract, provisions, userUpdates, answerUpdates, contractUpdate } =
    result

  const liquidity = provisions.find((l) => l.userId === userId)!
  const returned = provisions.filter((l) => l.userId !== userId)

  return {
    result: liquidity,
    continue: async () => {
      broadcastUpdatedContract(contract.visibility, contractUpdate)
      broadcastUserUpdates(userUpdates)
      broadcastUpdatedAnswers(contract.id, answerUpdates)
      broadcastNewSubsidy(contract.id, contract.visibility, -totalAmount)
      await createLiquidityReturnedNotifications(contract, user, returned)
    },
  }
}
