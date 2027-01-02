import { type Request, type Response } from 'express'

import { syncCryptoOrder } from 'shared/crypto-checkout/orders'
import { getUnifold } from 'shared/crypto-checkout/unifold'
import { betsQueue } from 'shared/helpers/fn-queue'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'

const verifyEvent = (req: Request, secret: string) => {
  try {
    return getUnifold().webhooks.constructEvent(req.body, req.headers, secret)
  } catch (e) {
    log.warn('Unifold webhook refused', {
      error: e instanceof Error ? e.message : String(e),
    })
    return null
  }
}

// Unifold's payment notices. It sends one again until it gets a 200, so 200
// means the order is up to date in our database, and anything else is a 500.
// The on/off switches are not checked here: an order that exists was started
// while crypto was open, and its buyer gets their mana.
export const unifoldwebhook = async (req: Request, res: Response) => {
  const secret = process.env.UNIFOLD_WEBHOOK_SECRET
  if (!secret || !process.env.UNIFOLD_SECRET_KEY) {
    log.error('Unifold webhook called without its secrets set')
    res.status(500).send('Webhook not configured')
    return
  }

  const event = verifyEvent(req, secret)
  if (!event) {
    res.status(401).send('Invalid signature')
    return
  }
  if (!event.type.startsWith('payment_intent.')) {
    res.status(200).send('ignored')
    return
  }

  const paymentId = event.data.object.id
  try {
    const result = await syncCryptoOrder(
      createSupabaseDirectClient(),
      paymentId,
      betsQueue.enqueueFn
    )
    log('Unifold webhook handled', {
      eventId: event.id,
      type: event.type,
      paymentId,
      result,
    })
    const isCredited = result === 'credited' || result === 'already settled'
    const isSettled =
      event.type === 'payment_intent.succeeded'
        ? isCredited
        : result !== 'unknown order' && result !== 'needs review'
    if (isSettled) res.status(200).send('success')
    else res.status(500).send(`Not credited: ${result}`)
  } catch (e) {
    log.error('Unifold webhook failed', {
      eventId: event.id,
      type: event.type,
      paymentId,
      error: e instanceof Error ? e.message : String(e),
    })
    res.status(500).send('Error processing event')
  }
}
