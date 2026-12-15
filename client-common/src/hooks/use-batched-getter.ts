import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { useEffect, useState } from 'react'
import { Contract } from 'common/contract'
import { Reaction } from 'common/reaction'
import { DisplayUser } from 'common/api/user-types'
import { debounce } from 'lodash'

type BatchCallback = (data: any) => void

export const pendingRequests: {
  queryType: string
  ids: Set<string>
  userId?: string
  // Ids that useBatchedGetter added: only those take pendingCallbacks.
  getterIds?: Set<string>
  // Callbacks that take only this batch's answer, by id (subscribeToBatch).
  ownCallbacks?: Map<string, BatchCallback[]>
}[] = []

export const pendingCallbacks: Map<string, ((data: any) => void)[]> = new Map()

type FilterCallback<T> = (data: T[], id: string) => T | undefined

export const executeBatchQuery = debounce(async (handlers: QueryHandlers) => {
  const requestsToProcess = pendingRequests.splice(0, pendingRequests.length)
  const key = (queryType: string, id: string) => `${queryType}-${id}`

  const batchPromises = requestsToProcess.map(
    async ({ queryType, ids, userId, getterIds, ownCallbacks }) => {
      if (!ids.size) return

      try {
        const handler = handlers[queryType as keyof QueryHandlers]
        if (!handler) {
          console.error(`No handler found for query type: ${queryType}`)
          return
        }

        const data = await handler({ ids, userId })

        ids.forEach((id) => {
          // useBatchedGetter's callbacks wait under the id, not the batch.
          const forGetters = !!getterIds?.has(id)
          const getters = forGetters
            ? pendingCallbacks.get(key(queryType, id)) || []
            : []
          if (forGetters) pendingCallbacks.delete(key(queryType, id))
          const callbacks = [...getters, ...(ownCallbacks?.get(id) ?? [])]
          const filteredData = filtersByQueryType[queryType](data, id)
          callbacks.forEach((callback) => callback(filteredData))
        })
      } catch (error) {
        console.error(`Error fetching batch data for ${queryType}:`, error)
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

const marketsFilter = (data: Contract[], id: string) =>
  data.find((item) => item.id === id)

export const filtersByQueryType: Record<string, FilterCallback<any>> = {
  markets: marketsFilter,
  'markets-fresh': marketsFilter,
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

const MAX_BATCH_SIZE = 38

// The batch that the next request of this type joins.
const nextBatch = (queryType: string, userId?: string) => {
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
  return currentBatch
}

// Adds `id` to the next batch query of its type and calls `onLoad` with that
// batch's answer only, never with an earlier request's that is still in
// flight. Returns a function that stops waiting for it.
export const subscribeToBatch = <T>(
  handlers: QueryHandlers,
  queryType: string,
  id: string,
  onLoad: (data: T) => void,
  userId?: string
) => {
  const batch = nextBatch(queryType, userId)
  batch.ids.add(id)
  // Each subscription gets its own callback, so stopping one never stops
  // another, even with the same onLoad, or once the answer is on its way.
  let active = true
  const callback: BatchCallback = (data) => {
    if (active) onLoad(data)
  }
  const callbacks = (batch.ownCallbacks ??= new Map<string, BatchCallback[]>())
  callbacks.set(id, [...(callbacks.get(id) ?? []), callback])

  executeBatchQuery(handlers)

  return () => {
    active = false
    const waiting = callbacks.get(id)?.filter((other) => other !== callback)
    if (waiting?.length) callbacks.set(id, waiting)
    else callbacks.delete(id)
  }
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
  userId?: string
) => {
  const key = `${queryType}-${id}`
  const [state, setState] = usePersistentInMemoryState<T>(initialValue, key)
  const [loadedKey, setLoadedKey] = useState<string>()

  useEffect(() => {
    if (!enabled) return

    const currentBatch = nextBatch(queryType, userId)
    currentBatch.ids.add(id)
    currentBatch.getterIds ??= new Set()
    currentBatch.getterIds.add(id)

    if (!pendingCallbacks.has(key)) {
      pendingCallbacks.set(key, [])
    }
    // Live updates can change state before the batch query finishes. Keep
    // successful loading separate from those updates and from cached state.
    const onLoad = (data: T) => {
      setState(data)
      setLoadedKey(data == null ? undefined : key)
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
