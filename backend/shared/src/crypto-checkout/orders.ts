import { randomUUID } from 'crypto'

import {
  type CryptoOrder,
  type CryptoOrderStatus,
  getCryptoPurchaseMana,
  USDC_UNITS_PER_DOLLAR,
} from 'common/crypto-checkout'
import { APIError } from 'common/api/utils'
import { CRYPTO_MANA_PER_DOLLAR } from 'common/economy'
import {
  OFFER_MANA_AMOUNT,
  OFFER_REDEMPTION_GRACE_MINUTES,
  PAYMENT_PENDING_LOCK_MINUTES,
} from 'common/personalized-mana-offer'
import { trackPublicEvent } from 'shared/analytics'
import { sendThankYouEmail } from 'shared/emails'
import {
  type SupabaseDirectClient,
  type SupabaseDirectClientTimeout,
  type SupabaseTransaction,
} from 'shared/supabase/init'
import {
  broadcastUserUpdates,
  recordManaPurchase,
  type UserUpdate,
} from 'shared/supabase/users'
import { runTxnOutsideBetQueue, type TxnData } from 'shared/txn/run-txn'
import { getPrivateUser, getUser, log } from 'shared/utils'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'
import { emailStaff } from './staff-email'
import {
  findPaymentMismatch,
  getReceivedUnits,
  getUnifold,
  isPaidInFull,
  type UnifoldPayment,
  unitsToDollars,
} from './unifold'

const USDC_UNITS_PER_CENT = USDC_UNITS_PER_DOLLAR / 100

// A crypto order is saved before the buyer pays and credited once, by
// creditOrder below. The webhook, the recovery job and a closed checkout all
// reach it through syncCryptoOrder, which asks Unifold what really happened
// and never trusts the notice itself.

export type CryptoOrderRow = {
  id: string
  userId: string
  offerId: string | null
  paymentId: string | null
  recipientAddress: string
  amountUnits: number
  amountReceivedUnits: number
  // How much of that is dealt with: mana was added for it, or it was sent back.
  settledUnits: number
  status: CryptoOrderStatus
}

export const ORDER_COLUMNS = `
  id, user_id as "userId", offer_id as "offerId", payment_id as "paymentId",
  recipient_address as "recipientAddress", amount_units as "amountUnits",
  amount_received_units as "amountReceivedUnits",
  settled_units as "settledUnits", status`

// The API passes its bet queue, so a credit takes its turn with the buyer's
// trades. The scheduler has no queue and runs the credit directly. The whole
// transaction goes in the queue: one that joined it halfway would already hold
// a lock on the buyer's row that the trade in front of it may be waiting for.
export type CreditQueue = <T>(
  credit: () => Promise<T>,
  userIds: string[]
) => Promise<T>

const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : String(e)

export const startCryptoOrder = (
  pg: SupabaseDirectClientTimeout,
  {
    userId,
    amountDollars,
    offerId,
    recipientAddress,
  }: {
    userId: string
    amountDollars: number
    offerId: string | null
    recipientAddress: string
  }
) =>
  pg.tx(async (tx) => {
    const orderId = randomUUID()
    // First, while this holds nothing else. Saving the order holds the buyer's
    // row, and a card payment that has the offer may be waiting for that.
    if (offerId !== null) await lockOffer(tx, { offerId, userId, orderId })
    return await tx.one<CryptoOrderRow>(
      `insert into crypto_orders (id, user_id, offer_id, recipient_address, amount_units)
       values ($1, $2, $3, $4, $5)
       returning ${ORDER_COLUMNS}`,
      [
        orderId,
        userId,
        offerId,
        recipientAddress,
        Math.round(amountDollars * USDC_UNITS_PER_DOLLAR),
      ]
    )
  })

// The lock is shared with card checkout, so an offer can't be paid for both
// ways at once. It holds the order id, so an order only ever frees its own, and
// the prefix tells card checkout to leave it alone.
const offerLockId = (orderId: string) => `crypto-${orderId}`

const lockOffer = async (
  tx: SupabaseTransaction,
  {
    offerId,
    userId,
    orderId,
  }: { offerId: string; userId: string; orderId: string }
) => {
  const locked = await tx.oneOrNone(
    `update personalized_mana_offers
        set payment_pending_session_id = $3,
            payment_pending_at = now()
      where id = $1
        and user_id = $2
        and status = 'active'
        and expires_at > now()
        and (
          payment_pending_at is null
          or payment_pending_at < now() - $4 * interval '1 minute'
        )
     returning id`,
    [offerId, userId, offerLockId(orderId), PAYMENT_PENDING_LOCK_MINUTES]
  )
  if (locked) return
  const offer = await tx.oneOrNone<{ isOpen: boolean }>(
    `select status = 'active' and expires_at > now() as "isOpen"
       from personalized_mana_offers
      where id = $1 and user_id = $2`,
    [offerId, userId]
  )
  throw offer?.isOpen
    ? new APIError(
        409,
        'A checkout for this offer is already in progress. Complete or close it first.'
      )
    : new APIError(400, 'Offer not redeemable')
}

// Never waits for the offer's row. A card payment can hold that row while it
// waits for its turn in the bet queue, and the order's row is locked here. A
// lock that is skipped runs out by itself.
const releaseOfferLock = (
  tx: SupabaseDirectClient,
  order: Pick<CryptoOrderRow, 'id' | 'offerId'>
) =>
  order.offerId
    ? tx.none(
        `update personalized_mana_offers
            set payment_pending_session_id = null,
                payment_pending_at = null
          where id = (
            select id from personalized_mana_offers
             where id = $1
               and status = 'active'
               and payment_pending_session_id = $2
               for update skip locked
          )`,
        [order.offerId, offerLockId(order.id)]
      )
    : Promise.resolve(null)

// Only after this may the buyer be given the payment's client secret.
export const openCryptoOrder = (
  pg: SupabaseDirectClient,
  orderId: string,
  paymentId: string
) =>
  pg.one(
    `update crypto_orders
        set payment_id = $2, status = 'awaiting_payment', updated_time = now()
      where id = $1 and status = 'creating'
     returning id`,
    [orderId, paymentId]
  )

// For an order nobody can pay or has paid. Any other order keeps its status,
// and so does one whose money was recorded after the caller last looked.
const closeOrder = (
  pg: SupabaseDirectClientTimeout,
  order: Pick<CryptoOrderRow, 'id' | 'offerId'>,
  {
    from,
    to,
    error = null,
  }: {
    from: CryptoOrderStatus[]
    to: 'canceled' | 'failed'
    error?: string | null
  }
) =>
  pg.tx(async (tx) => {
    const closed = await tx.oneOrNone(
      `update crypto_orders
          set status = $2, last_error = $3, updated_time = now()
        where id = $1 and status in ($4:list) and amount_received_units = 0
       returning id`,
      [order.id, to, error, from]
    )
    if (closed) await releaseOfferLock(tx, order)
    return !!closed
  })

// The payment could not be set up, so the buyer never got a way to pay it.
export const failCryptoOrder = (
  pg: SupabaseDirectClientTimeout,
  order: Pick<CryptoOrderRow, 'id' | 'offerId'>,
  error: unknown,
  from: CryptoOrderStatus[] = ['creating', 'awaiting_payment']
) =>
  closeOrder(pg, order, {
    from,
    to: 'failed',
    error: errorMessage(error),
  })

// For a problem only a person can solve. Clearing alerted_time is what gets
// staff emailed, by the recovery job. The same problem found again changes
// nothing, so it is emailed once. A settled order keeps its status.
export const flagOrder = async (
  pg: SupabaseDirectClient,
  order: Pick<CryptoOrderRow, 'id' | 'settledUnits'>,
  problem: string
) => {
  const flagged = await pg.oneOrNone(
    `update crypto_orders
        set status = case when settled_units > 0 then status else 'needs_review' end,
            last_error = $2,
            alerted_time = null,
            updated_time = now()
      where id = $1
        -- Not if it was settled after the caller last looked.
        and settled_units = $3
        and (
          last_error is distinct from $2
          or (settled_units = 0 and status <> 'needs_review')
        )
     returning id`,
    [order.id, problem, order.settledUnits]
  )
  if (flagged) {
    log.error(`Crypto order needs review: ${problem}`, { orderId: order.id })
  }
}

export const describeReceipt = (
  order: Pick<CryptoOrderRow, 'amountUnits' | 'amountReceivedUnits'>
) =>
  `Only $${unitsToDollars(order.amountReceivedUnits)} of $${unitsToDollars(
    order.amountUnits
  )} has arrived`

// Whole dollars sent over the price earn the plain rate. A few cents over is
// normal and adds nothing.
const getExtraDollars = (amountUnits: number, receivedUnits: number) =>
  Math.max(0, Math.floor((receivedUnits - amountUnits) / USDC_UNITS_PER_DOLLAR))

// Nothing adds mana to a settled order, so a person has to look at any money
// that comes on top. The text has the settled amount in it, so a problem that
// comes back after staff dealt with it is emailed again.
const flagLateMoney = async (
  pg: SupabaseDirectClient,
  order: CryptoOrderRow
) => {
  const { settledUnits, amountUnits, amountReceivedUnits } = order
  const lateDollars = getExtraDollars(
    // The price buys its mana at 1% under too, so that last 1% is not extra.
    isPaidInFull(order, settledUnits)
      ? Math.max(settledUnits, amountUnits)
      : settledUnits,
    amountReceivedUnits
  )
  if (lateDollars < 1) return
  await flagOrder(
    pg,
    order,
    `At least $${lateDollars} more has arrived since this order was settled at $${unitsToDollars(
      settledUnits
    )}`
  )
}

export const getCryptoOrderForUser = (
  pg: SupabaseDirectClient,
  orderId: string,
  userId: string
) =>
  pg.oneOrNone<CryptoOrderRow>(
    `select ${ORDER_COLUMNS} from crypto_orders where id = $1 and user_id = $2`,
    [orderId, userId]
  )

// What the buyer's page shows.
export const getCryptoOrderView = async (
  pg: SupabaseDirectClient,
  orderId: string,
  userId: string
): Promise<CryptoOrder> => {
  const order = await getCryptoOrderForUser(pg, orderId, userId)
  if (!order) throw new APIError(404, 'Order not found')
  const credit =
    order.status === 'credited'
      ? await pg.oneOrNone<{ manaAmount: number | null }>(
          `select mana_amount as "manaAmount"
             from crypto_payment_intents where intent_id = $1`,
          [order.paymentId]
        )
      : null
  return {
    id: order.id,
    status: order.status,
    amountDollars: unitsToDollars(order.amountUnits),
    receivedDollars: unitsToDollars(order.amountReceivedUnits),
    manaAmount: credit?.manaAmount ?? null,
  }
}

export type CryptoOrderSync =
  | 'credited'
  // Mana was added, or the money was sent back, before this.
  | 'already settled'
  // Not paid, or not in full yet.
  | 'open'
  | 'closed'
  // No mana was added and a person has been alerted.
  | 'needs review'
  | 'unknown order'

// Unifold sends such a notice again and again. One email is enough.
const emailedPayments = new Set<string>()
const reportUnknownPayment = (payment: UnifoldPayment) => {
  log.error('Crypto payment without an order: needs review', {
    paymentId: payment.id,
    status: payment.status,
    metadata: payment.metadata,
  })
  if (emailedPayments.has(payment.id)) return
  emailedPayments.add(payment.id)
  emailStaff(
    'Crypto payment without an order',
    `Unifold reported payment ${payment.id} (${payment.status}), and no order in our database has that id. No mana was added.`
  ).catch((e) => {
    emailedPayments.delete(payment.id)
    log.error('Staff email failed', { error: errorMessage(e) })
  })
}

// Ask Unifold where a payment stands and bring its order up to date. Throws if
// Unifold or the database can't be reached: the caller tries again later.
export const syncCryptoOrder = async (
  pg: SupabaseDirectClientTimeout,
  paymentId: string,
  queue: CreditQueue
): Promise<CryptoOrderSync> => {
  const payment = await getUnifold().paymentIntents.retrieve(paymentId)
  const saved = await pg.oneOrNone<CryptoOrderRow>(
    `select ${ORDER_COLUMNS} from crypto_orders where payment_id = $1`,
    [paymentId]
  )
  if (!saved) {
    reportUnknownPayment(payment)
    return 'unknown order'
  }
  const receivedUnits = getReceivedUnits(payment)
  const mismatch = findPaymentMismatch(saved, payment)
  if (mismatch || receivedUnits === null) {
    await flagOrder(
      pg,
      saved,
      mismatch ??
        `The amount received is not a number: ${payment.destination_amount_received}`
    )
    return saved.settledUnits > 0 ? 'already settled' : 'needs review'
  }

  const order = await recordReceipt(pg, saved.id, {
    receivedUnits,
    isPaid: isPaidInFull(saved, receivedUnits),
    isOnItsWay: payment.status === 'processing',
  })
  if (order.settledUnits > 0) {
    await flagLateMoney(pg, order)
    return 'already settled'
  }

  switch (payment.status) {
    case 'succeeded':
      if (!isPaidInFull(order, receivedUnits)) {
        await flagOrder(
          pg,
          order,
          `${describeReceipt(order)}, but Unifold calls it paid`
        )
        return 'needs review'
      }
      try {
        return await queue(
          () => creditOrder(pg, payment.id, receivedUnits),
          [order.userId]
        )
      } catch (e) {
        // What staff were told about this order is out of date. The recovery
        // job alerts about any other order by itself.
        if (order.status === 'needs_review') {
          await flagOrder(
            pg,
            order,
            'It is paid in full now, but its mana could not be added'
          )
        }
        throw e
      }
    case 'requires_payment':
    case 'processing':
      // A person already has this order. Tell them if more money came.
      if (order.status === 'needs_review') {
        await flagOrder(pg, order, describeReceipt(order))
      }
      return 'open'
    case 'canceled':
    case 'expired':
      if (order.amountReceivedUnits > 0) {
        // The buyer's money came, but not enough of it, and no more can.
        await flagOrder(
          pg,
          order,
          `${describeReceipt(order)}, and the payment is ${payment.status}`
        )
        return 'needs review'
      }
      await closeOrder(pg, order, {
        from: ['creating', 'awaiting_payment', 'processing'],
        to: 'canceled',
      })
      return 'closed'
    default:
      // Unifold only refunds a kind of payment we never create.
      await flagOrder(pg, order, `Unexpected payment status: ${payment.status}`)
      return 'needs review'
  }
}

// Money is here, or on its way, for an order that showed none.
const IS_NEWLY_PAID = `(
  ($2 > 0 or $3) and settled_units = 0
  and status in ('awaiting_payment', 'canceled', 'failed')
)`

// Saved before anything is done with the money, so a payment that can't be
// credited right now leaves an order the recovery job keeps trying. The amount
// only goes up: answers from Unifold can arrive here out of order. updated_time
// moves only when something changed, so it says how long the order has been
// waiting for the rest.
const recordReceipt = (
  pg: SupabaseDirectClient,
  orderId: string,
  {
    receivedUnits,
    isPaid,
    isOnItsWay,
  }: { receivedUnits: number; isPaid: boolean; isOnItsWay: boolean }
) =>
  pg.one<CryptoOrderRow>(
    `update crypto_orders
        set amount_received_units = greatest(amount_received_units, $2),
            status = case when ${IS_NEWLY_PAID} then 'processing' else status end,
            paid_time = coalesce(paid_time, case when $4 then now() end),
            updated_time = case
              when ${IS_NEWLY_PAID} or $2 > amount_received_units then now()
              else updated_time end
      where id = $1
     returning ${ORDER_COLUMNS}`,
    [orderId, receivedUnits, isOnItsWay, isPaid]
  )

// The buyer closed the payment window. The order, and any offer it holds, is
// only let go if Unifold confirms the cancel: once money is on its way it
// refuses, and the order is brought up to date instead.
export const cancelCryptoOrder = async (
  pg: SupabaseDirectClientTimeout,
  order: CryptoOrderRow,
  queue: CreditQueue
) => {
  if (!order.paymentId || order.status !== 'awaiting_payment') return
  try {
    await getUnifold().paymentIntents.cancel(order.paymentId)
  } catch (e) {
    log('Crypto payment not canceled', {
      orderId: order.id,
      error: errorMessage(e),
    })
  }
  await syncCryptoOrder(pg, order.paymentId, queue)
}

// The one place crypto payments turn into mana. The payment must already have
// passed findPaymentMismatch and isPaidInFull. An order is credited whatever
// its status was: a buyer who pays late, or after a cancel, still paid.
const creditOrder = async (
  pg: SupabaseDirectClientTimeout,
  paymentId: string,
  receivedUnits: number
): Promise<CryptoOrderSync> => {
  const result = await pg.tx(async (tx) => {
    // This has the buyer's turn in the bet queue, and a row it needs may belong
    // to someone waiting for that turn. The queue drops those who wait 10
    // seconds, so this never waits long. Failing undoes the credit, and it is
    // tried again.
    await tx.none(`set local lock_timeout = '3s'`)
    const order = await tx.one<CryptoOrderRow>(
      `select ${ORDER_COLUMNS} from crypto_orders where payment_id = $1 for update`,
      [paymentId]
    )
    if (order.settledUnits > 0) {
      await flagLateMoney(tx, order)
      return { order, purchase: null }
    }

    // Before anything else is claimed: the unique payment id stops a second
    // credit, whatever the order says.
    const inserted = await tx.oneOrNone<{ id: number }>(
      `insert into crypto_payment_intents (intent_id, user_id, usdc_amount, provider)
       values ($1, $2, $3, 'unifold')
       on conflict (intent_id) do nothing
       returning id`,
      [paymentId, order.userId, unitsToDollars(receivedUnits)]
    )
    if (!inserted) return { order, conflict: true as const }
    const purchase = await addPurchasedMana(tx, {
      order,
      paymentId,
      creditId: inserted.id,
      receivedUnits,
    })
    const credited = await tx.one<CryptoOrderRow>(
      `update crypto_orders
          set status = 'credited', settled_units = $2, last_error = null,
              alerted_time = null, credited_time = now(), updated_time = now()
        where id = $1
       returning ${ORDER_COLUMNS}`,
      [order.id, receivedUnits]
    )
    // An earlier answer from Unifold may have been higher than this one.
    await flagLateMoney(tx, credited)
    return { order, purchase }
  })
  const { order } = result
  if ('conflict' in result) {
    await flagOrder(
      pg,
      order,
      'This payment is already in crypto_payment_intents, but its order was not settled'
    )
    return 'needs review'
  }
  if (!result.purchase) return 'already settled'

  const { userUpdates, purchaserUpdate, ...purchase } = result.purchase
  log('Crypto order credited', { orderId: order.id, ...purchase })
  // Only now: a balance shown before the commit could still be taken back.
  broadcastUserUpdates(userUpdates)
  broadcastUpdatedUser(purchaserUpdate)
  // Not awaited: the mana is saved, so nothing here may fail or hold up the
  // answer to Unifold.
  void thankBuyer(order, purchase).catch((e) =>
    log.error('Crypto purchase thank-you failed', {
      orderId: order.id,
      error: errorMessage(e),
    })
  )
  return 'credited'
}

const addPurchasedMana = async (
  tx: SupabaseTransaction,
  {
    order,
    paymentId,
    creditId,
    receivedUnits,
  }: {
    order: CryptoOrderRow
    paymentId: string
    creditId: number
    receivedUnits: number
  }
) => {
  // One credit at a time for each buyer, whichever process it runs in, so two
  // first purchases can't both be the first.
  await tx.one(`select pg_advisory_xact_lock(hashtext($1))`, [
    `crypto-purchase-${order.userId}`,
  ])
  const offerId = await redeemOffer(tx, order, paymentId)
  const { isFirst } = await tx.one<{ isFirst: boolean }>(
    `select not exists (
       select 1 from crypto_payment_intents where user_id = $1 and id <> $2
     ) as "isFirst"`,
    [order.userId, creditId]
  )

  // An offer is its own price, with no bonuses on top.
  const isFirstCryptoPurchase = isFirst && !offerId
  const { manaAmount, bonusAmount, bonusPct, isBulkPurchase } = offerId
    ? {
        manaAmount: OFFER_MANA_AMOUNT,
        bonusAmount: 0,
        bonusPct: 0,
        isBulkPurchase: false,
      }
    : getCryptoPurchaseMana(
        unitsToDollars(order.amountUnits),
        isFirstCryptoPurchase
      )
  const amount =
    manaAmount +
    getExtraDollars(order.amountUnits, receivedUnits) * CRYPTO_MANA_PER_DOLLAR

  await tx.none(
    `update crypto_payment_intents set mana_amount = $2, offer_id = $3 where id = $1`,
    [creditId, amount, offerId]
  )
  let userUpdates: UserUpdate[] = []
  const txn: TxnData = {
    fromId: 'EXTERNAL',
    fromType: 'BANK',
    toId: order.userId,
    toType: 'USER',
    amount,
    token: 'M$',
    category: 'MANA_PURCHASE',
    data: {
      type: 'crypto',
      unifoldPaymentId: paymentId,
      cryptoOrderId: order.id,
      paidInCents: Math.round(receivedUnits / USDC_UNITS_PER_CENT),
      bonusAmount,
      bonusPct,
      isFirstCryptoPurchase,
      isBulkPurchase,
      ...(offerId ? { offerId, personalizedOffer: true } : {}),
    },
    description: offerId
      ? 'Personalized mana sale (crypto)'
      : 'Deposit for mana purchase via crypto',
  }
  await runTxnOutsideBetQueue(tx, txn, false, (updates) => {
    userUpdates = updates
  })
  // Marks the purchaser and unlocks bonus eligibility, as card purchases do.
  const purchaserUpdate = await recordManaPurchase(tx, order.userId, {
    broadcast: false,
  })

  return {
    amount,
    bonusAmount,
    isFirstCryptoPurchase,
    isBulkPurchase,
    usdcAmount: unitsToDollars(receivedUnits),
    offerId,
    userUpdates,
    purchaserUpdate,
  }
}

// The offer this order paid for, if it is still open. If it was used by card in
// the meantime, another of the buyer's open offers takes its place, as in card
// checkout. With none left the order earns the standard rate.
const redeemOffer = async (
  tx: SupabaseTransaction,
  order: CryptoOrderRow,
  paymentId: string
) => {
  if (!order.offerId) return null
  // A card payment for this offer holds its row while it waits for its turn in
  // the bet queue, which this credit has now. Waiting would only delay both.
  await tx.oneOrNone(
    `select 1 from personalized_mana_offers where id = $1 for update nowait`,
    [order.offerId]
  )
  // The grace period counts from when the order was first paid in full, as a
  // credit can take several tries. The offer may be marked expired by then.
  const redeem = (offerId: string) =>
    tx.oneOrNone<{ id: string }>(
      `update personalized_mana_offers
          set status = 'redeemed',
              redeemed_at = now(),
              redemption_method = 'crypto',
              redemption_session_id = $3
        where id = $1
          and user_id = $2
          and status in ('active', 'expired')
          and expires_at + $4 * interval '1 minute' >
            (select paid_time from crypto_orders where id = $5)
       returning id`,
      [
        offerId,
        order.userId,
        paymentId,
        OFFER_REDEMPTION_GRACE_MINUTES,
        order.id,
      ]
    )
  const own = await redeem(order.offerId)
  if (own) return own.id

  await releaseOfferLock(tx, order)
  // Not one that another checkout is paying for right now.
  const other = await tx.oneOrNone<{ id: string }>(
    `select id from personalized_mana_offers
      where user_id = $1
        and status = 'active'
        and expires_at + $2 * interval '1 minute' > now()
        and (
          payment_pending_at is null
          or payment_pending_at < now() - $3 * interval '1 minute'
        )
      order by expires_at
      limit 1
      for update skip locked`,
    [order.userId, OFFER_REDEMPTION_GRACE_MINUTES, PAYMENT_PENDING_LOCK_MINUTES]
  )
  const replacement = other && (await redeem(other.id))
  log.warn('Crypto order did not get the offer it was for', {
    orderId: order.id,
    offerId: order.offerId,
    redeemedInstead: replacement?.id ?? null,
  })
  return replacement?.id ?? null
}

const thankBuyer = async (
  order: CryptoOrderRow,
  purchase: { amount: number; usdcAmount: number }
) => {
  const [user, privateUser] = await Promise.all([
    getUser(order.userId),
    getPrivateUser(order.userId),
  ])
  if (user && privateUser) await sendThankYouEmail(user, privateUser)
  await trackPublicEvent(order.userId, 'M$ purchase', {
    ...purchase,
    orderId: order.id,
  })
}
