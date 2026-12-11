// Mounts the position hook (web/hooks/use-saved-contract-metrics.ts) the way
// a market page does, with its database read, live updates and the signed-in
// user faked; and checks how full reads of the user are ordered
// (client-common/src/hooks/use-websocket-user.ts).
// Run: node --test backend/scripts/tests/own-trade-hooks.test.cjs
const assert = require('node:assert/strict')
const { test, afterEach } = require('node:test')
const { JSDOM } = require('./runtime/node_modules/jsdom')
const React = require('react')
const lodash = require('lodash')
const { createRoot } = require('react-dom/client')
const { load } = require('./load-ts.cjs')
const { act } = React
const dom = new JSDOM('<body></body>', { url: 'https://manifold.markets/' })
global.window = dom.window
global.document = dom.window.document
global.IS_REACT_ACT_ENVIRONMENT = true
// What the loaded modules may use that a bare vm context lacks.
const globals = { setTimeout, clearTimeout, console }

const useEvent = load('client-common/src/hooks/use-event.ts', {
  react: React,
  'client-common/hooks/use-safe-layout-effect': {
    useSafeLayoutEffect: React.useLayoutEffect,
  },
})
const json = load('common/src/util/json.ts', {})
// Shared by every view, as the browser's is.
const storage = new Map()
const safeLocalStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
}
const persistent = load('web/hooks/use-persistent-local-state.ts', {
  react: React,
  'common/util/json': json,
  'web/lib/util/local': { safeLocalStorage },
  'client-common/hooks/use-persistent-in-memory-state': {
    isFunction: (v) => typeof v === 'function',
  },
  'client-common/hooks/use-event': useEvent,
  'web/hooks/use-is-client': { useIsClient: () => true },
})
const contractMetric = load('common/src/contract-metric.ts', {
  lodash,
})
const freshRead = load('common/src/util/fresh-read.ts', {}, globals)
const ownTrades = load('client-common/src/lib/own-trades.ts', {})
const schedule = load('common/src/util/own-trade-schedule.ts', {}, globals)
const refreshAfterOwnTrade = load(
  'client-common/src/hooks/use-refresh-after-own-trade.ts',
  {
    react: React,
    'common/util/own-trade-schedule': schedule,
    './use-event': useEvent,
    './use-safe-layout-effect': { useSafeLayoutEffect: React.useLayoutEffect },
    '../lib/own-trades': ownTrades,
  },
  globals
)

// The database read: each call waits for the test to answer it.
const reads = []
const fakeDb = {
  from: () => {
    const query = {
      select: () => query,
      eq: () => query,
      then: (resolve, reject) =>
        new Promise((res) => reads.push(res)).then(resolve, reject),
    }
    return query
  },
}
// Answers every read out.
const answerRead = async (rows) => {
  await act(async () => {
    reads.splice(0).forEach((resolve) => resolve({ data: rows, error: null }))
  })
}
// Answers the read made index-th of those still out, oldest first: each view
// reads alone, and what it gets depends on when it read.
const answerReadAt = async (index, rows) => {
  await act(async () => {
    const [resolve] = reads.splice(index, 1)
    resolve({ data: rows, error: null })
  })
}

// Live updates, by topic.
const subscriptions = new Map()
const useApiSubscription = ({ topics, onBroadcast, enabled = true }) => {
  if (enabled) topics.forEach((topic) => subscriptions.set(topic, onBroadcast))
}

// Valuing rows, by the real function's rules that matter here: a market with
// no rows is left out of the result, and a multiple choice market gets a
// summary row (answerId null) built from its answer rows.
const calculateUpdatedMetricsForContracts = (list) => {
  const metricsByContract = {}
  for (const { contract, metrics } of list) {
    if (metrics.length === 0) continue
    const answers = metrics.filter((m) => m.answerId !== null)
    metricsByContract[contract.id] = [
      ...answers,
      {
        userId: metrics[0].userId,
        contractId: contract.id,
        answerId: null,
        payout: lodash.sumBy(answers, 'payout'),
      },
    ]
  }
  return { metricsByContract }
}

const { useAllSavedContractMetrics } = load(
  'web/hooks/use-saved-contract-metrics.ts',
  {
    react: React,
    lodash,
    'common/contract-metric': contractMetric,
    'common/supabase/contract-metrics': { getTopContractMetrics: () => [] },
    'web/lib/supabase/db': { db: fakeDb },
    './use-persistent-local-state': persistent,
    'client-common/hooks/use-event': useEvent,
    'client-common/hooks/use-api-subscription': { useApiSubscription },
    'common/calculate-metrics': { calculateUpdatedMetricsForContracts },
    './use-user': { useUser: () => ({ id: 'u1' }) },
    'client-common/hooks/use-batched-getter': {
      useBatchedGetter: () => [undefined, () => {}],
    },
    'web/lib/supabase/batch-query-handlers': { queryHandlers: {} },
    'client-common/hooks/use-refresh-after-own-trade': refreshAfterOwnTrade,
    'common/util/fresh-read': freshRead,
    'client-common/lib/own-trades': ownTrades,
  },
  globals
)

const market = (probA = 0.5) => ({
  id: 'm1',
  mechanism: 'cpmm-multi-2',
  answers: [
    { id: 'a1', prob: probA },
    { id: 'a2', prob: 1 - probA },
  ],
})
const metric = (answerId, payout) => ({
  userId: 'u1',
  contractId: 'm1',
  answerId,
  payout,
})
const row = (m) => ({
  data: m,
  loan: 0,
  margin_loan: 0,
  user_id: m.userId,
  contract_id: m.contractId,
  answer_id: m.answerId,
})

const mounted = []
async function mount(props) {
  const element = document.createElement('div')
  document.body.appendChild(element)
  // A crash in an effect unmounts the root; it's reported here.
  const errors = []
  const root = createRoot(element, {
    onUncaughtError: (error) => errors.push(error),
  })
  mounted.push(root)
  const view = { value: undefined, props, errors }
  function Probe() {
    view.value = useAllSavedContractMetrics(
      view.props.contract,
      view.props.answerId
    )
    return null
  }
  const render = async () => {
    try {
      await act(async () => root.render(React.createElement(Probe)))
    } catch (error) {
      errors.push(error)
    }
  }
  await render()
  view.rerender = async (next) => {
    view.props = { ...view.props, ...next }
    await render()
  }
  return view
}

afterEach(async () => {
  await act(async () => mounted.splice(0).forEach((root) => root.unmount()))
  storage.clear()
  reads.splice(0)
  subscriptions.clear()
})

test('an answer view mounts signed in with no stored rows', async () => {
  const view = await mount({ contract: market(), answerId: 'a1' })
  assert.deepEqual(view.errors, [])
  await answerRead([])
  assert.deepEqual(view.errors, [])
  // Another answer's price moves: the rows are valued again.
  await view.rerender({ contract: market(0.6) })
  assert.deepEqual(view.errors, [])
})

test("an answer view shows only its answer's row", async () => {
  const view = await mount({ contract: market(), answerId: 'a1' })
  await answerRead([row(metric('a1', 10)), row(metric('a2', 5))])
  assert.deepEqual(
    view.value.map((m) => [m.answerId, m.payout]),
    [['a1', 10]]
  )
  await view.rerender({ contract: market(0.6) })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(
    view.value.map((m) => m.answerId),
    ['a1']
  )
})

test('two live updates before a render both stay', async () => {
  const view = await mount({ contract: market() })
  await answerRead([row(metric('a1', 10)), row(metric('a2', 10))])
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  await act(async () => {
    onBroadcast({ data: { metrics: [metric('a1', 20)] } })
    onBroadcast({ data: { metrics: [metric('a2', 30)] } })
  })
  const payouts = Object.fromEntries(
    view.value.map((m) => [String(m.answerId), m.payout])
  )
  assert.equal(payouts.a1, 20)
  assert.equal(payouts.a2, 30)
})

test('a view mounted later reads alone, and a read from before a live update keeps its row', async () => {
  // View A's mount read is still out when a broadcast sets a1 to 20.
  const viewA = await mount({ contract: market() })
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  await act(async () => onBroadcast({ data: { metrics: [metric('a1', 20)] } }))
  // View B makes its own read: what it restored from storage may be newer
  // than A's read (another tab may have stored it).
  const viewB = await mount({ contract: market() })
  assert.equal(reads.length, 2)
  // B's read, made after the update, holds it; A's, from before, doesn't.
  await answerReadAt(1, [row(metric('a1', 20))])
  await answerReadAt(0, [row(metric('a1', 10))])
  for (const view of [viewA, viewB]) {
    const a1 = view.value.find((m) => m.answerId === 'a1')
    assert.equal(a1.payout, 20)
  }
})

test('an answer view hears of a summary broadcast alone during its read', async () => {
  const view = await mount({ contract: market(), answerId: 'a1' })
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  // Another tab's multi-answer trade broadcasts the summary row alone: the
  // answer rows the read holds may be from before it.
  await act(async () => onBroadcast({ data: { metrics: [metric(null, 50)] } }))
  // A read started in the same millisecond as the update could miss it, so
  // it would be taken again too.
  await new Promise((resolve) => setTimeout(resolve, 5))
  await answerRead([row(metric('a1', 10)), row(metric('a2', 5))])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(reads.length, 1)
  await answerRead([row(metric('a1', 30)), row(metric('a2', 20))])
  assert.deepEqual(
    view.value.map((m) => [m.answerId, m.payout]),
    [['a1', 30]]
  )
})

test('a read from before a resolution landing last is dropped', async () => {
  // View A's mount read is out when the market resolves.
  const viewA = await mount({ contract: market() })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const resolved = { ...market(), resolution: 'a1' }
  await viewA.rerender({ contract: resolved })
  // View B mounts with the resolved market. Each view reads after it.
  const viewB = await mount({ contract: resolved })
  assert.equal(reads.length, 3)
  // The reads after the resolution land first, then the one from before it.
  await answerReadAt(2, [row(metric('a1', 0))])
  await answerReadAt(1, [row(metric('a1', 0))])
  await answerReadAt(0, [row(metric('a1', 10))])
  for (const view of [viewA, viewB]) {
    assert.deepEqual(view.errors, [])
    assert.equal(view.value.find((m) => m.answerId === 'a1').payout, 0)
  }
})

test('a summary broadcast alone during a read makes it read again', async () => {
  // The mount read is out when another tab's multi-answer trade moves the
  // prices and broadcasts the summary row alone.
  const view = await mount({ contract: market() })
  await view.rerender({ contract: market(0.6) })
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  await act(async () => onBroadcast({ data: { metrics: [metric(null, 50)] } }))
  await new Promise((resolve) => setTimeout(resolve, 5))
  // The read holds the answer rows from before that trade: it's taken again.
  await answerRead([row(metric('a1', 10)), row(metric('a2', 5))])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(reads.length, 1)
  await answerRead([row(metric('a1', 30)), row(metric('a2', 20))])
  const summary = view.value.find((m) => m.answerId === null)
  assert.equal(summary.payout, 50)
})

test('a user read in full after another is the base, so a field it lacks stays cleared', async () => {
  const websocketUser = load(
    'client-common/src/hooks/use-websocket-user.ts',
    {
      react: React,
      lodash,
      './use-api-subscription': { useApiSubscription },
      './use-event': useEvent,
      'common/supporter-config': { SUPPORTER_ENTITLEMENT_IDS: [] },
    },
    globals
  )
  const read = (user) => () => Promise.resolve({ entitlements: [], ...user })
  const { refreshUserEntitlements, trackUserChanges } = websocketUser
  // A sign-in's read, then a reload after a trade that sees a temporary
  // override, then one that sees it cleared.
  const changes = trackUserChanges('u1')
  const signIn = await refreshUserEntitlements(
    'u1',
    read({ id: 'u1', balance: 1 })
  )
  await refreshUserEntitlements(
    'u1',
    read({ id: 'u1', balance: 2, prizeEligibility: 'override' })
  )
  await refreshUserEntitlements('u1', read({ id: 'u1', balance: 3 }))
  const user = changes.latest(signIn)
  changes.stop()
  assert.equal(user.balance, 3)
  assert.equal('prizeEligibility' in user, false)
})
