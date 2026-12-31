import { APIError } from 'common/api/utils'
import { type SupabaseTransaction } from 'shared/supabase/init'
import { runTransactionWithRetries } from 'shared/transact-with-retries'

/**
 * Refuses a trade whose limit orders are no longer the ones it matched before
 * its transaction, because another trade or a cancellation got there first.
 * Trying again works them out afresh.
 */
export class MatchedOrdersChangedError extends APIError {
  constructor() {
    super(503, 'Please try betting again.')
  }
}

/**
 * runTransactionWithRetries for a trade: that refusal, and no other failure,
 * is logged as a warning rather than an error.
 */
export const runTradeTransaction = <T>(
  callback: (trans: SupabaseTransaction) => Promise<T>
) =>
  runTransactionWithRetries(callback, undefined, {
    isExpectedError: (error) => error instanceof MatchedOrdersChangedError,
  })
