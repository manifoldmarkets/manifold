import { type Contract } from 'common/contract'
import { SetStateAction, useEffect, useMemo, useRef, useState } from 'react'
import { getContract, getContracts } from 'common/supabase/contracts'
import { getPublicContractIdsInTopics } from 'web/lib/supabase/contracts'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { difference, uniqBy } from 'lodash'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useIsPageVisible } from './use-page-visible'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
import { queryHandlers } from 'web/lib/supabase/batch-query-handlers'
import {
  ContractPatch,
  useContractUpdates,
} from 'client-common/hooks/use-contract-updates'
import { maxCachedAgeMs } from 'common/api/cache'
import { API } from 'common/api/schema'
import {
  createReplaceMark,
  createSharedReader,
  liveNow,
  markReplaced,
  readAfterChanges,
  replacedAt,
} from 'common/util/fresh-read'
import {
  MarketChanges,
  mergeMarketRead,
  noMarketChanges,
} from 'common/live-reads'
import {
  useCommittedRef,
  useRefreshAfterOwnTrade,
} from 'client-common/hooks/use-refresh-after-own-trade'
import { useEvent } from 'client-common/hooks/use-event'
import { useSafeLayoutEffect } from 'client-common/hooks/use-safe-layout-effect'
import { useLazyRef } from 'client-common/hooks/use-lazy-ref'

export const usePublicContracts = (
  contractIds: string[] | undefined,
  topicSlugs?: string[],
  ignoreSlugs?: string[]
) => {
  const [contracts, setContracts] = useState<Contract[] | undefined>()

  useEffectCheckEquality(() => {
    // Only query new ids
    const newIds = difference(
      contractIds ?? [],
      contracts?.map((c) => c.id) ?? []
    )
    if (newIds.length == 0) return
    if (topicSlugs) {
      getPublicContractIdsInTopics(newIds, topicSlugs, ignoreSlugs).then(
        (result) => {
          setContracts((old) => uniqBy([...result, ...(old ?? [])], 'id'))
        }
      )
    } else
      getContracts(db, newIds, 'id', true).then((result) => {
        setContracts((old) => uniqBy([...result, ...(old ?? [])], 'id'))
      })
  }, [contractIds, topicSlugs, ignoreSlugs])

  return contracts
}

export const useContracts = (
  contractIds: string[],
  pk: 'id' | 'slug' = 'id',
  initial: Contract[] = []
) => {
  const [contracts, setContracts] = useState(initial)

  useEffectCheckEquality(() => {
    if (contractIds) {
      getContracts(db, contractIds, pk).then((result) => {
        setContracts(result)
      })
    }
  }, [contractIds])

  return contracts
}

export const useContract = (contractId: string | undefined) => {
  const [contract, setContract] = useState<Contract | undefined | null>(
    undefined
  )

  useEffect(() => {
    if (contractId) {
      getContract(db, contractId).then((result) => {
        setContract(result)
      })
    }
  }, [contractId])

  return contract
}

export function useLiveAllNewContracts(limit: number) {
  const [contracts, setContracts] = useState<Contract[]>([])

  useEffect(() => {
    api('search-markets-full', { sort: 'newest', limit }).then((result) =>
      setContracts(result)
    )
  }, [])

  useApiSubscription({
    topics: ['global/new-contract'],
    onBroadcast: ({ data }) => {
      setContracts((old) => [data.contract as Contract, ...old])
    },
  })

  return contracts
}

export function useLiveContract<C extends Contract = Contract>(initial: C): C {
  return useLiveContractWithStatus(initial).contract
}

// How much older than its request a market read can be: the CDN and the
// browser cache its responses.
const MARKET_READ_MAX_AGE_MS = maxCachedAgeMs(API['markets-by-ids'].cache)

// Every live view of a market refreshes at the same moment after a trade on
// it: they share one read.
const readMarket = createSharedReader<Contract | undefined>()

export function useLiveContractWithStatus<C extends Contract = Contract>(
  initial: C
) {
  const isPageVisible = useIsPageVisible()
  // When the whole market shown was last replaced: by a page load, or by a
  // read after the user's own trade.
  const replaced = useLazyRef(() => createReplaceMark(liveNow()))
  // What set the market shown, and when, so a read after the user's own trade
  // can be placed against it field by field.
  const changes = useLazyRef<MarketChanges>(() => noMarketChanges(-Infinity))
  // States whose arrival is recorded: those this hook made (live updates and
  // merged reads), and page loads seen. Any other is a page load (or the first
  // state), which may be newer than a read in any field. A load is caught
  // as it arrives (batched loads), when it's rendered, or when a live update
  // is applied on top of it first.
  const known = useLazyRef(() => new WeakSet<object>())
  // A visit to the market the view starts from: each move to another market
  // and back is a new one.
  const visit = useMemo(() => ({}), [initial.id])
  const committedVisit = useCommittedRef(visit)
  // The market shown when nothing has loaded (e.g. the load found no
  // market): the one the view starts from, as last committed.
  const committedInitial = useCommittedRef(initial)
  // Markets a read after the user's own trade set whole (all its answers),
  // and those live updates made from one, with the visit the read landed
  // in: loaded during that visit, as a page load is, even if the page load
  // hasn't landed (e.g. its batch failed). Rendered again as each read is
  // placed, so one that changes nothing shows the market loaded too.
  const fromRead = useLazyRef(() => new WeakMap<object, object>())
  const [, setReadsPlaced] = useState(0)
  // ian: Batching is helpful on pages like /browse
  const [contract, setContract, hasLoaded] = useBatchedGetter<C>(
    queryHandlers,
    'markets',
    initial.id,
    initial,
    isPageVisible,
    undefined,
    // Marked as it arrives, before it's rendered: a read checked meanwhile
    // is taken again. Recorded as seen, so it isn't marked again, later,
    // when it's rendered.
    (loaded) => {
      if (loaded) known.current.add(loaded)
      markReplaced(replaced.current, liveNow())
    }
  )
  const noteLoad = (state: C | undefined) => {
    if (!state || known.current.has(state)) return
    known.current.add(state)
    markReplaced(replaced.current, liveNow())
  }
  // The market shown: also the one the view starts from, when nothing has
  // loaded (a new one from the parent counts as a page load).
  noteLoad(contract ?? initial)
  const setOurs = useEvent(
    (update: SetStateAction<C>, options?: { local?: boolean }) =>
      setContract((prev) => {
        noteLoad(prev)
        const next =
          typeof update === 'function'
            ? (update as (prev: C) => C)(prev)
            : update
        if (next) known.current.add(next)
        const readVisit = prev && fromRead.current.get(prev)
        if (next && readVisit) fromRead.current.set(next, readVisit)
        return next
      }, options)
  )
  // Not an event handler: live updates call it from their state updates,
  // with when the update arrived.
  const recordPatch = useLazyRef(() => (patch: ContractPatch, now: number) => {
    const { fields, answers, answerValues } = changes.current
    const setAnswerFields = (id: string, names: string[]) => {
      const answerFields = answers.get(id) ?? new Map<string, number>()
      names.forEach((name) => answerFields.set(name, now))
      answers.set(id, answerFields)
    }
    if ('fields' in patch) patch.fields.forEach((name) => fields.set(name, now))
    else
      patch.answers.forEach((answer) => {
        setAnswerFields(answer.id, answer.fields)
        answerValues?.set(answer.id, {
          ...answerValues.get(answer.id),
          ...answer.values,
        })
      })
  }).current
  useContractUpdates(initial, setOurs, recordPatch)

  // The market this view shows, as its state setter targets it: both change
  // in the same commit. Undefined once unmounted.
  const viewing = useRef<string>()
  // The market last committed, kept while unmounted (Strict Mode runs the
  // effect twice): only a switch to another market resets what's recorded.
  const lastViewed = useRef(initial.id)
  useSafeLayoutEffect(() => {
    viewing.current = initial.id
    if (lastViewed.current !== initial.id) {
      lastViewed.current = initial.id
      // Another market: what was recorded for the last one doesn't apply.
      // The state it restores counts as a page load.
      changes.current = noMarketChanges(-Infinity)
      known.current = new WeakSet<object>()
      markReplaced(replaced.current, liveNow())
    }
    return () => {
      viewing.current = undefined
    }
  }, [initial.id])

  // The newest read applied. Two refreshes can share one read (timers that
  // fire late, e.g. in a background tab): it's applied once.
  const lastApplied = useRef({ marketId: '', startedAt: -Infinity })

  // The trader's own trade shows even if its broadcasts never arrive.
  useRefreshAfterOwnTrade(
    initial.id,
    MARKET_READ_MAX_AGE_MS,
    async (notBefore, isCurrent) => {
      const marketId = initial.id
      // The market shown, by the view that asked: a read it made before
      // Suspense hid it, landing after it shows again, isn't taken (it reads
      // again as it shows).
      const isShown = () => isCurrent() && viewing.current === marketId
      const result = await readAfterChanges({
        notBefore,
        maxAgeMs: MARKET_READ_MAX_AGE_MS,
        read: (readNotBefore, cancelled) =>
          readMarket(
            marketId,
            readNotBefore,
            () =>
              api('markets-by-ids', { ids: [marketId] }).then(
                (contracts) => contracts[0]
              ),
            cancelled
          ),
        lastChange: () => replaced.current.time,
        // Not taken again for a market the view left.
        cancelled: () => !isShown(),
      })
      const read = result?.value
      // The view may have moved to another market while the read was in
      // flight: its setter would store this one under the other's key.
      if (!result || !read || !isShown()) return
      const applied = lastApplied.current
      if (
        applied.marketId === marketId &&
        result.startedAt <= applied.startedAt
      )
        return
      lastApplied.current = { marketId, startedAt: result.startedAt }
      const floor = result.startedAt - MARKET_READ_MAX_AGE_MS
      // What the read sets may be newer than another read's floor: that one
      // is taken again, like after a page load. Marked now, before the update
      // runs, so a read checked after this one lands sees it.
      const update = {}
      markReplaced(replaced.current, liveNow(), update)
      const readVisit = committedVisit.current
      // Only to what this view shows: it stores nothing. Another view may
      // have stored a newer market since this read started (e.g. its page
      // load); a later view starts from that, then loads.
      setOurs(
        (shown) => {
          // Nothing loaded (e.g. the load found no market): the market the
          // view starts from, as shown.
          const base = shown ?? committedInitial.current
          if (read.id !== base.id) return shown
          const merged = mergeMarketRead(base, read as C, floor, {
            ...changes.current,
            all: replacedAt(replaced.current, update),
          })
          if (!merged) return shown
          // Set whole by the read. Unchanged, it keeps its identity.
          fromRead.current.set(merged, readVisit)
          return merged
        },
        { local: true }
      )
      setReadsPlaced((count) => count + 1)
    }
  )
  return {
    contract: contract ?? initial,
    hasLoaded: hasLoaded || fromRead.current.get(contract ?? initial) === visit,
  }
}
