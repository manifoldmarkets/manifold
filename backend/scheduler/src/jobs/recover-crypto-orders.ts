import { mapAsync } from 'common/util/promise'
import {
  cancelCryptoOrder,
  type CryptoOrderRow,
  describeReceipt,
  failCryptoOrder,
  flagOrder,
  ORDER_COLUMNS,
  syncCryptoOrder,
} from 'shared/crypto-checkout/orders'
import { emailStaff } from 'shared/crypto-checkout/staff-email'
import { unitsToDollars } from 'shared/crypto-checkout/unifold'
import { DIGEST_TAG } from 'shared/monitoring/log-counts'
import {
  createSupabaseDirectClient,
  type SupabaseDirectClientTimeout,
} from 'shared/supabase/init'
import { log } from 'shared/utils'

// The webhook normally settles an order within a minute of its payment. Orders
// older than this are checked here instead.
const CHECK_AFTER_MINUTES = 10
// How long an order may wait for the rest of its money before a person looks.
const REVIEW_AFTER_MINUTES = 60
const CANCEL_UNPAID_AFTER_HOURS = 24
// Money can still come after a cancel, after a review began, or on top of a
// paid order. The notice for that can be lost too, so a closed order is checked
// this long after it last changed.
const CHECK_CLOSED_FOR_DAYS = 3
const CONCURRENCY = 5

// There is no bet queue in this process to take a turn in.
const runNow = <T>(credit: () => Promise<T>) => credit()

const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : String(e)

// Asks Unifold about crypto orders, so a lost webhook only delays a buyer's
// mana. Money and mana move only through the function the webhook uses. Then
// emails staff about the orders that need a person.
export const recoverCryptoOrders = async () => {
  const pg = createSupabaseDirectClient()
  const orders = await pg.manyOrNone<CryptoOrderRow>(
    `select ${ORDER_COLUMNS} from crypto_orders
      where (
          status in ('creating', 'awaiting_payment', 'processing')
          and created_time < now() - $1 * interval '1 minute'
        ) or (
          status in ('canceled', 'needs_review', 'credited')
          and payment_id is not null
          and updated_time > now() - $2 * interval '1 day'
        )
      order by created_time`,
    [CHECK_AFTER_MINUTES, CHECK_CLOSED_FOR_DAYS]
  )

  const openErrors: string[] = []
  const closedErrors: string[] = []
  await mapAsync(
    orders,
    async (order) => {
      try {
        await recoverOrder(pg, order)
      } catch (e) {
        // One bad order must not hold up the rest. The next run tries it again.
        // A canceled order that turns out to be paid is opened again before its
        // credit, so the next run finds it here as an open one. An order in
        // review already has a person.
        const isClosed = ['canceled', 'needs_review', 'credited'].includes(
          order.status
        )
        const errors = isClosed ? closedErrors : openErrors
        errors.push(`${order.id}: ${errorMessage(e)}`)
      }
    },
    CONCURRENCY
  )
  // Nothing is expected to happen to these any more, so one failed check of
  // them is not worth an alert.
  if (closedErrors.length > 0) {
    log.warn('Some closed crypto orders could not be checked', {
      failed: closedErrors.length,
      errors: closedErrors.slice(0, 5),
      ...DIGEST_TAG,
    })
  }

  await emailOrdersForReview(pg).catch((e) => openErrors.push(errorMessage(e)))

  // Two failed runs in a row alert (./helpers.ts).
  if (openErrors.length > 0) {
    throw new Error(
      `${openErrors.length} crypto order problems: ${openErrors
        .slice(0, 5)
        .join('; ')}`
    )
  }
}

// One email for each new problem, and again on the next run if it isn't sent.
const emailOrdersForReview = async (pg: SupabaseDirectClientTimeout) => {
  const orders = await pg.manyOrNone<CryptoOrderRow & { problem: string }>(
    `select ${ORDER_COLUMNS}, last_error as problem from crypto_orders
      where (status = 'needs_review' or settled_units > 0)
        and last_error is not null
        and alerted_time is null
      order by updated_time`
  )
  if (orders.length === 0) return
  await emailStaff(
    orders.length === 1
      ? 'A crypto order needs a person'
      : `${orders.length} crypto orders need a person`,
    [
      ...orders.map((order) =>
        [
          `Order ${order.id}`,
          order.problem,
          `Received: $${unitsToDollars(
            order.amountReceivedUnits
          )} of $${unitsToDollars(order.amountUnits)}`,
          order.settledUnits > 0
            ? `Dealt with before: $${unitsToDollars(order.settledUnits)}`
            : 'No mana was added.',
          `User: ${order.userId}`,
          `Unifold payment: ${order.paymentId}`,
        ].join('\n')
      ),
      'What to do: docs/docs/crypto-checkout.md',
    ].join('\n\n')
  )
  await mapAsync(
    orders,
    ({ id, problem }) =>
      pg.none(
        `update crypto_orders set alerted_time = now() where id = $1 and last_error = $2`,
        [id, problem]
      ),
    CONCURRENCY
  )
}

const recoverOrder = async (
  pg: SupabaseDirectClientTimeout,
  order: CryptoOrderRow
) => {
  // The API stopped before it saved a payment, so the buyer never got one.
  if (!order.paymentId) {
    // Only if that is still so.
    await failCryptoOrder(pg, order, 'No payment was saved for this order', [
      'creating',
    ])
    return
  }

  const result = await syncCryptoOrder(pg, order.paymentId, runNow)
  if (result === 'credited') {
    log.warn('Crypto order credited by the recovery job, not the webhook', {
      orderId: order.id,
    })
  }
  if (result !== 'open') return

  // As it stands after the check above.
  const open = await pg.one<
    CryptoOrderRow & { isStuck: boolean; isAbandoned: boolean }
  >(
    `select ${ORDER_COLUMNS},
            status = 'processing'
              and updated_time < now() - $2 * interval '1 minute' as "isStuck",
            status = 'awaiting_payment'
              and created_time < now() - $3 * interval '1 hour' as "isAbandoned"
       from crypto_orders where id = $1`,
    [order.id, REVIEW_AFTER_MINUTES, CANCEL_UNPAID_AFTER_HOURS]
  )
  if (open.isStuck) {
    await flagOrder(pg, open, describeReceipt(open))
  } else if (open.isAbandoned) {
    await cancelCryptoOrder(pg, open, runNow)
  }
}
