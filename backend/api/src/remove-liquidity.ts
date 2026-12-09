import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { removeContractLiquidityInTx } from 'shared/remove-contract-liquidity'
import { APIError, type APIHandler } from './helpers/endpoint'
import { requireSignedInSessionForCashMarket } from './helpers/cash-market-session'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'

export const removeLiquidity: APIHandler<'market/:contractId/remove-liquidity'> =
  onlyUsersWhoCanPerformAction(
    'removeLiquidity',
    async ({ contractId, amount }, auth) => {
      await requireSignedInSessionForCashMarket(
        auth,
        contractId,
        'withdraw liquidity'
      )
      return removeContractLiquidity(contractId, amount, auth.uid)
    }
  )

// Withdraws `totalAmount` of a market's liquidity for `userId`, who has to be
// its creator (or, on a CASH market, the house), and gives it back to every
// provider: pending liquidity first, each provider's own back to them, then
// the pools by LP shares (removeContractLiquidityInTx in backend/shared,
// getLiquidityWithdrawalPlan in common). Answers with the withdrawer's own
// provision; the rest are announced once it has committed.
export const removeContractLiquidity = async (
  contractId: string,
  totalAmount: number,
  userId: string
) => {
  const written = await runTransactionWithRetries(async (tx) => {
    const result = await removeContractLiquidityInTx(tx, {
      contractId,
      userId,
      request: { amount: totalAmount },
    })
    if (!result.ok) throw new APIError(result.status, result.message)
    return result
  })
  // The withdrawer's own provision, or, where they were paid nothing (all
  // they had in is held back by what they have already had out), the first
  // one written.
  const liquidity =
    written.provisions.find((l) => l.userId === userId) ?? written.provisions[0]
  return { result: liquidity, continue: written.postCommit }
}
