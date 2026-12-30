import { getApiUrl } from 'common/api/utils'
import { safeSessionStorage } from 'web/lib/util/local'

// Where to come back to from Stripe. The API adds `?purchaseSuccess=…` to it, so
// it can't have a query of its own. /checkout reads that and says the payment
// went through.
export const getPaymentReturnUrl = () => `${window.location.origin}/checkout`

// Anyone can open that address, so /checkout only says it in a tab that went to
// pay.
const CARD_PAYMENT_KEY = 'card-payment-started'
export const markCardPaymentStarted = () =>
  safeSessionStorage?.setItem(CARD_PAYMENT_KEY, 'true')
export const takeCardPaymentStarted = () => {
  const started = !!safeSessionStorage?.getItem(CARD_PAYMENT_KEY)
  safeSessionStorage?.removeItem(CARD_PAYMENT_KEY)
  return started
}

export const checkoutURL = (
  userId: string,
  priceInDollars: number,
  referer = '',
  offerId?: string
) => {
  const endpoint = getApiUrl('createcheckoutsession')
  const params = new URLSearchParams({
    userId,
    priceInDollars: String(priceInDollars),
    referer,
  })
  if (offerId) params.set('offerId', offerId)
  return `${endpoint}?${params.toString()}`
}
