import { keyBy } from 'lodash'
import { getNewLiquidityProvision } from 'common/add-liquidity'
import { getCpmmInitialLiquidity } from 'common/antes'
import {
  BinaryContract,
  Contract,
  CPMMMultiContract,
  INDEPENDENT_LIQUIDITY_EARMARK_ENABLED,
  isMultiCpmm,
} from 'common/contract'
import { APIError } from 'common/api/utils'
import { getAddLiquidityFields } from 'common/liquidity-units'
import { marketKeepsLpUnits } from './helpers/liquidity-shares'
import { addSubsidyToOpenAnswers } from './supabase/answers'
import { updateContract } from './supabase/contracts'
import { SupabaseDirectClient } from './supabase/init'
import { insertLiquidity } from './supabase/liquidity'
import { FieldVal } from './supabase/utils'
import { runTxnOutsideBetQueue } from './txn/run-txn'

export async function generateAntes(
  pg: SupabaseDirectClient,
  providerId: string,
  contract: Contract,
  ante: number,
  totalMarketCost: number
) {
  // NOTE: these branches must cover cpmm-multi-2 as well as cpmm-multi-1 — the
  // ante LiquidityProvision row is what records the creator as the pool's LP, so
  // that resolution returns the pools' resolved value to them (without it the
  // ante is stranded). `isMultiCpmm` covers both mechanisms.
  if (isMultiCpmm(contract) && !contract.shouldAnswersSumToOne) {
    const { answers } = contract
    // Each answer's pool was seeded with an even share of the ante. Record
    // that, not the pool's geometric mean: the two agree for an answer that
    // opened at 50%, but the mean understates it for one that opened
    // elsewhere, and this amount is what a cancellation refunds.
    const answerAnte = ante / answers.length
    for (const answer of answers) {
      const lp = getCpmmInitialLiquidity(
        providerId,
        contract,
        answerAnte,
        contract.createdTime,
        answer.id
      )

      await insertLiquidity(pg, lp)
    }
  } else if (isMultiCpmm(contract) || contract.mechanism === 'cpmm-1') {
    const lp = getCpmmInitialLiquidity(
      providerId,
      contract as BinaryContract | CPMMMultiContract,
      ante,
      contract.createdTime
    )

    await insertLiquidity(pg, lp)
  }
  const drizzledAmount = totalMarketCost - ante
  if (
    drizzledAmount > 0 &&
    (contract.mechanism === 'cpmm-1' || isMultiCpmm(contract))
  ) {
    return await pg.txIf(async (tx) => {
      await runTxnOutsideBetQueue(tx, {
        fromId: providerId,
        amount: drizzledAmount,
        toId: contract.id,
        toType: 'CONTRACT',
        category: 'ADD_SUBSIDY',
        token: 'M$',
        fromType: 'USER',
      })
      if (
        INDEPENDENT_LIQUIDITY_EARMARK_ENABLED &&
        isMultiCpmm(contract) &&
        !contract.shouldAnswersSumToOne
      ) {
        // The answers take it as their own pending subsidy, in equal shares,
        // as a later whole-market add does (addSubsidyToOpenAnswers).
        const updated = await updateContract(tx, contract.id, {
          totalLiquidity: FieldVal.increment(drizzledAmount),
        })
        const answers = await addSubsidyToOpenAnswers(
          tx,
          contract.id,
          drizzledAmount
        )
        if (answers.length === 0)
          throw new APIError(400, 'Multiple choice markets need an answer')
        // The market's creation announces its answers with their subsidy,
        // and the total it is part of: pages take the answers' pending subsidy
        // off the market's total to show what is active.
        const updatedById = keyBy(answers, 'id')
        contract.answers = contract.answers.map((a) => updatedById[a.id] ?? a)
        if ('totalLiquidity' in updated)
          contract.totalLiquidity = updated.totalLiquidity
        await insertLiquidity(
          tx,
          getNewLiquidityProvision(
            providerId,
            drizzledAmount,
            contract,
            undefined,
            answers.map((a) => a.id)
          )
        )
        return
      }
      const newLiquidityProvision = getNewLiquidityProvision(
        providerId,
        drizzledAmount,
        contract
      )

      // On a market that keeps LP shares, the creator's own pending
      // liquidity, as a later add is (add-liquidity, addHouseSubsidy): at par
      // in the joint pending, an LP who joined before it drizzled would be
      // paid part of it.
      await insertLiquidity(tx, {
        ...newLiquidityProvision,
        ...getAddLiquidityFields(
          contract,
          drizzledAmount,
          await marketKeepsLpUnits(tx, contract.id)
        ),
      })

      await updateContract(tx, contract.id, {
        subsidyPool: FieldVal.incrementFromZero(drizzledAmount),
        totalLiquidity: FieldVal.increment(drizzledAmount),
      })
    })
  }
}
