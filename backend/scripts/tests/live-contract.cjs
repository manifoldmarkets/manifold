const React = require('react')
const lodash = require('lodash')
const { load } = require('./load-ts.cjs')

const json = load('common/src/util/json.ts', {})
const useEvent = load('client-common/src/hooks/use-event.ts', {
  react: React,
  'client-common/hooks/use-safe-layout-effect': {
    useSafeLayoutEffect: React.useLayoutEffect,
  },
})

// Control when the batch and broadcasts land, keeping the real update hooks.
function liveContracts(
  persisted,
  contracts = { isMultiCpmmMechanism: () => false },
  // The caller's clock, so its times compare with the hook's.
  globals = {},
  { isPageVisible = () => true, getContract } = {}
) {
  const listeners = new Set()
  const subscription = {
    useApiSubscription: (options) => {
      React.useEffect(() => {
        if (options.enabled === false) return
        listeners.add(options)
        return () => listeners.delete(options)
      }, [options])
    },
  }
  const updates = load('client-common/src/hooks/use-contract-updates.ts', {
    './use-api-subscription': subscription,
    'common/contract': contracts,
    lodash,
  })
  const memory = load(
    'client-common/src/hooks/use-persistent-in-memory-state.ts',
    {
      react: React,
      'common/util/json': json,
      'client-common/hooks/use-event': useEvent,
    }
  )
  const batch = load('client-common/src/hooks/use-batched-getter.ts', {
    react: React,
    lodash,
    'client-common/hooks/use-persistent-in-memory-state': {
      usePersistentInMemoryState: (initial, key) =>
        memory.usePersistentInMemoryState(
          key === `markets-${persisted?.id}` ? persisted : initial,
          key
        ),
    },
  })
  const send = (topic, data) =>
    listeners.forEach(({ topics, onBroadcast }) => {
      if (topics.includes(topic)) onBroadcast({ data })
    })
  // The hook's own batch subscriptions now, by market id, and every query
  // type it asked for.
  const waiting = new Map()
  const queryTypes = []
  const hookBatch = {
    ...batch,
    subscribeToBatch: (handlers, queryType, id, onLoad, userId) => {
      queryTypes.push(queryType)
      waiting.set(id, [...(waiting.get(id) ?? []), onLoad])
      const stop = batch.subscribeToBatch(
        handlers,
        queryType,
        id,
        onLoad,
        userId
      )
      return () => {
        waiting.set(
          id,
          waiting.get(id).filter((callback) => callback !== onLoad)
        )
        stop()
      }
    },
  }
  let resolve
  const promise = new Promise((res) => (resolve = res))
  const hooks = load(
    'web/hooks/use-contract.ts',
    {
      react: React,
      lodash,
      'common/supabase/contracts': { getContract },
      'web/lib/supabase/contracts': {},
      './use-effect-check-equality': {},
      'client-common/hooks/use-api-subscription': subscription,
      './use-page-visible': { useIsPageVisible: () => isPageVisible() },
      'web/lib/api/api': {},
      'web/lib/supabase/db': {},
      'client-common/hooks/use-batched-getter': hookBatch,
      'client-common/hooks/use-persistent-in-memory-state': memory,
      'web/lib/supabase/batch-query-handlers': {
        queryHandlers: {
          markets: () => promise,
          'markets-fresh': () => promise,
        },
      },
      'client-common/hooks/use-contract-updates': updates,
    },
    { performance, ...globals }
  )
  return {
    hooks,
    memory,
    receive: (...rows) =>
      React.act(async () => {
        resolve(rows)
        await batch.executeBatchQuery.flush()
      }),
    broadcast: (topic, data) => React.act(async () => send(topic, data)),
    // A fetch result and then broadcasts, all before React renders again.
    receiveThenBroadcast: (rows, broadcasts) =>
      React.act(async () => {
        resolve(rows)
        await batch.executeBatchQuery.flush()
        broadcasts.forEach(([topic, data]) => send(topic, data))
      }),
    queryTypes,
    // The hook's callbacks waiting for a market's row now, to call later.
    waitingFor: (id) =>
      (waiting.get(id) ?? []).map(
        (onLoad) => (row) => React.act(async () => onLoad(row))
      ),
    // The callbacks subscribed to a topic now, to call after they're replaced.
    subscribers: (topic) =>
      [...listeners]
        .filter(({ topics }) => topics.includes(topic))
        .map(
          ({ onBroadcast }) =>
            (data) =>
              React.act(async () => onBroadcast({ data }))
        ),
  }
}

module.exports = { liveContracts }
