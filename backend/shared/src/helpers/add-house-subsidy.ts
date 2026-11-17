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
import { getSharesForAdd } from 'shared/helpers/liquidity-shares'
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
    // they are (getSharesForAdd).
    await tx.oneOrNone(`select 1 from contracts where id = $1 for update`, [
      contractId,
    ])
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

// The provision, with the LP shares the add is issued, and the first
// provider's grant where nobody held any (getSharesForAdd). Under the
// market's row lock, after the add's own increment to pending liquidity.
const insertPricedLiquidity = async (
  tx: SupabaseTransaction,
  contract: CPMMContract | MultiContract,
  provision: ReturnType<typeof getNewLiquidityProvision>,
  amount: number
) => {
  const priced = await getSharesForAdd(tx, contract.id, amount, amount)
  if (priced?.grant)
    await insertLiquidity(tx, {
      ...getNewLiquidityProvision(priced.grant.userId, 0, contract),
      shares: priced.grant.shares,
    })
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
      await tx.oneOrNone(`select 1 from contracts where id = $1 for update`, [
        contract.id,
      ])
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
    await tx.one('select 1 from contracts where id = $1 for update', [
      contractId,
    ])

    await tx.none(
      `update answers
      set
        total_liquidity = total_liquidity + $1,
        subsidy_pool = subsidy_pool + $1
      where id = $2`,
      [amount, answerId]
    )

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
