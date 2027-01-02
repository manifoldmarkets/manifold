import Unifold, { type PaymentIntent } from '@unifold/node'

import {
  CRYPTO_UNDERPAYMENT_TOLERANCE_PCT,
  USDC_UNITS_PER_DOLLAR,
} from 'common/crypto-checkout'
import { type CryptoOrderRow } from './orders'

export type UnifoldPayment = PaymentIntent

// Every payment ends as USDC on Base in Manifold's own wallet, whichever token
// and network the buyer pays with.
const DESTINATION_CURRENCY = 'usdc'
const DESTINATION_NETWORK = 'base'
const BASE_CHAIN_ID = '8453'
const BASE_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

// A buyer, or Unifold itself, is waiting on most of these calls.
const TIMEOUT_MS = 10_000

let client: { key: string; unifold: Unifold } | undefined

export const getUnifold = () => {
  const key = process.env.UNIFOLD_SECRET_KEY
  if (!key) throw new Error('UNIFOLD_SECRET_KEY is not set')
  if (client?.key !== key) {
    client = {
      key,
      unifold: new Unifold(key, { timeout: TIMEOUT_MS, maxNetworkRetries: 1 }),
    }
  }
  return client.unifold
}

// The wallet new orders are paid to, or null while checkout is not set up.
// All three secrets are needed: without the webhook's, a buyer could pay and
// wait for the recovery job.
export const getReceivingAddress = () =>
  process.env.UNIFOLD_SECRET_KEY && process.env.UNIFOLD_WEBHOOK_SECRET
    ? process.env.CRYPTO_RECEIVING_ADDRESS || null
    : null

export const createUnifoldPayment = (order: CryptoOrderRow) =>
  getUnifold().paymentIntents.create(
    {
      destination_amount: String(order.amountUnits),
      destination_currency: DESTINATION_CURRENCY,
      destination_network: DESTINATION_NETWORK,
      recipient_address: order.recipientAddress,
      settlement_tolerance_percent: CRYPTO_UNDERPAYMENT_TOLERANCE_PCT,
      external_user_id: order.userId,
      metadata: { order_id: order.id, user_id: order.userId },
    },
    { idempotencyKey: order.id }
  )

const sameAddress = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase()

// Why this payment is not the one the order asked for, or null if it is. How
// much has arrived is a separate question: see isPaidInFull.
export const findPaymentMismatch = (
  order: CryptoOrderRow,
  payment: UnifoldPayment
) => {
  const checks: [string, boolean][] = [
    ['payment id', payment.id === order.paymentId],
    ['order id', payment.metadata?.order_id === order.id],
    ['user id', payment.metadata?.user_id === order.userId],
    ['live payment', payment.livemode === true],
    ['payment type', payment.type === 'default'],
    ['amount', payment.destination_amount === String(order.amountUnits)],
    [
      'wallet',
      sameAddress(payment.recipient_address ?? '', order.recipientAddress),
    ],
    [
      'network',
      payment.destination_network === DESTINATION_NETWORK &&
        String(payment.destination_chain_id) === BASE_CHAIN_ID,
    ],
    [
      'token',
      payment.destination_currency === DESTINATION_CURRENCY &&
        sameAddress(payment.destination_token_address ?? '', BASE_USDC_ADDRESS),
    ],
  ]
  const wrong = checks.filter(([, ok]) => !ok).map(([name]) => name)
  return wrong.length > 0 ? `Payment does not match: ${wrong.join(', ')}` : null
}

// USDC base units received so far. Null when Unifold's answer is not a whole
// number of them, which is never a reason to guess.
export const getReceivedUnits = (payment: UnifoldPayment) => {
  const text: unknown = payment.destination_amount_received
  if (typeof text !== 'string' || !/^\d+$/.test(text)) return null
  const units = Number(text)
  return Number.isSafeInteger(units) ? units : null
}

// Checked here as well as by Unifold, so a payment it calls complete by mistake
// earns nothing until a person has looked.
export const isPaidInFull = (order: CryptoOrderRow, receivedUnits: number) =>
  receivedUnits * 100 >=
  order.amountUnits * (100 - CRYPTO_UNDERPAYMENT_TOLERANCE_PCT)

export const unitsToDollars = (units: number) => units / USDC_UNITS_PER_DOLLAR
