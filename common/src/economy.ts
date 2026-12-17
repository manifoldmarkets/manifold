import { OutcomeType } from 'common/contract'
import { starterTrophiesLaunched } from './trophy-launch'
import {
  answerCostTiers,
  getTierIndexFromLiquidity,
  getTierIndexFromLiquidityAndAnswers,
  liquidityTiers,
} from './tier'

export const DEFAULT_CASH_ANTE = 50
export const MINIMUM_BOUNTY = 1000

export const getAnte = (
  outcomeType: OutcomeType,
  numAnswers: number | undefined,
  liquidityTier: number // this could be 100, 1000, 10000, 100000 (aka tiers)
) => {
  if (outcomeType === 'POLL') {
    return 10
  }

  if (
    outcomeType === 'MULTIPLE_CHOICE' ||
    outcomeType === 'MULTI_NUMERIC' ||
    outcomeType === 'DATE'
  ) {
    const tierIndex = getTierIndexFromLiquidity(liquidityTier)
    return numAnswers
      ? Math.max(numAnswers * answerCostTiers[tierIndex], liquidityTier)
      : liquidityTiers[tierIndex]
  }

  return liquidityTier
}

/* Sweeps bonuses */
export const KYC_VERIFICATION_BONUS_CASH = 3
export const BETTING_STREAK_SWEEPS_BONUS_AMOUNT = 0.05
export const BETTING_STREAK_SWEEPS_BONUS_MAX = 0.25

/* Mana bonuses */
// Keep the full signup grant until new accounts can earn starter rewards.
// Use the account creation instant for grants, never the API process start.
export function getStartingBalance(at = Date.now(), startTime?: number | null) {
  return starterTrophiesLaunched(at, startTime) ? 500 : 1000
}
export const SIGNUP_BONUS_DESCRIPTION = 'Signup bonus'
// Accounts created before signup paid the full grant up front got
// LEGACY_PRE_KYC_STARTING_BALANCE at signup and were promised the
// LEGACY_VERIFIED_SIGNUP_TOP_UP on identity verification. idenfy/callback.ts
// still honors that for them; new accounts (signupBonusPaid set at creation)
// never receive it.
export const LEGACY_PRE_KYC_STARTING_BALANCE = 500
export const LEGACY_VERIFIED_SIGNUP_TOP_UP = 500
// Also the dedupe key for the legacy verification top-up txn: the
// SIGNUP_BONUS category is shared with the next-day signup bonus, so payment
// checks must match on this description too, not category alone.
export const VERIFIED_SIGNUP_BONUS_DESCRIPTION =
  'Signup bonus (identity verified)'
// for sus users, i.e. multiple sign ups for same person
export const SUS_STARTING_BALANCE = 10
export const PHONE_VERIFICATION_BONUS = 1000

// A referral pays the referrer REFERRAL_AMOUNT (scaled by their effective
// tier) as soon as the referred user signs up with their link.
export const REFERRAL_AMOUNT = 1000
// Referrals recorded before signup-time payouts were split into M250 on the
// referred user's first bet + M1000 when they verified their identity. Both
// legacy halves are still honored for those referrals (on-create-bet.ts,
// idenfy/callback.ts) and skipped for any referral already paid at signup.
export const LEGACY_REFERRAL_BET_BONUS = 250
export const LEGACY_REFERRAL_VERIFY_BONUS = 1000

const TRADER_BONUS_PROMO_MULTIPLIER = 2
const uniqueBettorBonusAmounts = [3, 10, 15, 20].map(
  (n) => n * TRADER_BONUS_PROMO_MULTIPLIER
)
export const getUniqueBettorBonusAmount = (
  liquidity: number,
  numAnswers: number
) => {
  return uniqueBettorBonusAmounts[
    getTierIndexFromLiquidityAndAnswers(liquidity, numAnswers)
  ]
}

/* Disabled bonuses */
export const NEXT_DAY_BONUS = 100 // Paid on day following signup
export const MARKET_VISIT_BONUS = 100 // Paid on first distinct 5 market visits
export const MARKET_VISIT_BONUS_TOTAL = 500
export const UNIQUE_BETTOR_LIQUIDITY = 20
export const SMALL_UNIQUE_BETTOR_LIQUIDITY = 5
export const MAX_TRADERS_FOR_BIG_BONUS = 50
export const MAX_TRADERS_FOR_BONUS = 10000

export const SUBSIDY_FEE = 0

export const BETTING_STREAK_BONUS_AMOUNT = 5
export const BETTING_STREAK_BONUS_MAX = 25

export const MANACHAN_TWEET_COST = 250
export const PUSH_NOTIFICATION_BONUS = 1000
export const BURN_MANA_USER_ID = 'SlYWAUtOzGPIYyQfXfvmHPt8eu22'

// Credit card purchases are flat 100 mana per $1 USD (no purchase bonuses; those
// are reserved for crypto purchases).
const PaymentAmounts = [
  {
    mana: 500,
    priceInDollars: 5,
    bonusInDollars: 0,
    devStripeId: 'price_1QrTemGdoFKoCJW7meXJDJLt',
    prodStripeId: 'price_1QrTeRGdoFKoCJW7I0AZVVIm',
  },
  {
    mana: 2_500,
    priceInDollars: 25,
    bonusInDollars: 0,
    devStripeId: 'price_1QrTUhGdoFKoCJW7VIWwpLD8',
    prodStripeId: 'price_1QrTRIGdoFKoCJW776dK3ZDo',
  },
  {
    mana: 10_000,
    priceInDollars: 100,
    bonusInDollars: 0,
    devStripeId: 'price_1QrTU0GdoFKoCJW7OLzDtdaM',
    prodStripeId: 'price_1QrTPCGdoFKoCJW7aXHQAGy4',
  },
  {
    mana: 100_000,
    priceInDollars: 1_000,
    bonusInDollars: 0,
    devStripeId: 'price_1QrTT7GdoFKoCJW79y4VgggM',
    prodStripeId: 'price_1N0TeXGdoFKoCJW7htfCrFd7',
  },
]
export type PaymentAmount = (typeof PaymentAmounts)[number] & {
  sku?: string
}

export const WEB_PRICES = PaymentAmounts

export type WebPriceInDollars =
  (typeof PaymentAmounts)[number]['priceInDollars']
export const IOS_PRICES = PaymentAmounts
export const OLD_IOS_PRICES = [
  {
    mana: 1_000,
    priceInDollars: 14.99,
    bonusInDollars: 0,
    sku: 'mana_1000',
  },
  {
    mana: 2_500,
    priceInDollars: 35.99,
    bonusInDollars: 0,
    sku: 'mana_2500',
  },
  {
    mana: 10_000,
    priceInDollars: 142.99,
    bonusInDollars: 0,
    sku: 'mana_10000',
  },
] as PaymentAmount[]
export const MANI_IOS_PRICES = [
  {
    mana: 1000,
    priceInDollars: 9.99,
    bonusInDollars: 0,
    sku: 'S10',
  },
  {
    mana: 2500,
    priceInDollars: 24.99,
    bonusInDollars: 0,
    sku: 'S25',
  },
  {
    mana: 10000,
    priceInDollars: 99.99,
    bonusInDollars: 0,
    sku: 'S100',
  },
] as PaymentAmount[]

export const SWEEPIES_CASHOUT_FEE = 5
export const MIN_CASHOUT_AMOUNT = 25

// Crypto checkout is switched off. Daimo, our crypto payment provider, has
// rejected our API key since 2026-10-23 ("access expired"), and we expect to
// move to another provider. While this is false, /checkout and the
// personalized offer card show crypto as temporarily unavailable and take
// card payments only, and the API refuses to start a crypto session.
export const CRYPTO_PURCHASES_ENABLED: boolean = false

// Crypto purchase rate: 100 mana per $1 USDC
export const CRYPTO_MANA_PER_DOLLAR = 100

// Crypto purchase bonuses
export const CRYPTO_FIRST_PURCHASE_BONUS_PCT = 0.1 // 10% for first crypto purchase
export const CRYPTO_BULK_PURCHASE_BONUS_PCT = 0.1 // 10% for $1000+ purchases
export const CRYPTO_BULK_THRESHOLD_INTERNAL = 995 // Internal threshold (covers fees)
export const CRYPTO_BULK_THRESHOLD_DISPLAY = 1000 // Displayed threshold

export const SWEEPS_MIN_BET = 1
export const MANA_MIN_BET = 1
export const PROFIT_FEE_FRACTION = 0.1
export const BOOST_COST_MANA = 10000
export const DEV_BOOST_STRIPE_PRICE_ID = 'price_1QuI5BGdoFKoCJW7lMjCIuKW'
export const PROD_BOOST_STRIPE_PRICE_ID = 'price_1QuItEGdoFKoCJW7t9qtiGoD'
export const FREE_MARKET_USER_ID = 'rQPOELuW5zaapaNPnBYQBMoonk92' // Tumbles
