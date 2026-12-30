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
// The time the loaded modules see, and their timers: they move only when a
// test moves them. React keeps the real ones.
let now = 1_800_000_000_000
let lastTimerId = 0
const timers = new Map()
const clock = { now: () => now }
// What the loaded modules may use that a bare vm context lacks.
const globals = {
  setTimeout: (run, ms) => {
    timers.set(++lastTimerId, { at: now + Math.max(0, ms || 0), run })
    return lastTimerId
  },
  clearTimeout: (id) => timers.delete(id),
  console,
  Date: clock,
}
// Real time, for React's own scheduling.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// Lets React and the hooks' promises run.
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => {})
}
// The timer due first by `until`; of two due at once, the first set.
const nextDue = (until) =>
  lodash.minBy(
    [...timers].filter(([, timer]) => timer.at <= until),
    ([, timer]) => timer.at
  )
const runTimer = ([id, timer]) => {
  timers.delete(id)
  now = Math.max(now, timer.at)
  timer.run()
}
// Moves the clock ms on, running the timers due on the way.
const tick = async (ms) => {
  const target = now + ms
  for (;;) {
    await settle()
    const due = nextDue(target)
    if (!due) break
    runTimer(due)
  }
  now = target
  await settle()
}
// Runs the next timer only, moving the clock to it.
const runNextTimer = async () => {
  await settle()
  const due = nextDue(Infinity)
  assert.ok(due, 'a timer is due')
  runTimer(due)
  await settle()
}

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
const ownTrades = load(
  'client-common/src/lib/own-trades.ts',
  { 'common/util/fresh-read': freshRead },
  globals
)
const schedule = load('common/src/util/own-trade-schedule.ts', {}, globals)
const refreshAfterOwnTrade = load(
  'client-common/src/hooks/use-refresh-after-own-trade.ts',
  {
    react: React,
    'common/util/fresh-read': freshRead,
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
    'client-common/hooks/use-safe-layout-effect': {
      useSafeLayoutEffect: React.useLayoutEffect,
    },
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

// A render that suspends on this waits for good.
const never = new Promise(() => {})
function Suspends() {
  React.use(never)
  return null
}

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
  function Probe(props) {
    // Runs before the hook's own effects: something that lands after a
    // commit, before those effects run.
    React.useEffect(() => {
      const beforeEffects = view.beforeEffects
      view.beforeEffects = undefined
      beforeEffects?.()
    })
    view.value = useAllSavedContractMetrics(props.contract, props.answerId)
    // Which render React has committed.
    view.rendered = props
    React.useLayoutEffect(() => {
      view.committed = props
    })
    return null
  }
  const tree = (props, suspend = false) =>
    React.createElement(
      React.Suspense,
      { fallback: null },
      React.createElement(Probe, { ...props, key: 'probe' }),
      suspend ? React.createElement(Suspends, { key: 'suspends' }) : null
    )
  const render = async () => {
    try {
      await act(async () => root.render(tree(view.props)))
    } catch (error) {
      errors.push(error)
    }
  }
  await render()
  view.rerender = async (next) => {
    view.props = { ...view.props, ...next }
    await render()
  }
  // Suspense hides the view (its layout effects are cleaned up; it stays
  // mounted). view.rerender() shows it again.
  view.hide = () => act(async () => root.render(tree(view.props, true)))
  // Renders other props in a transition that suspends: the hook runs with
  // them, but React commits nothing and keeps the last props.
  view.showSuspended = async (next) => {
    global.IS_REACT_ACT_ENVIRONMENT = false
    try {
      React.startTransition(() =>
        root.render(tree({ ...view.props, ...next }, true))
      )
      await sleep(50)
      assert.notEqual(view.rendered, view.committed, 'React committed nothing')
    } finally {
      global.IS_REACT_ACT_ENVIRONMENT = true
    }
  }
  return view
}

afterEach(async () => {
  await act(async () => mounted.splice(0).forEach((root) => root.unmount()))
  storage.clear()
  reads.splice(0)
  subscriptions.clear()
  timers.clear()
  // Past what the hooks remember, so no test sees another's reads or updates.
  now += 10 * 60_000
})

const payoutOf = (view, answerId) =>
  view.value.find((m) => m.answerId === answerId).payout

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

test("an answer view's first load that lands minutes later is taken once more, from then, and shows", async () => {
  const view = await mount({ contract: market(), answerId: 'a1' })
  assert.equal(reads.length, 1)
  // It lands at 121 s: too late to place against the live rows remembered.
  await tick(121_000)
  await answerRead([row(metric('a1', 10))])
  assert.equal(view.value, undefined)
  assert.equal(reads.length, 1)
  await answerRead([row(metric('a1', 10))])
  assert.equal(payoutOf(view, 'a1'), 10)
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
  await tick(5)
  await answerRead([row(metric('a1', 10)), row(metric('a2', 5))])
  await tick(20)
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
  await tick(5)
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

test('a read for an answer the view moves back to, in a render that suspends, stays out of the answer it shows', async () => {
  // The view shows a1; its read is slow.
  const view = await mount({ contract: market(), answerId: 'a1' })
  // It moves to a2, whose read lands.
  await view.rerender({ answerId: 'a2' })
  await answerReadAt(1, [row(metric('a2', 5))])
  // A move back to a1 renders, but suspends: React commits nothing.
  await view.showSuspended({ answerId: 'a1' })
  // a1's read lands.
  await answerReadAt(0, [row(metric('a1', 10))])
  // a2's position, as another view of it starts from it, is still there.
  const other = await mount({ contract: market(), answerId: 'a2' })
  assert.deepEqual(
    other.value.map((m) => [m.answerId, m.payout]),
    [['a2', 5]]
  )
})

test("a view's read landing after another view's newer read of the same position leaves the newer one, shown and stored", async () => {
  // Views A and B of the same position each read it as they mount.
  const viewA = await mount({ contract: market() })
  const viewB = await mount({ contract: market() })
  assert.equal(reads.length, 2)
  // B's read, the newer, lands first with a1 at 20; A's, with 10, last.
  await answerReadAt(1, [row(metric('a1', 20))])
  await answerReadAt(0, [row(metric('a1', 10))])
  for (const view of [viewA, viewB]) assert.equal(payoutOf(view, 'a1'), 20)
  // A third view starts from the position stored.
  const viewC = await mount({ contract: market() })
  assert.equal(payoutOf(viewC, 'a1'), 20)
})

test("a shared read that a view joins after its own newer read, all in one millisecond, can't take the position back", async () => {
  // View A, and its mount read.
  const viewA = await mount({ contract: market() })
  await answerRead([row(metric('a1', 10))])
  // The user trades: the views' refreshes are due in 1 s.
  await act(async () => ownTrades.notifyOwnTrade('m1'))
  // View B mounts 600 ms later. Its mount read lands.
  await tick(600)
  const viewB = await mount({ contract: market() })
  await answerRead([row(metric('a1', 10))])
  // At 1 s, A's refresh starts the shared read. From here, every read starts
  // in the same millisecond.
  await runNextTimer()
  assert.equal(reads.length, 1)
  // B's market resolves, so B reads alone, after the shared read started.
  const resolved = { ...market(), resolution: 'a1' }
  await viewB.rerender({ contract: resolved })
  assert.equal(reads.length, 2)
  // B's refresh joins the shared read.
  await runNextTimer()
  assert.equal(reads.length, 2)
  // B's own read lands with the newer position, then the shared one with the
  // older.
  await answerReadAt(1, [row(metric('a1', 25))])
  await answerReadAt(0, [row(metric('a1', 10))])
  for (const view of [viewA, viewB]) assert.equal(payoutOf(view, 'a1'), 25)
  // The two disagree, and request order can't tell which reached the
  // database first: the views read again, together.
  await tick(1)
  assert.equal(reads.length, 1)
  await answerRead([row(metric('a1', 25))])
  for (const view of [viewA, viewB]) assert.equal(payoutOf(view, 'a1'), 25)
})

test('of two reads in flight together that disagree, a third read after both settles which is newer', async () => {
  // The mount read is out when the user trades. The refresh's read goes out
  // 1 s later.
  const view = await mount({ contract: market() })
  await act(async () => ownTrades.notifyOwnTrade('m1'))
  await tick(1000)
  assert.equal(reads.length, 2)
  // The refresh's read reached the database first, before a fill, and the
  // mount read after it. The mount read lands first, with the fill.
  await answerReadAt(0, [row(metric('a1', 30))])
  assert.equal(payoutOf(view, 'a1'), 30)
  // The refresh's read lands last, without it.
  await answerReadAt(0, [row(metric('a1', 20))])
  // A read started after both landed is newer than both.
  await tick(1)
  assert.equal(reads.length, 1)
  await answerRead([row(metric('a1', 30))])
  assert.equal(payoutOf(view, 'a1'), 30)
  // Reads that agree start no more.
  await tick(1000)
  assert.equal(reads.length, 0)
})

test('a read taken again after two reads disagreed, landing too late to place, has the trade read once more', async () => {
  // As above: the mount read lands first with 30, the refresh's read last
  // with 20.
  const view = await mount({ contract: market() })
  await act(async () => ownTrades.notifyOwnTrade('m1'))
  await tick(1000)
  await answerReadAt(0, [row(metric('a1', 30))])
  await answerReadAt(0, [row(metric('a1', 20))])
  assert.equal(payoutOf(view, 'a1'), 20)
  // The read taken again lands at 122 s: too late to place.
  await tick(1)
  assert.equal(reads.length, 1)
  await tick(121_000)
  await answerRead([row(metric('a1', 30))])
  // The trade is read once more, from then.
  await tick(1)
  assert.equal(reads.length, 1)
  await answerRead([row(metric('a1', 30))])
  assert.equal(payoutOf(view, 'a1'), 30)
})

test("a view's own read landing while Suspense hides it keeps a row a live update set during it, when that row is forgotten before the view shows again", async () => {
  const view = await mount({ contract: market() })
  assert.equal(reads.length, 1)
  // Hidden at once. a1 is set to 20 at 1 s, heard; the read lands at 2 s
  // with a1 at 10.
  await view.hide()
  await tick(1000)
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  await act(async () => onBroadcast({ data: { metrics: [metric('a1', 20)] } }))
  await tick(1000)
  await answerRead([row(metric('a1', 10)), row(metric('a2', 5))])
  // At 125 s a2 is set, heard: a1's live row is forgotten. Shown again.
  await tick(123_000)
  await act(async () => onBroadcast({ data: { metrics: [metric('a2', 6)] } }))
  await view.rerender({})
  assert.equal(payoutOf(view, 'a1'), 20)
  assert.equal(payoutOf(view, 'a2'), 6)
})

test('a read from an earlier visit to a position stays out of a later visit to it, which may show a newer one', async () => {
  const view = await mount({ contract: market(), answerId: 'a1' })
  await answerRead([row(metric('a1', 10))])
  // The user trades: the refresh's read goes out 1 s later.
  await act(async () => ownTrades.notifyOwnTrade('m1'))
  await tick(1000)
  assert.equal(reads.length, 1)
  // The view moves to a2. Meanwhile another tab stores a1 at 30.
  await view.rerender({ answerId: 'a2' })
  storage.set(
    'contract-metrics-m1-a1-u1-saved',
    JSON.stringify([metric('a1', 30)])
  )
  // Back on a1, the view shows what's stored. Its read is out.
  await view.rerender({ answerId: 'a1' })
  assert.equal(payoutOf(view, 'a1'), 30)
  assert.equal(reads.length, 3)
  // The refresh's read, from the first visit, lands with a1 at 20.
  await answerReadAt(0, [row(metric('a1', 20)), row(metric('a2', 5))])
  assert.equal(payoutOf(view, 'a1'), 30)
  const other = await mount({ contract: market(), answerId: 'a1' })
  assert.equal(payoutOf(other, 'a1'), 30)
})

test("a row a live update set during a view's read stays when the read lands with the row from before it", async () => {
  const view = await mount({ contract: market() })
  assert.equal(reads.length, 1)
  await tick(5)
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  await act(async () => onBroadcast({ data: { metrics: [metric('a1', 20)] } }))
  await answerRead([row(metric('a1', 10)), row(metric('a2', 5))])
  assert.equal(payoutOf(view, 'a1'), 20)
  assert.equal(payoutOf(view, 'a2'), 5)
})

test('a read landing after its view closed stores nothing for the next view to start from', async () => {
  await mount({ contract: market() })
  assert.equal(reads.length, 1)
  await act(async () => mounted[mounted.length - 1].unmount())
  await answerRead([row(metric('a1', 10))])
  const view = await mount({ contract: market() })
  assert.deepEqual(view.value ?? [], [])
})

test('a summary broadcast alone during a read makes it read again', async () => {
  // The mount read is out when another tab's multi-answer trade moves the
  // prices and broadcasts the summary row alone.
  const view = await mount({ contract: market() })
  await view.rerender({ contract: market(0.6) })
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  await act(async () => onBroadcast({ data: { metrics: [metric(null, 50)] } }))
  await tick(5)
  // The read holds the answer rows from before that trade: it's taken again.
  await answerRead([row(metric('a1', 10)), row(metric('a2', 5))])
  await tick(20)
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
      './use-safe-layout-effect': {
        useSafeLayoutEffect: React.useLayoutEffect,
      },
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

test('a reload that finds the user unchanged still passes the user it read to the view that asked', async () => {
  const websocketUser = load(
    'client-common/src/hooks/use-websocket-user.ts',
    {
      react: React,
      lodash,
      './use-api-subscription': { useApiSubscription },
      './use-event': useEvent,
      './use-safe-layout-effect': {
        useSafeLayoutEffect: React.useLayoutEffect,
      },
      'common/supporter-config': { SUPPORTER_ENTITLEMENT_IDS: [] },
    },
    globals
  )
  const { useWebsocketUser, reloadUser } = websocketUser
  const getFullUserById = (id) =>
    Promise.resolve({ id, balance: 100, entitlements: [] })
  const heard = []
  const element = document.createElement('div')
  document.body.appendChild(element)
  const root = createRoot(element)
  mounted.push(root)
  const view = {}
  function Probe() {
    view.user = useWebsocketUser('u1', true, getFullUserById, false, (user) =>
      heard.push(user.balance)
    )
    return null
  }
  await act(async () => root.render(React.createElement(Probe)))
  await settle()
  assert.equal(view.user.balance, 100)
  assert.deepEqual(heard, [100])
  // Another copy of the user (the one in context) may have moved since: the
  // callback is how it hears that this read found M$100.
  const shown = view.user
  await act(async () => reloadUser('u1'))
  await settle()
  assert.equal(view.user, shown, 'an unchanged read keeps the same user')
  assert.deepEqual(heard, [100, 100])
  // Another view of the user (e.g. their profile) reads them on its own: the
  // view that asked to hear of its reads doesn't, as it would then take its
  // own copy, which can be older than that read.
  const other = document.createElement('div')
  document.body.appendChild(other)
  const otherRoot = createRoot(other)
  mounted.push(otherRoot)
  function Profile() {
    useWebsocketUser('u1', true, getFullUserById)
    return null
  }
  await act(async () => otherRoot.render(React.createElement(Profile)))
  await settle()
  assert.deepEqual(heard, [100, 100])
})

test('each copy of the user is timed when it is taken, not when React renders it', async () => {
  const websocketUser = load(
    'client-common/src/hooks/use-websocket-user.ts',
    {
      react: React,
      lodash,
      './use-api-subscription': { useApiSubscription },
      './use-event': useEvent,
      './use-safe-layout-effect': {
        useSafeLayoutEffect: React.useLayoutEffect,
      },
      'common/supporter-config': { SUPPORTER_ENTITLEMENT_IDS: [] },
    },
    globals
  )
  const { useWebsocketUser, userCopyTime, userReadTime } = websocketUser
  const getFullUserById = (id) =>
    Promise.resolve({ id, balance: 100, entitlements: [] })
  const root = createRoot(document.createElement('div'))
  mounted.push(root)
  const view = {}
  function Probe() {
    view.user = useWebsocketUser('u1', true, getFullUserById)
    return null
  }
  await act(async () => root.render(React.createElement(Probe)))
  await settle()
  const read = view.user
  assert.equal(read.balance, 100)
  assert.ok(userCopyTime(read) < userReadTime(), 'the read is timed')
  // A broadcast is taken, then a full read elsewhere is timed, all before
  // React renders the broadcast's copy: the copy is the older.
  let readAt
  await act(async () => {
    subscriptions.get('user/u1')({ data: { user: { id: 'u1', balance: 90 } } })
    readAt = userReadTime()
  })
  assert.equal(view.user.balance, 90)
  assert.ok(userCopyTime(view.user) < readAt)
  assert.ok(userCopyTime(view.user) > userCopyTime(read))
})

test("a full read the provider shares becomes the listener's copy, and later changes apply to it", async () => {
  const websocketUser = load(
    'client-common/src/hooks/use-websocket-user.ts',
    {
      react: React,
      lodash,
      './use-api-subscription': { useApiSubscription },
      './use-event': useEvent,
      './use-safe-layout-effect': {
        useSafeLayoutEffect: React.useLayoutEffect,
      },
      'common/supporter-config': { SUPPORTER_ENTITLEMENT_IDS: [] },
    },
    globals
  )
  const { useWebsocketUser, userCopyTime, shareFullRead } = websocketUser
  const getFullUserById = (id) =>
    Promise.resolve({ id, name: 'A', balance: 100, entitlements: [] })
  const root = createRoot(document.createElement('div'))
  mounted.push(root)
  const view = {}
  function Probe() {
    view.user = useWebsocketUser('u1', true, getFullUserById)
    return null
  }
  await act(async () => root.render(React.createElement(Probe)))
  await settle()
  const broadcast = subscriptions.get('user/u1')
  // A M$20 credit reaches the listener.
  await act(async () =>
    broadcast({ data: { user: { id: 'u1', balance: 120 } } })
  )
  assert.equal(view.user.balance, 120)
  // After a M$20 trade, the provider's own full read (a token refresh) finds
  // M$100 and shares it.
  let sharedAt
  await act(async () => {
    sharedAt = shareFullRead({
      id: 'u1',
      name: 'A',
      balance: 100,
      entitlements: [],
    })
  })
  assert.equal(view.user.balance, 100)
  assert.equal(userCopyTime(view.user), sharedAt)
  // A name-only broadcast changes the shared read.
  await act(async () => broadcast({ data: { user: { id: 'u1', name: 'B' } } }))
  assert.equal(view.user.balance, 100)
  assert.equal(view.user.name, 'B')
  assert.ok(userCopyTime(view.user) > sharedAt)
  // Another user's read isn't taken.
  await act(async () => {
    shareFullRead({ id: 'u2', name: 'C', balance: 5, entitlements: [] })
  })
  assert.equal(view.user.id, 'u1')
})

test('a position hidden by Suspense and shown again while its first read is out shows that read', async () => {
  const view = await mount({ contract: market(), answerId: 'a1' })
  assert.equal(reads.length, 1)
  await view.hide()
  await view.rerender({})
  await answerRead([row(metric('a1', 42))])
  assert.equal(payoutOf(view, 'a1'), 42)
})

test('a position whose first read lands while Suspense hides it shows that read when it shows again', async () => {
  const view = await mount({ contract: market(), answerId: 'a1' })
  assert.equal(reads.length, 1)
  await view.hide()
  await answerRead([row(metric('a1', 42))])
  await view.rerender({})
  assert.equal(payoutOf(view, 'a1'), 42)
})

for (const [order, first, second] of [
  ['the earlier first', 0, 0],
  ['the later first', 1, 0],
])
  test(`two loads that disagree, ${order}, the second landing while Suspense hides the position: the read taken again shows when it shows again`, async () => {
    // The mount read is out when the market resolves: the view loads again.
    const view = await mount({ contract: market(), answerId: 'a1' })
    await tick(5)
    await view.rerender({ contract: { ...market(), resolution: 'a1' } })
    assert.equal(reads.length, 2)
    await answerReadAt(first, [row(metric('a1', 30))])
    assert.equal(payoutOf(view, 'a1'), 30)
    // Hidden; the other load lands with 20. Request order can't tell which
    // reached the database first: the position is read again.
    await view.hide()
    await answerReadAt(second, [row(metric('a1', 20))])
    await tick(1)
    assert.equal(reads.length, 1)
    await answerRead([row(metric('a1', 20))])
    await view.rerender({})
    assert.equal(payoutOf(view, 'a1'), 20)
  })

// The real useWebsocketUser, following the user given: each user's first
// read is the balance given, any later read never lands. Another listener
// can be mounted with the same module (view.module).
const listenerFor = async (firstReads, userId, module) => {
  const websocketUser =
    module ??
    load(
      'client-common/src/hooks/use-websocket-user.ts',
      {
        react: React,
        lodash,
        './use-api-subscription': { useApiSubscription },
        './use-event': useEvent,
        './use-safe-layout-effect': {
          useSafeLayoutEffect: React.useLayoutEffect,
        },
        'common/supporter-config': { SUPPORTER_ENTITLEMENT_IDS: [] },
      },
      globals
    )
  // A balance, or a promise of the read (the test lands it).
  const getFullUserById = (id) => {
    const balance = firstReads[id]
    delete firstReads[id]
    if (balance instanceof Promise) return balance
    return balance === undefined
      ? new Promise(() => {})
      : Promise.resolve({ id, name: id, balance, entitlements: [] })
  }
  const root = createRoot(document.createElement('div'))
  mounted.push(root)
  const view = { ...websocketUser, module: websocketUser }
  // onRender runs as the view renders, onCommit in its commit after the
  // hook's own (before passive effects).
  function Probe(props) {
    props.onRender?.()
    view.user = websocketUser.useWebsocketUser(
      props.userId,
      props.visible ?? true,
      getFullUserById
    )
    React.useLayoutEffect(() => {
      props.onCommit?.()
    })
    return null
  }
  view.follow = async (id, hooks = {}) => {
    await act(async () =>
      root.render(React.createElement(Probe, { userId: id, ...hooks }))
    )
    await settle()
  }
  view.broadcast = (update) =>
    act(async () =>
      subscriptions.get(`user/${update.id}`)({ data: { user: update } })
    )
  view.share = (read) =>
    act(async () => {
      view.shareFullRead({ name: read.id, entitlements: [], ...read })
    })
  await view.follow(userId)
  return view
}

test("a reload of the account a hidden listener followed, landing after it switched to another, doesn't replace that account", async () => {
  const reads = { A: 100 }
  const view = await listenerFor(reads, 'A')
  assert.equal(view.user.balance, 100)
  // The page is hidden; a reload of A (after a trade) is slow.
  await view.follow('A', { visible: false })
  let landA
  reads.A = new Promise((resolve) => (landA = resolve))
  await act(async () => {
    void view.reloadUser('A')
  })
  // Switched to B; the provider's read of B (M$200) is shared.
  await view.follow('B', { visible: false })
  await view.share({ id: 'B', balance: 200 })
  assert.equal(view.user.balance, 200)
  // A's reload lands: B stays, and takes its later changes.
  await act(async () =>
    landA({ id: 'A', name: 'A', balance: 150, entitlements: [] })
  )
  await settle()
  assert.equal(view.user?.id, 'B')
  assert.equal(view.user.balance, 200)
  await view.broadcast({ id: 'B', balance: 190 })
  assert.equal(view.user.balance, 190)
})

test('a full read of the account a listener switches to, shared as the switch renders or as it commits (before passive effects), is taken', async () => {
  for (const when of ['onRender', 'onCommit']) {
    // Following A (M$120); switched to B, whose first read is slow. The
    // provider's read of B (M$100) is shared during the switch.
    const view = await listenerFor({ A: 120 }, 'A')
    let shared = false
    const share = () => {
      if (shared) return
      shared = true
      view.shareFullRead({ id: 'B', name: 'B', balance: 100, entitlements: [] })
    }
    await view.follow('B', { [when]: share })
    assert.equal(view.user?.balance, 100, when)
    // A later change of B applies to it.
    await view.broadcast({ id: 'B', name: 'B2' })
    assert.equal(view.user.name, 'B2', when)
    assert.equal(view.user.balance, 100, when)
  }
})

test("a full read shared for the user the listener has switched to replaces the other account's copy it still holds", async () => {
  // Following A (M$120); switched to B, whose first read is slow: nothing
  // shows (the hook holds A's copy until B's read lands).
  const view = await listenerFor({ A: 120 }, 'A')
  assert.equal(view.user.balance, 120)
  await view.follow('B')
  assert.equal(view.user, undefined)
  // The provider's read of B (M$100) is shared, then a balance broadcast.
  await view.share({ id: 'B', balance: 100 })
  assert.equal(view.user.id, 'B')
  assert.equal(view.user.balance, 100)
  await view.broadcast({ id: 'B', balance: 90 })
  assert.equal(view.user.balance, 90)
})

test('a listener switched back to an account takes a read of it shared while it followed another, over the older copy it kept', async () => {
  // Following A: M$120 after a credit.
  const view = await listenerFor({ A: 100 }, 'A')
  await view.broadcast({ id: 'A', balance: 120 })
  assert.equal(view.user.balance, 120)
  // Switched to B (its read is slow); A's read, M$100 after a trade, is
  // shared meanwhile; switched back to A (its read is slow too).
  await view.follow('B')
  await view.share({ id: 'A', balance: 100 })
  assert.equal(view.user, undefined)
  await view.follow('A')
  assert.equal(view.user.balance, 100)
  // A name-only broadcast changes that read.
  await view.broadcast({ id: 'A', name: 'A2' })
  assert.equal(view.user.balance, 100)
  assert.equal(view.user.name, 'A2')
})

test('a listener newly following a user starts without a read shared earlier, and takes its own', async () => {
  const first = await listenerFor({ A: 100 }, 'A')
  await first.share({ id: 'A', balance: 90 })
  // A listener mounted later, following A: nothing until its own read, as
  // on main.
  const reads = {}
  const view = await listenerFor(reads, 'A', first.module)
  assert.equal(view.user, undefined)
})

test('a position that changes as a new price commits, before the rows are valued at it, stays', async () => {
  const view = await mount({ contract: market() })
  await answerRead([row(metric('a1', 10))])
  // A new price commits. Before the effect that values the rows at it runs,
  // the position changes to 90 (e.g. the read after the user's trade lands;
  // here a live update).
  const onBroadcast = subscriptions.get('contract/m1/user-metrics/u1')
  view.beforeEffects = () =>
    onBroadcast({ data: { metrics: [metric('a1', 90)] } })
  await view.rerender({ contract: market(0.6) })
  assert.equal(view.beforeEffects, undefined, 'it changed before the effects')
  assert.equal(payoutOf(view, 'a1'), 90)
  // As stored: a view mounted after starts from it.
  const later = await mount({ contract: market(0.6) })
  assert.equal(payoutOf(later, 'a1'), 90)
})

const { useStateCheckEquality } = load(
  'web/hooks/use-state-check-equality.ts',
  {
    react: React,
    lodash,
  }
)

test('a state set equal to the one rendered still applies after a different one React has not rendered yet', async () => {
  // E.g. the signed-in user: a token refresh sets M$110, then a later read
  // finds M$100, as rendered, before React renders again.
  const seen = {}
  function Probe() {
    const [state, set] = useStateCheckEquality({ balance: 100 })
    seen.state = state
    seen.set = set
    return null
  }
  const root = createRoot(document.createElement('div'))
  mounted.push(root)
  await act(async () => root.render(React.createElement(Probe)))
  await act(async () => {
    seen.set({ balance: 110 })
    seen.set({ balance: 100 })
  })
  assert.deepEqual(seen.state, { balance: 100 })
  // A set equal to the state, with nothing pending, renders nothing.
  const before = seen.state
  await act(async () => seen.set({ balance: 100 }))
  assert.equal(seen.state, before)
})

test('a state set equal to an urgent one React has rendered still applies after a transition to another it has not', async () => {
  // E.g. the signed-in user: M$110 shown, a deferred update to M$90 pending,
  // then a read confirms M$110.
  const { flushSync } = require('react-dom')
  const seen = {}
  function Probe() {
    const [state, set] = useStateCheckEquality({ balance: 100 })
    seen.state = state
    seen.set = set
    return null
  }
  const root = createRoot(document.createElement('div'))
  mounted.push(root)
  await act(async () => root.render(React.createElement(Probe)))
  global.IS_REACT_ACT_ENVIRONMENT = false
  try {
    flushSync(() => {
      seen.set({ balance: 110 })
      React.startTransition(() => seen.set({ balance: 90 }))
    })
    assert.deepEqual(seen.state, { balance: 110 }, 'the urgent one rendered')
    seen.set({ balance: 110 })
    await sleep(50)
  } finally {
    global.IS_REACT_ACT_ENVIRONMENT = true
  }
  assert.deepEqual(seen.state, { balance: 110 })
})
