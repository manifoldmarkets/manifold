import { APIError, type APIHandler } from 'api/helpers/endpoint'
import {
  cancelCryptoOrder as cancelOrder,
  getCryptoOrderForUser,
  getCryptoOrderView,
} from 'shared/crypto-checkout/orders'
import { betsQueue } from 'shared/helpers/fn-queue'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'

// For a buyer who closed the payment window. Answers with where the order
// really stands, which may be paid.
export const cancelCryptoOrder: APIHandler<'cancel-crypto-order'> = async (
  { orderId },
  auth
) => {
  const pg = createSupabaseDirectClient()
  const order = await getCryptoOrderForUser(pg, orderId, auth.uid)
  if (!order) throw new APIError(404, 'Order not found')
  try {
    await cancelOrder(pg, order, betsQueue.enqueueFn)
  } catch (e) {
    // The order stays open. The webhook or the recovery job settles it.
    log.warn('Crypto order could not be canceled', {
      orderId,
      error: e instanceof Error ? e.message : String(e),
    })
  }
  return getCryptoOrderView(pg, orderId, auth.uid)
}
