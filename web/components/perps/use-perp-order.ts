import { useEffect, useRef, useState } from 'react'
import { PerpOrder } from 'common/perps/orders'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { setVisibleInterval } from 'web/lib/util/visible-interval'
import { toast } from 'react-hot-toast'

// A waiting order is followed closely. Otherwise the poll only looks for one
// placed in another tab or on another device, as often as for new positions.
const PENDING_POLL_MS = 2000
const IDLE_POLL_MS = 15_000

// Every panel on the page follows an order placed in one of them at once.
const followers = new Set<(order: PerpOrder) => void>()

// Finished orders already told to the user, by any panel.
const reported = new Set<string>()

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
  const accept = (next: PerpOrder) => {
    revision.current++
    current.current = next
    seen.current = next.id
    setOrder(next)
  }
  useEffect(() => {
    setOrder(null)
    current.current = null
    revision.current++
    seen.current = null
    if (!user) return
    let disposed = false
    let loading = false
    let lookedAt = -Infinity
    // The newest order there was when none was waiting, by the server's clock:
    // any later one is new. A waiting order hides whether a newer one had
    // already finished before the page was opened, so until then: not known.
    let newestAt = Infinity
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
        // A new order can also come and go between two slow looks. After a
        // longer gap, hidden or offline, it may be hours old: don't report it.
        if (Date.now() - lookedAt >= 2 * IDLE_POLL_MS) newestAt = Infinity
        lookedAt = Date.now()
        const missed =
          next && next.createdTime > newestAt && !reported.has(next.id)
        if (!watching && next?.status !== 'pending')
          newestAt = next?.createdTime ?? 0
        current.current = next
        setOrder(next)
        if (
          next &&
          next.status !== 'pending' &&
          (seen.current === next.id || missed)
        ) {
          finished = true
          reported.add(next.id)
          onFilledRef.current?.()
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
    const stopIdle = setVisibleInterval(load, IDLE_POLL_MS)
    const stopPending = setVisibleInterval(() => {
      if (seen.current) void load()
    }, PENDING_POLL_MS)
    // A panel already following an order goes on to its outcome first.
    const follow = (next: PerpOrder) => {
      if (next.contractId === contractId && !seen.current) accept(next)
    }
    followers.add(follow)
    return () => {
      disposed = true
      stopIdle()
      stopPending()
      followers.delete(follow)
    }
  }, [contractId, user?.id])
  return {
    order,
    pending: order?.status === 'pending',
    // Optional: an API still on immediate execution answers without `order`.
    acceptOrder: (next: PerpOrder | undefined) => {
      if (!next) return
      accept(next)
      followers.forEach((follow) => follow(next))
    },
  }
}
