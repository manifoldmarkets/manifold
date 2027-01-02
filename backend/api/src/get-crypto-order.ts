import { type APIHandler } from 'api/helpers/endpoint'
import { getCryptoOrderView } from 'shared/crypto-checkout/orders'
import { createSupabaseDirectClient } from 'shared/supabase/init'

export const getCryptoOrder: APIHandler<'get-crypto-order'> = (
  { orderId },
  auth
) => getCryptoOrderView(createSupabaseDirectClient(), orderId, auth.uid)
