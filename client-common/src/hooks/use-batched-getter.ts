import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { useEffect, useRef, useState } from 'react'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import { Contract } from 'common/contract'
import { Reaction } from 'common/reaction'
import { DisplayUser } from 'common/api/user-types'
import { debounce, sortBy } from 'lodash'

export const pendingRequests: {
  queryType: string
  ids: Set<string>
  userId?: string
  // A failed batch sent again, for the ids whose callbacks waited for it:
  // the tries made of them before. No other ids join it.
  retry?: { tries: number }
}[] = []
// A failed batch is sent again, a second later, for the ids whose callbacks
// it would answer are still waiting: up to this many tries in all.
const MAX_BATCH_TRIES = 3

// Each callback with when it was registered (a count): a batch answers only
// the callbacks registered before it was sent. One registered later (e.g. by
// a view mounted since) waits for its own batch, sent after it: the earlier
// batch's data can be older than the view needs.
let registered = 0
export const pendingCallbacks: Map<
  string,
  { registered: number; callback: (data: any) => void }[]
> = new Map()
// Where a callback waits: by the user too (a user's own data, e.g. whether
// they hold a position), so one user's batch never answers another's view.
const callbackKey = (queryType: string, id: string, userId?: string) =>
  userId === undefined ? `${queryType}-${id}` : `${queryType}-${id}-${userId}`

type FilterCallback<T> = (data: T[], id: string) => T | undefined

export const executeBatchQuery = debounce(async (handlers: QueryHandlers) => {
  // Retries with the most tries left first: an id two retries would load
  // goes with the one that can still be sent again, for both.
  const requestsToProcess = sortBy(
    pendingRequests.splice(0, pendingRequests.length),
    (request) => request.retry?.tries ?? 0
  )
  const sent = registered
  // Whether an ordinary batch sent now loads an id: it answers the callbacks
  // a retry of it would.
  const sentAnyway = (queryType: string, id: string, userId?: string) =>
    requestsToProcess.some(
      (request) =>
        !request.retry &&
        request.queryType === queryType &&
        request.userId === userId &&
        request.ids.has(id)
    )
  // The ids each retry sent now loads, by query type and user: another
  // retry with it leaves them out.
  const retried = new Map<string, Set<string>>()

  const batchPromises = requestsToProcess.map(
    async ({ queryType, ids: requested, userId, retry }) => {
      const tries = retry?.tries ?? 0
      const key = (id: string) => callbackKey(queryType, id, userId)
      // The ids whose callbacks this batch would answer are still waiting.
      const waitedFor = (id: string) =>
        !!pendingCallbacks.get(key(id))?.some((c) => c.registered <= sent)
      // A retry goes only for the ids still waited for as it's sent, and not
      // loaded by an ordinary batch or another retry sent with it.
      const retriedIds =
        retried.get(`${queryType}\n${userId ?? ''}`) ?? new Set<string>()
      retried.set(`${queryType}\n${userId ?? ''}`, retriedIds)
      const ids = retry
        ? new Set(
            Array.from(requested).filter(
              (id) =>
                waitedFor(id) &&
                !sentAnyway(queryType, id, userId) &&
                !retriedIds.has(id)
            )
          )
        : requested
      if (retry) ids.forEach((id) => retriedIds.add(id))
      if (!ids.size) return

      try {
        const handler = handlers[queryType as keyof QueryHandlers]
        if (!handler) {
          console.error(`No handler found for query type: ${queryType}`)
          return
        }

        const data = await handler({ ids, userId })

        ids.forEach((id) => {
          const callbacks = pendingCallbacks.get(key(id)) || []
          const answered = callbacks.filter((c) => c.registered <= sent)
          const waiting = callbacks.filter((c) => c.registered > sent)
          if (waiting.length) pendingCallbacks.set(key(id), waiting)
          else pendingCallbacks.delete(key(id))
          const filteredData = filtersByQueryType[queryType](data, id)
          answered.forEach(({ callback }) => callback(filteredData))
        })
      } catch (error) {
        console.error(`Error fetching batch data for ${queryType}:`, error)
        // Its callbacks wait for a batch sent after they were registered: an
        // earlier one still out doesn't answer them. Sent again for those
        // still waiting when it goes.
        if (tries + 1 < MAX_BATCH_TRIES && Array.from(ids).some(waitedFor))
          setTimeout(() => {
            const waiting = new Set(Array.from(ids).filter(waitedFor))
            if (!waiting.size) return
            pendingRequests.push({
              queryType,
              ids: waiting,
              userId,
              retry: { tries: tries + 1 },
            })
            executeBatchQuery(handlers)
          }, 1000)
      }
    }
  )

  await Promise.allSettled(batchPromises)

  // If there are new pending requests, trigger another batch
  if (pendingRequests.length > 0) {
    executeBatchQuery(handlers)
  }
}, 10)

const reactionsFilter = (data: Reaction[], id: string) =>
  data.filter((item) => item.content_id === id)

export const filtersByQueryType: Record<string, FilterCallback<any>> = {
  markets: (data: Contract[], id: string) =>
    data.find((item) => item.id === id),
  'comment-reactions': reactionsFilter,
  'post-reactions': reactionsFilter,
  'contract-reactions': reactionsFilter,
  'post-comment-likes': reactionsFilter,
  'contract-metrics': (data: string[], id: string) => data.includes(id),
  user: (data: DisplayUser[], id: string) =>
    data.find((item) => item.id === id),
  users: (data: DisplayUser[], id: string) =>
    id.split(',').map((userId) => data.find((u) => u.id === userId) ?? null),
}

export type BatchQueryParams = { ids: Set<string>; userId?: string }
export type QueryHandler<T> = (params: BatchQueryParams) => Promise<T>
export type QueryHandlers = {
  [queryType: string]: QueryHandler<
    Contract[] | Reaction[] | string[] | DisplayUser[]
  >
}

export const useBatchedGetter = <T>(
  handlers: QueryHandlers,
  queryType:
    | 'markets'
    | 'comment-reactions'
    | 'contract-reactions'
    | 'post-reactions'
    | 'contract-metrics'
    | 'post-comment-likes'
    | 'user'
    | 'users',
  id: string,
  initialValue: T,
  enabled = true,
  userId?: string,
  // Called with a load as it arrives, before it's rendered.
  onLoaded?: (data: T) => void
) => {
  // By the user too: a user's own data is never shown for another.
  const key = callbackKey(queryType, id, userId)
  const [state, setState] = usePersistentInMemoryState<T>(initialValue, key)
  const [loadedKey, setLoadedKey] = useState<string>()
  const latestOnLoaded = useRef(onLoaded)
  latestOnLoaded.current = onLoaded
  // The key the view shows, as committed: its setter stores under it. A load
  // for a key it has left can land before the effect below is cleaned up.
  // Kept while Suspense hides the view: a load landing then is still its own.
  const committedKey = useRef<string>()
  useSafeLayoutEffect(() => {
    committedKey.current = key
  }, [key])

  const MAX_BATCH_SIZE = 38

  useEffect(() => {
    if (!enabled) return

    // Find the latest batch for this query type and user (not a retry)
    let currentBatch = pendingRequests.findLast(
      (batch) =>
        batch.queryType === queryType && batch.userId === userId && !batch.retry
    )

    // Create new batch if needed
    if (!currentBatch || currentBatch.ids.size >= MAX_BATCH_SIZE) {
      currentBatch = {
        queryType,
        ids: new Set(),
        userId,
      }
      pendingRequests.push(currentBatch)
    }

    currentBatch.ids.add(id)

    if (!pendingCallbacks.has(key)) {
      pendingCallbacks.set(key, [])
    }
    // Live updates can change state before the batch query finishes. Keep
    // successful loading separate from those updates and from cached state.
    const onLoad = {
      registered: ++registered,
      callback: (data: T) => {
        // For a key the view has left: the setter would store it under the key
        // shown now.
        if (committedKey.current !== key) return
        latestOnLoaded.current?.(data)
        setState(data)
        setLoadedKey(data == null ? undefined : key)
      },
    }
    pendingCallbacks.get(key)!.push(onLoad)

    executeBatchQuery(handlers)

    return () => {
      const callbacks = pendingCallbacks.get(key)
      if (callbacks) {
        const index = callbacks.indexOf(onLoad)
        if (index > -1) {
          callbacks.splice(index, 1)
        }
        if (callbacks.length === 0) {
          pendingCallbacks.delete(key)
        }
      }
    }
  }, [queryType, id, enabled, userId])

  return [state, setState, loadedKey === key] as const
}
