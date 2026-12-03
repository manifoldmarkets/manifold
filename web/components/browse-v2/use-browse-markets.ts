import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { useEvent } from 'client-common/hooks/use-event'
import { APIParams } from 'common/api/schema'
import { MAX_MARKET_SEARCH_OFFSET } from 'common/api/market-search-types'
import { Contract } from 'common/contract'
import { uniqBy } from 'lodash'
import { useEffect, useRef, useState } from 'react'

import { useRouter } from 'next/router'
import {
  discoveryParams,
  DiscoverySearchSession,
  searchDiscoveryMarkets,
} from 'web/lib/api/discovery-markets'

export type BrowseMarketsQuery = Omit<
  APIParams<'search-markets-full'>,
  'offset' | 'limit'
>

type State = {
  key?: string
  contracts: Contract[]
  // Rows the server has returned so far, before de-duplication.
  offset: number
  hasMore: boolean
  loading: boolean
  error?: string
}

// Offset-paged market search. A new query replaces the list; responses to an
// older query are dropped so fast lens/topic switches can't interleave.
export function useBrowseMarkets(
  query: BrowseMarketsQuery | undefined,
  pageSize: number,
  // Changing this refetches the same query (e.g. after following a topic).
  refreshKey: string | number = 0
) {
  const { pathname } = useRouter()
  const surface = isSportsBdlEnabled()
    ? pathname === '/home'
      ? 'home'
      : 'new'
    : undefined
  const key = query
    ? `${surface ? surface + '|' : ''}${JSON.stringify(query)}|${refreshKey}`
    : undefined
  const compatibility = useRef<DiscoverySearchSession>({})
  const pending = useRef<AbortController>()
  const [state, setState] = useState<State>({
    contracts: [],
    offset: 0,
    hasMore: true,
    loading: false,
  })
  const requestRef = useRef(0)

  const fetchPage = useEvent(async (fresh: boolean) => {
    if (!query || !key) return false
    const requestId = ++requestRef.current
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    if (fresh) compatibility.current = {}
    const last = state.contracts[state.contracts.length - 1]
    // New uses a time cursor, as the classic page does: offsets shift as
    // markets are created while the page is open.
    const useCursor = !fresh && query.sort === 'newest' && !!last
    const offset = fresh || useCursor ? 0 : state.offset
    setState((s) =>
      fresh
        ? { key, contracts: [], offset: 0, hasMore: true, loading: true }
        : { ...s, loading: true, error: undefined }
    )
    try {
      const previous = fresh ? [] : state.contracts
      const params = discoveryParams(
        {
          ...query,
          offset,
          ...(useCursor ? { beforeTime: last.createdTime } : {}),
          limit: pageSize,
        },
        surface,
        previous
      )
      const page = await searchDiscoveryMarkets(
        params,
        previous,
        compatibility.current,
        { signal: controller.signal }
      )
      if (requestId !== requestRef.current) return false
      const contracts = uniqBy([...previous, ...page], 'id')
      // The API refuses offsets past MAX_MARKET_SEARCH_OFFSET, so the feed
      // ends there rather than failing on every retry. New's time cursor
      // doesn't use an offset, and with an older API the discovery helper
      // pages on its own and keeps its requests within the limit.
      const pastOffsetLimit =
        query.sort !== 'newest' &&
        !compatibility.current.legacy &&
        offset + page.length > MAX_MARKET_SEARCH_OFFSET
      // A full page that adds nothing new would repeat forever; stop.
      const hasMore =
        page.length >= pageSize &&
        contracts.length > previous.length &&
        !pastOffsetLimit
      setState({
        key,
        contracts,
        offset: offset + page.length,
        hasMore,
        loading: false,
      })
      return hasMore
    } catch (error) {
      if (requestId !== requestRef.current) return false
      setState((s) => ({
        ...s,
        loading: false,
        hasMore: false,
        error: error instanceof Error ? error.message : String(error),
      }))
      return false
    }
  })

  useEffect(() => {
    if (key) fetchPage(true)
    return () => {
      pending.current?.abort()
      requestRef.current++
    }
  }, [key])

  const loadMore = useEvent(async () => {
    if (state.loading || !state.hasMore || state.key !== key) return false
    return fetchPage(false)
  })

  const retry = useEvent(async () => {
    if (state.loading || state.key !== key || !state.error) return false
    // Keep the successful pages and retry the failed offset/time cursor.
    return fetchPage(state.contracts.length === 0)
  })

  const current = state.key === key
  const firstPageLoading =
    !current || (state.loading && state.contracts.length === 0)
  return {
    contracts: firstPageLoading ? undefined : state.contracts,
    loading: state.loading,
    hasMore: current && state.hasMore,
    error: current ? state.error : undefined,
    loadMore,
    retry,
  }
}
