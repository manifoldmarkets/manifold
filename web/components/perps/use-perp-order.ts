import { useEffect, useRef, useState } from 'react'
import { PerpOrder } from 'common/perps/orders'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { setVisibleInterval } from 'web/lib/util/visible-interval'
import { toast } from 'react-hot-toast'
import { notifyOwnTrade } from 'client-common/lib/own-trades'

// The finished orders already told to the live views: the trade and close
// panels each run this hook, and each sees the order finish.
const notifiedOrders = new Set<string>()
const notifyOrderFinished = (contractId: string, orderId: string) => {
  if (notifiedOrders.has(orderId)) return
  notifiedOrders.add(orderId)
  // The oldest go first.
  if (notifiedOrders.size > 200)
    notifiedOrders.delete(notifiedOrders.values().next().value as string)
  notifyOwnTrade(contractId)
}

// Server persistence, rather than component refs, recovers pending orders on
// refresh and across tabs. The same hook disables both trade and close panels.
export const usePerpOrder = (contractId: string, onFilled?: () => void) => {
  const user = useUser()
  const [order, setOrder] = useState<PerpOrder | null>(null)
  const current = useRef<PerpOrder | null>(null)
  const revision = useRef(0)
  const seen = useRef<string | null>(null)
  const onFilledRef = useRef(onFilled)
  onFilledRef.current = onFilled
  useEffect(() => {
    setOrder(null)
    current.current = null
    revision.current++
    seen.current = null
    if (!user) return
    let disposed = false
    let loading = false
    const load = async () => {
      if (loading) return
      loading = true
      const startedRevision = revision.current
      // A pending order is followed by id until it finishes, so its outcome is
      // never missed. Otherwise the server answers with its newest order,
      // waiting ones first: a trade and a close can both be pending, and the
      // newer one finishing must not hide the other.
      const watching = seen.current
      let finished = false
      try {
        const { order: next } = await api(
          'get-perp-order',
          watching ? { contractId, orderId: watching } : { contractId },
          { cache: 'no-store' }
        )
        // A response started before submission must not clear the new pending
        // state. Nor may an older poll turn a completed order pending again,
        // or replace a newer order with an older one that is not waiting.
        if (disposed || startedRevision !== revision.current) return
        const previous = current.current
        if (
          previous &&
          (!next ||
            (next.createdTime < previous.createdTime &&
              next.status !== 'pending') ||
            (next.id === previous.id &&
              previous.status !== 'pending' &&
              next.status === 'pending'))
        )
          return
        current.current = next
        setOrder(next)
        if (next && next.status !== 'pending' && seen.current === next.id) {
          finished = true
          onFilledRef.current?.()
          // A finished order settles its reserve, moving the balance: read it
          // again, in case the broadcast is missed.
          notifyOrderFinished(contractId, next.id)
          if (next.status === 'filled')
            toast.success('Order filled at the next price', {
              id: 'perp-order-' + next.id,
            })
          else
            toast.error(next.error ?? 'Order did not execute', {
              id: 'perp-order-' + next.id,
            })
        }
        seen.current = next?.status === 'pending' ? next.id : null
      } catch {
        /* Poll again after transient network failure. */
      } finally {
        loading = false
      }
      // Another of the user's orders may still be waiting behind this one.
      if (finished && !disposed) void load()
    }
    void load()
    // An order that finishes while the tab is hidden is reported on return.
    const stop = setVisibleInterval(load, 2000)
    return () => {
      disposed = true
      stop()
    }
  }, [contractId, user?.id])
  return {
    order,
    pending: order?.status === 'pending',
    // Optional: an API still on immediate execution answers without `order`.
    acceptOrder: (next: PerpOrder | undefined) => {
      if (!next) return
      revision.current++
      current.current = next
      seen.current = next.id
      setOrder(next)
    },
  }
}
