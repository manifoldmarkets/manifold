import {
  CRYPTO_BULK_PURCHASE_BONUS_PCT,
  CRYPTO_BULK_THRESHOLD_INTERNAL,
  CRYPTO_FIRST_PURCHASE_BONUS_PCT,
  CRYPTO_MANA_PER_DOLLAR,
} from './economy'
import { type GeoLocationResult } from './sweepstakes-geofencing'

// The crypto checkout sells fixed amounts: the payment window needs the price
// up front. The last one is also the largest single purchase.
export const CRYPTO_PURCHASE_AMOUNTS = [10, 25, 50, 100, 500, 1000] as const

export const isCryptoPurchaseAmount = (dollars: number) =>
  (CRYPTO_PURCHASE_AMOUNTS as readonly number[]).includes(dollars)

// USDC has 6 decimals. Orders store whole base units, so no amount is ever
// rounded on its way to or from the payment provider.
export const USDC_UNITS_PER_DOLLAR = 1_000_000

// A payment counts as full when it is at most this far under the price.
// Converting one token to another can lose a little.
export const CRYPTO_UNDERPAYMENT_TOLERANCE_PCT = 1

export type CryptoOrderStatus =
  // Saved, and the payment is not set up at the provider yet.
  | 'creating'
  | 'awaiting_payment'
  // Money is on its way, or only part of it has arrived.
  | 'processing'
  | 'credited'
  | 'canceled'
  // The payment could not be set up, so the buyer never saw it.
  | 'failed'
  // Waiting for a person to look at it.
  | 'needs_review'

// What the buyer sees of their own order.
export type CryptoOrder = {
  id: string
  status: CryptoOrderStatus
  amountDollars: number
  receivedDollars: number
  // Set once the order is credited.
  manaAmount: number | null
}

export const getCryptoPurchaseMana = (
  dollars: number,
  isFirstCryptoPurchase: boolean
) => {
  const isBulkPurchase = dollars >= CRYPTO_BULK_THRESHOLD_INTERNAL
  const bonusPct =
    (isFirstCryptoPurchase ? CRYPTO_FIRST_PURCHASE_BONUS_PCT : 0) +
    (isBulkPurchase ? CRYPTO_BULK_PURCHASE_BONUS_PCT : 0)
  const baseAmount = Math.floor(dollars * CRYPTO_MANA_PER_DOLLAR)
  const bonusAmount = Math.floor(baseAmount * bonusPct)
  return {
    manaAmount: baseAmount + bonusAmount,
    bonusAmount,
    bonusPct,
    isBulkPurchase,
  }
}

// Places under a full US embargo. This is not the prize drawing list in
// ./sweepstakes-geofencing, which also blocks places where prizes are not
// allowed but buying mana is. Keep the country list in the payment provider's
// dashboard the same as this one.
const BLOCKED_COUNTRIES = [
  'CU', // Cuba
  'IR', // Iran
  'KP', // North Korea
]
const BLOCKED_UKRAINE_REGIONS = [
  '09', // Luhansk
  '14', // Donetsk
  '40', // Sevastopol
  '43', // Crimea
]

// A failed lookup is allowed, as it is for prize drawings.
export const isCryptoPurchaseLocationBlocked = ({
  status,
  countryCode,
  region,
}: GeoLocationResult) =>
  status === 'success' &&
  !!countryCode &&
  (BLOCKED_COUNTRIES.includes(countryCode) ||
    (countryCode === 'UA' &&
      !!region &&
      BLOCKED_UKRAINE_REGIONS.includes(region)))
