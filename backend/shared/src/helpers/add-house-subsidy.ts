import {
  CPMMContract,
  CPMMMultiContract,
  INDEPENDENT_LIQUIDITY_EARMARK_ENABLED,
  isMultiCpmm,
  MultiContract,
} from 'common/contract'
import { getContractSupabase, isProd } from 'shared/utils'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from 'common/antes'
import { getNewLiquidityProvision } from 'common/add-liquidity'
import { insertLiquidity } from 'shared/supabase/liquidity'
import {
  createSupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import {
  getSharesForAdd,
  insertLiquidityAdjustments,
} from 'shared/helpers/liquidity-shares'
import { APIError } from 'common/api/utils'
import { updateContract } from 'shared/supabase/contracts'
import { FieldVal } from 'shared/supabase/utils'
import { addSubsidyToOpenAnswers } from 'shared/supabase/answers'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { broadcastUpdatedAnswers } from 'shared/websockets/helpers'

export const addHouseSubsidy = async (contractId: string, amount: number) => {
  const pg = createSupabaseDirectClient()

  const contract = await getContractSupabase(contractId)
  if (!contract) {
    throw new APIError(500, 'Contract not found')
  }

  const providerId = isProd()
    ? HOUSE_LIQUIDITY_PROVIDER_ID
    : DEV_HOUSE_LIQUIDITY_PROVIDER_ID

  if (
    INDEPENDENT_LIQUIDITY_EARMARK_ENABLED &&
    isMultiCpmm(contract) &&
    !contract.shouldAnswersSumToOne
  ) {
    await addHouseSubsidyToOpenAnswers(contract, providerId, amount)
    return
  }

  const newLiquidityProvision = getNewLiquidityProvision(
    providerId,
    amount,
    contract as CPMMContract | CPMMMultiContract
  )

  await pg.tx(async (tx) => {
    // The market's row first, so the LP shares are priced at the pools as
    // they are (getSharesForAdd). A market resolved since it was read gets
    // none: its pools have paid out, and shares priced at what is left
    // would claim what an unresolve restores.
    if (await isResolvedUnderLock(tx, contractId, { answers: 'any' })) return
    await updateContract(tx, contractId, {
      subsidyPool: FieldVal.increment(amount),
      totalLiquidity: FieldVal.increment(amount),
    })
    await insertPricedLiquidity(
      tx,
      contract as CPMMContract | CPMMMultiContract,
      newLiquidityProvision,
      amount
    )
  })
}

// Locks the market's row and reads whether it has resolved, or, as `scope`
// says, any of its answers (a market whose answers sum to one resolves them
// together), the one answer a subsidy goes to, or none (an independent
// market's open answers take a whole-market subsidy whichever others have
// resolved; resolving the whole market leaves each answer's resolution
// unset, which only the market's own shows).
const isResolvedUnderLock = async (
  tx: SupabaseTransaction,
  contractId: string,
  scope: { answers: 'any' | 'none' } | { answerId: string }
) => {
  const checkAnswers = !('answers' in scope && scope.answers === 'none')
  const answerId = 'answerId' in scope ? scope.answerId : null
  // The lock first, in a statement of its own: these transactions run at
  // READ COMMITTED, where a statement reads as of when it began, so a check
  // made in the statement that waited for the lock would miss a resolution
  // that committed meanwhile (the GPT reviewer's). The next statement reads
  // anew, after it.
  const locked = await tx.oneOrNone(
    `select 1 from contracts where id = $1 for update`,
    [contractId]
  )
  if (!locked) return true
  const row = await tx.oneOrNone<{ resolved: boolean }>(
    `select (resolution is not null or resolution_time is not null
        or ($2 and exists (
          select 1 from answers
          where contract_id = $1 and ($3::text is null or id = $3)
            and (resolution is not null or resolution_time is not null)
        ))) as resolved
    from contracts where id = $1`,
    [contractId, checkAnswers, answerId]
  )
  return !row || row.resolved
}

// The provision, with the LP shares the add is issued and the rows of
// amount 0 due first (getSharesForAdd). Under the market's row lock, after
// the add's own increment to pending liquidity.
const insertPricedLiquidity = async (
  tx: SupabaseTransaction,
  contract: CPMMContract | MultiContract,
  provision: ReturnType<typeof getNewLiquidityProvision>,
  amount: number
) => {
  const priced = await getSharesForAdd(
    tx,
    contract.id,
    provision.userId,
    amount,
    amount
  )
  await insertLiquidityAdjustments(tx, contract, priced)
  await insertLiquidity(tx, {
    ...provision,
    ...(priced ? { shares: priced.shares } : {}),
  })
}

// An independent market's open answers take it as their own pending subsidy,
// in equal shares, as a user's whole-market add does (addSubsidyToOpenAnswers).
const addHouseSubsidyToOpenAnswers = async (
  contract: MultiContract,
  providerId: string,
  amount: number
) => {
  // Retried on a deadlock: this locks the market's row, then its open answers,
  // as bets do, where the drizzle and resolution lock an answer first.
  const answers = await runTransactionWithRetries(
    async (tx) => {
      // A market resolved whole since it was read gets none.
      if (await isResolvedUnderLock(tx, contract.id, { answers: 'none' }))
        return []
      const answers = await addSubsidyToOpenAnswers(tx, contract.id, amount)
      // With every answer resolved, nothing would ever pay it out.
      if (answers.length === 0) return answers
      await updateContract(tx, contract.id, {
        totalLiquidity: FieldVal.increment(amount),
      })
      await insertLiquidity(
        tx,
        getNewLiquidityProvision(
          providerId,
          amount,
          contract,
          undefined,
          answers.map((a) => a.id)
        )
      )
      return answers
    },
    3,
    { mode: 'default' }
  )
  // Open pages would otherwise count the pending subsidy as active liquidity.
  // Only what this changed: a bet or the drizzle can have changed and
  // announced the rest of the row since it was read here.
  if (answers.length > 0)
    broadcastUpdatedAnswers(
      contract.id,
      answers.map(({ id, subsidyPool, totalLiquidity }) => ({
        id,
        subsidyPool,
        totalLiquidity,
      }))
    )
}

export const addHouseSubsidyToAnswer = async (
  contractId: string,
  answerId: string,
  amount: number
) => {
  const pg = createSupabaseDirectClient()

  const contract = await getContractSupabase(contractId)
  if (!contract) {
    throw new APIError(500, 'Contract not found')
  }

  const providerId = isProd()
    ? HOUSE_LIQUIDITY_PROVIDER_ID
    : DEV_HOUSE_LIQUIDITY_PROVIDER_ID

  const newLiquidityProvision = getNewLiquidityProvision(
    providerId,
    amount,
    contract as CPMMContract | CPMMMultiContract,
    answerId
  )

  await pg.tx(async (tx) => {
    // Match bets and answer creation: lock the contract before its answer.
    // Taking these in reverse order can drop this post-bet subsidy on deadlock.
    // A market or answer resolved since it was read gets none, as above.
    if (await isResolvedUnderLock(tx, contractId, { answerId })) return

    // Only an open answer of this market takes it, and then the rest.
    const updated = await tx.oneOrNone(
      `update answers
      set
        total_liquidity = total_liquidity + $1,
        subsidy_pool = subsidy_pool + $1
      where id = $2 and contract_id = $3
        and resolution is null and resolution_time is null
      returning id`,
      [amount, answerId, contractId]
    )
    if (!updated) return

    await updateContract(tx, contractId, {
      totalLiquidity: FieldVal.increment(amount),
    })
    await insertPricedLiquidity(
      tx,
      contract as CPMMContract | CPMMMultiContract,
      newLiquidityProvision,
      amount
    )
  })
}
