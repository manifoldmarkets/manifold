import { sortBy } from 'lodash'
import {
  getCpmmMulti2SumToOneRemovalLimit,
  getCpmmProbability,
  getLiquidityProvidersNetTotal,
  getCpmmLiquidityPoolWeights,
  getLiquidityWithdrawalCap,
  getLiquidityWithdrawalShares,
  removeCpmmLiquidity,
  removeCpmmMulti2SumToOneLiquidity,
  withdrawalKeepsProviderShares,
} from 'common/calculate-cpmm'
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
// of the pools by removeCpmmMulti2SumToOneLiquidity. (Resolution leaves out a
// provider's payout below Ṁ0.001, so a provider whose remaining share falls
// under that loses it, as one with that little always has.)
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

    // A withdrawal goes back to every provider in proportion to their share
    // of the pool, not all to the withdrawer, who could otherwise take out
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
    if (totalAmount >= netTotal)
      throw new APIError(
        403,
        `Liquidity providers have put ${formatMoneyWithDecimals(
          netTotal
        )} into this market, so less than that can be withdrawn`
      )
    // The negative rows have to leave every provider's share of what is left
    // where it was. Close to the providers' whole net contribution, each
    // remainder is the difference of two nearly equal numbers, and rounding,
    // in any order resolution adds up the rows in, could move a share of the
    // pools from one provider to another: every provider keeps at least a
    // ten-thousandth of everything on their rows
    // (withdrawalKeepsProviderShares), and the shares are checked as they
    // come out here.
    const keepsEnough = withdrawalKeepsProviderShares(liquidities, totalAmount)
    const weightsBefore = getCpmmLiquidityPoolWeights(liquidities)
    const weightsAfter = getCpmmLiquidityPoolWeights([
      ...liquidities,
      ...Object.entries(shares).map(
        ([id, share]) =>
          ({
            userId: id,
            contractId,
            amount: -share,
            createdTime: Date.now(),
          } as LiquidityProvision)
      ),
    ])
    const sharesMove = Object.keys({ ...weightsBefore, ...weightsAfter }).some(
      (id) =>
        !(Math.abs((weightsAfter[id] ?? 0) - (weightsBefore[id] ?? 0)) <= 1e-9)
    )
    if (!keepsEnough || sharesMove)
      throw new APIError(
        403,
        `That is too close to all ${formatMoneyWithDecimals(
          netTotal
        )} the providers have put into this market to keep each one's share exact: withdraw less`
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
      const poolsByAnswer = Object.fromEntries(
        contract.answers.map((a) => [
          a.id,
          { pool: { YES: a.poolYes, NO: a.poolNo }, p: answerP(a) },
        ])
      )
      const removal = removeCpmmMulti2SumToOneLiquidity(
        poolsByAnswer,
        takeFromPool
      )
      if (!removal.newPoolsByAnswer) {
        // The most that can be withdrawn, rounded down to the cent and
        // checked, so that the amount named goes through.
        const fits = (amount: number) =>
          amount > 0 &&
          amount < netTotal &&
          withdrawalKeepsProviderShares(liquidities, amount) &&
          (amount <= pendingLiquidity ||
            !removeCpmmMulti2SumToOneLiquidity(
              poolsByAnswer,
              amount - pendingLiquidity
            ).error)
        let most =
          Math.floor(
            Math.min(
              pendingLiquidity +
                getCpmmMulti2SumToOneRemovalLimit(poolsByAnswer),
              getLiquidityWithdrawalCap(liquidities),
              netTotal
            ) * 100
          ) / 100
        for (let i = 0; i < 3 && most > 0 && !fits(most); i++)
          most = (Math.round(most * 100) - 1) / 100
        if (!fits(most)) most = 0
        throw new APIError(
          403,
          `${removal.error}: at most ${formatMoneyWithDecimals(
            most
          )} can be withdrawn from this market now`
        )
      }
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

      const newLiquidityProvision = {
        ...getNewLiquidityProvision(providerId, -1 * share, contract),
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
