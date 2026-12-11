import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { useEffect, useRef, useState } from 'react'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import { Contract } from 'common/contract'
import { Reaction } from 'common/reaction'
import { DisplayUser } from 'common/api/user-types'
import { debounce } from 'lodash'

export const pendingRequests: {
  queryType: string
  ids: Set<string>
  userId?: string
  // Tries made of these ids before (a batch that failed).
  tries?: number
}[] = []
// A failed batch is sent again, a second later, while callbacks it would
// answer are waiting: up to this many tries in all.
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

type FilterCallback<T> = (data: T[], id: string) => T | undefined

export const executeBatchQuery = debounce(async (handlers: QueryHandlers) => {
  const requestsToProcess = pendingRequests.splice(0, pendingRequests.length)
  const sent = registered
  const key = (queryType: string, id: string) => `${queryType}-${id}`

  const batchPromises = requestsToProcess.map(
    async ({ queryType, ids, userId, tries = 0 }) => {
      if (!ids.size) return

      try {
        const handler = handlers[queryType as keyof QueryHandlers]
        if (!handler) {
          console.error(`No handler found for query type: ${queryType}`)
          return
        }

        const data = await handler({ ids, userId })

        ids.forEach((id) => {
          const callbacks = pendingCallbacks.get(key(queryType, id)) || []
          const answered = callbacks.filter((c) => c.registered <= sent)
          const waiting = callbacks.filter((c) => c.registered > sent)
          if (waiting.length) pendingCallbacks.set(key(queryType, id), waiting)
          else pendingCallbacks.delete(key(queryType, id))
          const filteredData = filtersByQueryType[queryType](data, id)
          answered.forEach(({ callback }) => callback(filteredData))
        })
      } catch (error) {
        console.error(`Error fetching batch data for ${queryType}:`, error)
        // Its callbacks wait for a batch sent after they were registered: an
        // earlier one still out doesn't answer them.
        const waiting = Array.from(ids).some((id) =>
          pendingCallbacks
            .get(key(queryType, id))
            ?.some((callback) => callback.registered <= sent)
        )
        if (waiting && tries + 1 < MAX_BATCH_TRIES)
          setTimeout(() => {
            pendingRequests.push({ queryType, ids, userId, tries: tries + 1 })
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
  const key = `${queryType}-${id}`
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

    // Find the latest batch for this query type
    let currentBatch = pendingRequests.findLast(
      (batch) => batch.queryType === queryType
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
