import { useEvent } from 'client-common/hooks/use-event'
import { type APIParams } from 'common/api/schema'
import { APIError } from 'common/api/utils'
import { type CryptoOrder } from 'common/crypto-checkout'
import { type ComponentType, useEffect, useRef, useState } from 'react'
import { type UnifoldWindowProps } from 'web/components/checkout/unifold-window'
import { api } from 'web/lib/api/api'

const POLL_MS = 3000
// Money from some networks takes a while, so slow down but don't stop.
const SLOW_POLL_MS = 15_000
const SLOW_DOWN_AFTER_MS = 2 * 60_000

const UNAVAILABLE =
  'Crypto payments are not available right now. Please pay by card.'
const DID_NOT_LOAD =
  'The payment window did not load. Refresh the page and try again, or pay by card.'
const NOT_CANCELED = "We couldn't cancel this payment. Try again in a moment."

type Phase =
  | 'idle'
  // Setting an order up, or giving one up.
  | 'busy'
  | 'window'
  // The window is closed and the buyer may have paid: ask them.
  | 'asking'
  // The buyer or the payment window says it's paid, or the API has seen money.
  | 'waiting'

type OpenOrder = { orderId: string; clientSecret: string; offerId?: string }

// Nothing more to wait for. An order that staff are looking at can still be
// credited when the rest of its money comes.
const isSettled = (order: CryptoOrder | null) =>
  !!order && ['credited', 'canceled', 'failed'].includes(order.status)

const cancelOrder = (orderId: string) =>
  api('cancel-crypto-order', { orderId }).catch((e) => {
    // The order stays open. The recovery job gives it up later.
    console.error('Crypto order was not canceled:', e)
    return null
  })

// Money has arrived, or has at least been seen.
const hasMoney = (order: CryptoOrder | null) =>
  !!order && ['processing', 'credited', 'needs_review'].includes(order.status)

// One crypto purchase at a time, from the button press to the mana. Only our
// API says whether an order is paid. What the payment window reports is used
// for one thing: to never cancel an order the buyer may have paid.
export const useCryptoCheckout = (props: {
  // The order was credited or given up, or never started. Each can change the
  // buyer's offers.
  onOrderChange: () => void
}) => {
  const onOrderChange = useEvent(props.onOrderChange)

  const [phase, setPhase] = useState<Phase>('idle')
  const [offerId, setOfferId] = useState<string>()
  const [error, setError] = useState<string>()
  const [openOrder, setOpenOrder] = useState<OpenOrder>()
  const [order, setOrder] = useState<CryptoOrder | null>(null)
  // What had arrived when the payment window last reported a payment.
  const [receivedBefore, setReceivedBefore] = useState<number>()
  const [Window, setWindow] = useState<ComponentType<UnifoldWindowProps>>()
  // How far the buyer got with the open order. A ref, because the window can
  // report a payment and close in the same moment.
  const progress = useRef<{
    orderId: string
    step: 'nothing' | 'method' | 'payment'
  }>()
  const noteProgress = (orderId: string, step: 'method' | 'payment') => {
    // A wallet can answer after the buyer moved on to another order.
    if (progress.current?.orderId !== orderId) return
    if (progress.current.step !== 'payment')
      progress.current = { orderId, step }
    if (step === 'payment') {
      // That answers the question on screen.
      setPhase((phase) => (phase === 'asking' ? 'waiting' : phase))
    }
  }

  const isMounted = useRef(true)
  useEffect(() => {
    isMounted.current = true
    return () => {
      isMounted.current = false
      // Left with the window open and nothing chosen: free the offer.
      const { orderId, step } = progress.current ?? {}
      if (orderId && step === 'nothing') void cancelOrder(orderId)
    }
  }, [])

  const reset = () => {
    progress.current = undefined
    setOpenOrder(undefined)
    setOfferId(undefined)
    setOrder(null)
    setReceivedBefore(undefined)
    setError(undefined)
    setPhase('idle')
  }

  const start = async (purchase: APIParams<'create-crypto-order'>) => {
    if (phase !== 'idle') return
    reset()
    setPhase('busy')
    setOfferId('offerId' in purchase ? purchase.offerId : undefined)
    try {
      if (!process.env.NEXT_PUBLIC_UNIFOLD_KEY) {
        throw new APIError(503, UNAVAILABLE)
      }
      // The window comes first: an order the buyer can't pay would only hold
      // their offer.
      const loaded = await import(
        'web/components/checkout/unifold-window'
      ).catch((e) => {
        console.error('Payment window did not load:', e)
        throw new APIError(503, DID_NOT_LOAD)
      })
      if (!isMounted.current) return
      const created = await api('create-crypto-order', purchase)
      if (!isMounted.current) {
        // The buyer left before they saw the window.
        await cancelOrder(created.orderId)
        return
      }
      progress.current = { orderId: created.orderId, step: 'nothing' }
      setWindow(() => loaded.default)
      setOpenOrder(created)
      setPhase('window')
    } catch (e) {
      console.error('Crypto checkout did not start:', e)
      reset()
      setError(e instanceof APIError ? e.message : UNAVAILABLE)
      onOrderChange()
    }
  }

  const cancel = async () => {
    if (!openOrder) return
    const { orderId } = openOrder
    setPhase('busy')
    setError(undefined)
    const latest = await cancelOrder(orderId)
    if (!isMounted.current) return
    const step = progress.current?.step
    if (hasMoney(latest) || step === 'payment') {
      // Paid after all, maybe while this was canceling.
      noteProgress(orderId, 'payment')
      if (latest) setOrder(latest)
      setPhase('waiting')
    } else if (
      step === 'nothing' ||
      latest?.status === 'canceled' ||
      latest?.status === 'failed'
    ) {
      reset()
    } else {
      // Still open, and the buyer may have paid it, so don't lose sight of it.
      setError(NOT_CANCELED)
      setPhase('asking')
    }
    onOrderChange()
  }

  const onWindowClose = () => {
    const step = progress.current?.step
    if (step === 'payment') setPhase('waiting')
    else if (step === 'method') setPhase('asking')
    else cancel()
  }

  const orderId = openOrder?.orderId
  const shouldPoll = !!orderId && phase !== 'busy' && !isSettled(order)
  useEffect(() => {
    if (!shouldPoll || !orderId) return
    const startedAt = Date.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const poll = async () => {
      const latest = await api('get-crypto-order', { orderId }).catch(
        () => null
      )
      if (stopped) return
      if (latest) setOrder(latest)
      if (hasMoney(latest)) noteProgress(orderId, 'payment')
      if (isSettled(latest)) {
        onOrderChange()
        return
      }
      const isSlow = Date.now() - startedAt > SLOW_DOWN_AFTER_MS
      timer = setTimeout(poll, isSlow ? SLOW_POLL_MS : POLL_MS)
    }
    poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [shouldPoll, orderId, phase])

  const payment =
    orderId && phase !== 'idle' && phase !== 'busy' && phase !== 'window'
      ? {
          orderId,
          order,
          error,
          // Nothing has arrived and the buyer hasn't said whether they paid.
          isAsking: phase === 'asking' && !hasMoney(order),
          isReceived: !!order && order.receivedDollars > 0,
          // The buyer just paid, and our API hasn't seen that money yet.
          isMoreComing:
            receivedBefore !== undefined &&
            (order?.receivedDollars ?? 0) <= receivedBefore,
        }
      : undefined

  return {
    start,
    error,
    // The offer being bought, from the button press until the window closes.
    offerId: phase === 'busy' || phase === 'window' ? offerId : undefined,
    isBusy: phase === 'busy' || phase === 'window',
    // Shown in place of the crypto buttons while there may be a payment.
    payment,
    confirmSent: () => {
      if (openOrder) noteProgress(openOrder.orderId, 'payment')
      setError(undefined)
      setPhase('waiting')
    },
    reopenWindow: () => {
      setError(undefined)
      setPhase('window')
    },
    cancel,
    reset,
    paymentWindow:
      Window && openOrder && phase === 'window'
        ? {
            Window,
            props: {
              clientSecret: openOrder.clientSecret,
              onMethodPicked: () => noteProgress(openOrder.orderId, 'method'),
              onPaid: () => {
                if (progress.current?.orderId !== openOrder.orderId) return
                noteProgress(openOrder.orderId, 'payment')
                setReceivedBefore(order?.receivedDollars ?? 0)
              },
              onClose: onWindowClose,
            },
          }
        : undefined,
  }
}

export type CryptoPayment = NonNullable<
  ReturnType<typeof useCryptoCheckout>['payment']
>
