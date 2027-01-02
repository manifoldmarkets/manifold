import { APIError, type APIHandler } from 'api/helpers/endpoint'
import { getActiveUserBans, rateLimitByUser } from 'api/helpers/rate-limit'
import { isUserBanned } from 'common/ban-utils'
import { isCryptoPurchaseLocationBlocked } from 'common/crypto-checkout'
import { CRYPTO_PURCHASES_ENABLED } from 'common/economy'
import { isAdminId } from 'common/envs/constants'
import { OFFER_PRICE_CRYPTO } from 'common/personalized-mana-offer'
import { HOUR_MS } from 'common/util/time'
import { getIp, track } from 'shared/analytics'
import {
  failCryptoOrder,
  openCryptoOrder,
  startCryptoOrder,
} from 'shared/crypto-checkout/orders'
import {
  createUnifoldPayment,
  findPaymentMismatch,
  getReceivingAddress,
} from 'shared/crypto-checkout/unifold'
import { getGeoLocation } from 'shared/ip-geolocation'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'

const UNAVAILABLE =
  'Crypto payments are not available right now. Please pay by card.'

const createOrder: APIHandler<'create-crypto-order'> = async (
  props,
  auth,
  req
) => {
  // Until the public release, admins can buy from a signed-in session to try
  // it with real money.
  const isAdminSession = auth.creds.kind === 'jwt' && isAdminId(auth.uid)
  if (!CRYPTO_PURCHASES_ENABLED && !isAdminSession) {
    throw new APIError(503, UNAVAILABLE)
  }
  const pg = createSupabaseDirectClient()
  const stopped = await pg.oneOrNone(
    `select 1 from system_trading_status where token = 'CRYPTO' and not status`
  )
  if (stopped) throw new APIError(503, UNAVAILABLE)

  const recipientAddress = getReceivingAddress()
  if (!recipientAddress) {
    log.error('Crypto checkout is missing a secret')
    throw new APIError(503, UNAVAILABLE)
  }

  const bans = await getActiveUserBans(auth.uid, pg)
  if (isUserBanned(bans, 'purchase')) {
    throw new APIError(403, 'Your account is restricted from purchasing mana.')
  }

  const ip = getIp(req)
  if (ip && isCryptoPurchaseLocationBlocked(await getGeoLocation(ip))) {
    throw new APIError(403, 'Crypto payments are not available where you are.')
  }

  const offerId = 'offerId' in props ? props.offerId : null
  const amountDollars =
    'offerId' in props ? OFFER_PRICE_CRYPTO : props.amountDollars

  const order = await startCryptoOrder(pg, {
    userId: auth.uid,
    amountDollars,
    offerId,
    recipientAddress,
  })
  try {
    const payment = await createUnifoldPayment(order)
    await openCryptoOrder(pg, order.id, payment.id)
    // A test key, or a payment set up differently from what was asked, would
    // take the buyer's money and never match the order. Stop before they pay.
    const mismatch = findPaymentMismatch(
      { ...order, paymentId: payment.id },
      payment
    )
    if (mismatch) throw new Error(mismatch)
    track(auth.uid, 'crypto order created', { orderId: order.id })
    return { orderId: order.id, clientSecret: payment.client_secret }
  } catch (e) {
    log.error('Crypto order could not be opened', {
      orderId: order.id,
      error: e instanceof Error ? e.message : String(e),
    })
    // If this fails too, the recovery job closes the order.
    await failCryptoOrder(pg, order, e).catch(() => null)
    throw new APIError(503, UNAVAILABLE)
  }
}

export const createCryptoOrder = rateLimitByUser<'create-crypto-order'>(
  createOrder,
  { maxCalls: 30, windowMs: HOUR_MS }
)
