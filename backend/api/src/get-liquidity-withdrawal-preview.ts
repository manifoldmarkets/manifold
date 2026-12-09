import { APIHandler } from 'api/helpers/endpoint'
import {
  getCommittedLiquidityWithdrawalSwitches,
  toLiquidityWithdrawalPreview,
} from 'common/liquidity-withdrawal'
import { readLiquidityWithdrawalPlan } from 'shared/remove-contract-liquidity'
import {
  createSupabaseDirectClient,
  READ_ONLY_REPEATABLE_MODE,
} from 'shared/supabase/init'

// What a withdrawal of `amount` by the caller would do now: the plan the
// withdrawal itself works out (readLiquidityWithdrawalPlan), from one
// snapshot of the market and its rows, with the same bound on the
// providers' own positions. Nothing is locked or written.
export const getLiquidityWithdrawalPreview: APIHandler<
  'market/:contractId/liquidity-withdrawal-preview'
> = async ({ contractId, amount }, auth) => {
  const pg = createSupabaseDirectClient()
  const read = await pg.tx({ mode: READ_ONLY_REPEATABLE_MODE }, (tx) =>
    readLiquidityWithdrawalPlan(tx, {
      contractId,
      userId: auth.uid,
      request: { amount },
      switches: getCommittedLiquidityWithdrawalSwitches(),
    })
  )
  return toLiquidityWithdrawalPreview(read.ok ? read.plan : read)
}
