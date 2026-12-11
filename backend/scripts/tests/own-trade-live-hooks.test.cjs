// Mounts the live market hook (web/hooks/use-contract.ts) and the open-orders
// and trades-list hooks (client-common/src/hooks/use-bets.ts) on React, and
// checks what they show after the user's own trade when its broadcasts are
// missed. The test holds the clock, answers each request and sends each live
// update.
// Run: node --test backend/scripts/tests/own-trade-live-hooks.test.cjs
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { test, afterEach } = require('node:test')
const { JSDOM } = require('./runtime/node_modules/jsdom')
const lodash = require('lodash')
const React = require('react')
const { load } = require('./load-ts.cjs')
// React's scheduler, run by hand outside act(): a test can stop between a
// commit and its effects, where a browser paints and can handle a response.
const reactDomRequire = createRequire(require.resolve('react-dom/client'))
const Scheduler = reactDomRequire('scheduler/unstable_mock')
reactDomRequire('scheduler')
require.cache[reactDomRequire.resolve('scheduler')].exports = Scheduler
const { createRoot } = require('react-dom/client')
const { act } = React
const dom = new JSDOM('<body></body>', { url: 'https://manifold.markets/' })
global.window = dom.window
global.document = dom.window.document
global.IS_REACT_ACT_ENVIRONMENT = true

// Lets every promise that can settle do so. No time passes.
const settle = () => new Promise((resolve) => setImmediate(resolve))
const clone = (value) => JSON.parse(JSON.stringify(value))

// Whatever React or the hooks report fails the test.
const reported = []
console.error = (...args) => reported.push(args.map(String).join(' '))

// The time the hooks see, and their timers. It moves only when a test moves
// it. The time elapsed (performance.now, and timers) and the system clock
// (Date.now) move together, unless the system clock is corrected.
const START = 1_800_000_000_000
function createClock() {
  // Milliseconds elapsed since the start.
  let elapsed = 0
  // The system clock's correction so far.
  let corrected = 0
  let lastId = 0
  const timers = new Map()
  // The earliest timer due by `until`; of two due at once, the first set.
  const nextDue = (until) =>
    lodash.minBy(
      [...timers].filter(([, timer]) => timer.at <= until),
      ([, timer]) => timer.at
    )
  const runDue = (until) => {
    for (;;) {
      const due = nextDue(until)
      if (!due) return
      const [id, timer] = due
      timers.delete(id)
      elapsed = Math.max(elapsed, timer.at)
      timer.run()
    }
  }
  const toElapsed = (seconds) => Math.round(seconds * 1000)
  return {
    Date: { now: () => START + elapsed + corrected },
    performance: { now: () => elapsed },
    setTimeout: (run, ms) => {
      timers.set(++lastId, { at: elapsed + Math.max(0, ms || 0), run })
      return lastId
    },
    clearTimeout: (id) => timers.delete(id),
    seconds: () => elapsed / 1000,
    // Moves to `seconds` without running the timers due: a background tab,
    // whose timers run late.
    freezeTo(seconds) {
      elapsed = Math.max(elapsed, toElapsed(seconds))
    },
    // The system clock is set back (forward if negative), e.g. corrected.
    setBack(seconds) {
      corrected -= toElapsed(seconds)
    },
    // Moves to `seconds` at once, running the timers due by then: e.g.
    // between a commit and its effects.
    runDue(seconds) {
      runDue(toElapsed(seconds))
      elapsed = Math.max(elapsed, toElapsed(seconds))
    },
    // Moves to `seconds` after the start, running the timers due on the way.
    async moveTo(seconds) {
      const target = toElapsed(seconds)
      for (;;) {
        await settle()
        const due = nextDue(target)
        if (!due) break
        const [id, timer] = due
        timers.delete(id)
        elapsed = Math.max(elapsed, timer.at)
        timer.run()
      }
      elapsed = Math.max(elapsed, target)
    },
  }
}

// The cache settings of the two reads, as in common/src/api/schema.ts: a
// market read can be 2 s old and a read of bets 16 s, so they go out 3 s and
// 17 s after a trade.
const API = {
  'markets-by-ids': { cache: 'public, max-age=1, stale-while-revalidate=0' },
  bets: { cache: 'public, max-age=5, stale-while-revalidate=10' },
}

// The hooks, loaded afresh for each test with their own clock, memory and
// requests.
function setup() {
  const clock = createClock()
  const { setTimeout, clearTimeout } = clock
  const globals = {
    Date: clock.Date,
    performance: clock.performance,
    setTimeout,
    clearTimeout,
    console,
  }

  // Requests wait until the test answers them.
  const requests = []
  const request = (what) =>
    new Promise((resolve, reject) =>
      requests.push({ what, sent: clock.seconds(), resolve, reject })
    )
  // Answers the oldest request of a kind still out, of those sent at or
  // after `since` seconds if given.
  const reply = (what, body, since = 0) => {
    const index = requests.findIndex((r) => r.what === what && r.sent >= since)
    assert.notEqual(index, -1, `no ${what} is out to answer`)
    requests.splice(index, 1)[0].resolve(clone(body))
  }
  const out = (what) => requests.filter((r) => r.what === what).length
  // Fails the oldest request of a kind still out, as reply picks it.
  const fail = (what, since = 0) => {
    const index = requests.findIndex((r) => r.what === what && r.sent >= since)
    assert.notEqual(index, -1, `no ${what} is out to fail`)
    requests.splice(index, 1)[0].reject(new Error(`${what} failed`))
  }

  // Live updates arrive when the test sends them.
  const listeners = new Map()
  const useApiSubscription = ({ topics, onBroadcast, enabled = true }) => {
    React.useEffect(() => {
      if (!enabled) return
      topics.forEach((topic) =>
        listeners.set(
          topic,
          (listeners.get(topic) ?? new Set()).add(onBroadcast)
        )
      )
      return () =>
        topics.forEach((topic) => listeners.get(topic).delete(onBroadcast))
    }, [enabled, JSON.stringify(topics)])
  }
  const broadcast = (topic, data) => {
    assert.ok(listeners.get(topic)?.size, `nothing listens to ${topic}`)
    listeners.get(topic).forEach((onBroadcast) => onBroadcast({ data }))
  }

  const layoutEffect = load(
    'client-common/src/hooks/use-safe-layout-effect.ts',
    { react: React },
    { window }
  )
  const useEvent = load('client-common/src/hooks/use-event.ts', {
    react: React,
    'client-common/hooks/use-safe-layout-effect': layoutEffect,
  })
  const memory = load(
    'client-common/src/hooks/use-persistent-in-memory-state.ts',
    {
      react: React,
      'common/util/json': load('common/src/util/json.ts', {}),
      'client-common/hooks/use-event': useEvent,
      'client-common/hooks/use-safe-layout-effect': layoutEffect,
    }
  )
  const lazyRef = load('client-common/src/hooks/use-lazy-ref.ts', {
    react: React,
  })
  const cache = load('common/src/api/cache.ts', {})
  const freshRead = load('common/src/util/fresh-read.ts', {}, globals)
  const liveReads = load('common/src/live-reads.ts', { lodash })
  const ownTrades = load(
    'client-common/src/lib/own-trades.ts',
    { 'common/util/fresh-read': freshRead },
    globals
  )
  const refresh = load(
    'client-common/src/hooks/use-refresh-after-own-trade.ts',
    {
      react: React,
      'common/util/fresh-read': freshRead,
      'common/util/own-trade-schedule': load(
        'common/src/util/own-trade-schedule.ts',
        {},
        globals
      ),
      './use-event': useEvent,
      './use-safe-layout-effect': layoutEffect,
      '../lib/own-trades': ownTrades,
    },
    globals
  )
  const batchedGetter = load(
    'client-common/src/hooks/use-batched-getter.ts',
    {
      react: React,
      // The batch's 10 ms debounce runs on the test's clock.
      lodash: lodash.runInContext(globals),
      'client-common/hooks/use-persistent-in-memory-state': memory,
      './use-safe-layout-effect': layoutEffect,
    },
    globals
  )
  const contractUpdates = load(
    'client-common/src/hooks/use-contract-updates.ts',
    {
      react: React,
      './use-safe-layout-effect': layoutEffect,
      './use-api-subscription': { useApiSubscription },
      'common/util/fresh-read': freshRead,
      'common/contract': {
        isMultiCpmmMechanism: (mechanism) =>
          String(mechanism).startsWith('cpmm-multi'),
      },
    },
    // Live updates are timed as they arrive.
    globals
  )
  const { useLiveContractWithStatus } = load(
    'web/hooks/use-contract.ts',
    {
      react: React,
      lodash,
      'common/supabase/contracts': {},
      'web/lib/supabase/contracts': {},
      './use-effect-check-equality': {},
      'client-common/hooks/use-api-subscription': { useApiSubscription },
      './use-page-visible': { useIsPageVisible: () => true },
      // The read after the user's own trade.
      'web/lib/api/api': { api: () => request('market read') },
      'web/lib/supabase/db': {},
      'client-common/hooks/use-batched-getter': batchedGetter,
      // The page's own load of the markets it shows.
      'web/lib/supabase/batch-query-handlers': {
        queryHandlers: { markets: () => request('market load') },
      },
      'client-common/hooks/use-contract-updates': contractUpdates,
      'common/api/cache': cache,
      'common/api/schema': { API },
      'common/util/fresh-read': freshRead,
      'common/live-reads': liveReads,
      'client-common/hooks/use-refresh-after-own-trade': refresh,
      'client-common/hooks/use-event': useEvent,
      'client-common/hooks/use-safe-layout-effect': layoutEffect,
      'client-common/hooks/use-lazy-ref': lazyRef,
    },
    globals
  )
  const bets = load(
    'client-common/src/hooks/use-bets.ts',
    {
      react: React,
      lodash,
      'common/api/schema': { API },
      'common/api/cache': cache,
      'common/util/fresh-read': freshRead,
      'common/live-reads': liveReads,
      'common/supabase/bets': { NON_POINTS_BETS_LIMIT: 10_000 },
      './use-api-subscription': { useApiSubscription },
      './use-effect-check-equality': load(
        'client-common/src/hooks/use-effect-check-equality.ts',
        { react: React, lodash }
      ),
      './use-event': useEvent,
      './use-lazy-ref': lazyRef,
      './use-persistent-in-memory-state': memory,
      './use-refresh-after-own-trade': refresh,
      './use-safe-layout-effect': layoutEffect,
      '../lib/own-trades': ownTrades,
    },
    globals
  )
  const getBets = () => request('bets')
  const isPageVisible = () => true

  return {
    reply,
    fail,
    out,
    broadcast,
    // Each step runs inside act(): React renders once it's done.
    at: (seconds) => act(() => clock.moveTo(seconds)),
    // Time passes in a background tab: timers wait.
    freezeTo: (seconds) => clock.freezeTo(seconds),
    // The timers due by `seconds` run at once, outside act().
    runDue: (seconds) => clock.runDue(seconds),
    setBack: (seconds) => clock.setBack(seconds),
    // The user's own trade gets its reply (commentReply: a bet in reply to a
    // comment).
    trade: (marketId, repliedBets, commentReply) =>
      act(async () =>
        ownTrades.notifyOwnTrade(marketId, repliedBets, commentReply)
      ),
    // The same, outside act(): React doesn't render until the test lets it.
    tradeReply: (marketId, repliedBets) =>
      ownTrades.notifyOwnTrade(marketId, repliedBets),
    // Things that land one after another before React renders again.
    land: (...steps) =>
      act(async () => {
        for (const step of steps) {
          step()
          await settle()
        }
      }),
    marketView: (market, options) =>
      mount(
        (props) => useLiveContractWithStatus(props.market),
        { market },
        options
      ),
    openOrdersView: (marketId, options) =>
      mount(
        // Shown with { marketId, visible, enabled }: the page is visible, and the
        // list enabled, unless false.
        (props) =>
          bets.useUnfilledBets(
            props.marketId,
            getBets,
            () => props.visible !== false,
            { enabled: props.enabled !== false }
          ),
        { marketId },
        options
      ),
    // Shown with { userId, marketId }; the market is marketId unless given.
    tradesView: (marketId, userId, options = {}) =>
      mount(
        (props) =>
          bets.useContractBets(
            props.marketId ?? marketId,
            { userId: props.userId, afterTime: 0, ...options },
            () => props.visible !== false,
            getBets
          ),
        { userId }
      ),
    // Whether an account holds a position on a market, loaded in batches by
    // account (as the market's trader indicator): shown with { userId }.
    positionFlagView: (marketId, userId) =>
      mount(
        (props) =>
          batchedGetter.useBatchedGetter(
            {
              'contract-metrics': ({ userId }) =>
                request(`positions of ${userId}`),
            },
            'contract-metrics',
            marketId,
            false,
            true,
            props.userId
          )[0],
        { userId }
      ),
    // A one-off load of bets (e.g. the user's trade history).
    historyView: (options) =>
      mount(() => bets.useBetsOnce(getBets, options), {}),
    // A market's bets made in reply to comments (its comment threads).
    commentThreadsView: (marketId) =>
      mount(
        () =>
          bets.useContractBets(
            marketId,
            { commentRepliesOnly: true },
            isPageVisible,
            getBets
          ),
        {}
      ),
  }
}

// A render that suspends on this waits for good.
const never = new Promise(() => {})
function Suspends() {
  React.use(never)
  return null
}

const roots = []
async function mount(useView, props, { strict = false } = {}) {
  const root = createRoot(document.createElement('div'), {
    onUncaughtError: (error) => reported.push(String(error)),
  })
  roots.push(root)
  const view = { value: undefined }
  function Probe(props) {
    view.value = useView(props)
    // Which render React has committed, and which one's effects it has run.
    view.rendered = props
    React.useLayoutEffect(() => {
      view.committed = props
    })
    React.useEffect(() => {
      view.effectsRan = props
    })
    return null
  }
  const element = (props) => {
    const tree = React.createElement(
      React.Suspense,
      { fallback: null },
      React.createElement(Probe, { ...props, key: 'probe' }),
      props.suspend ? React.createElement(Suspends, { key: 'suspends' }) : null
    )
    return strict ? React.createElement(React.StrictMode, null, tree) : tree
  }
  view.show = (props) => act(async () => root.render(element(props)))
  // Shows other props as a browser does when it paints between React's
  // commit and its effects: `beforeEffects` runs between the two.
  view.showAndPaint = async (props, beforeEffects) => {
    global.IS_REACT_ACT_ENVIRONMENT = false
    try {
      root.render(element(props))
      await settle()
      Scheduler.unstable_flushUntilNextPaint()
      assert.equal(view.committed, view.rendered, 'React has committed')
      assert.notEqual(view.effectsRan, view.rendered, 'effects are to run')
      beforeEffects()
      do await settle()
      while (Scheduler.unstable_flushAllWithoutAsserting())
    } finally {
      global.IS_REACT_ACT_ENVIRONMENT = true
    }
  }
  // Renders other props in a transition that suspends: React runs the
  // view's hooks with them, but commits nothing and keeps the last props.
  view.showSuspended = async (props) => {
    global.IS_REACT_ACT_ENVIRONMENT = false
    try {
      React.startTransition(() =>
        root.render(element({ ...props, suspend: true }))
      )
      do await settle()
      while (Scheduler.unstable_flushAllWithoutAsserting())
      assert.equal(view.rendered.suspend, true, 'React has rendered them')
      assert.notEqual(view.committed, view.rendered, 'and committed nothing')
    } finally {
      global.IS_REACT_ACT_ENVIRONMENT = true
    }
  }
  view.close = () => act(async () => root.unmount())
  await view.show(props)
  return view
}

afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()))
  assert.deepEqual(reported.splice(0), [])
})

const market = (id, prob) => ({
  id,
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  prob,
})
const bet = (id, fields) => ({
  id,
  contractId: 'M',
  userId: 'u1',
  createdTime: START,
  outcome: 'YES',
  amount: 10,
  shares: 20,
  ...fields,
})
const order = (id, fields) =>
  bet(id, {
    limitProb: 0.4,
    orderAmount: 100,
    amount: 0,
    shares: 0,
    fills: [],
    isFilled: false,
    isCancelled: false,
    ...fields,
  })
// E.g. 'A at 0.4'.
const shown = (view) =>
  `${view.value.contract.id} at ${view.value.contract.prob}`
// E.g. 'X, Y cancelled'.
const listed = (view) =>
  Array.from(
    view.value ?? [],
    (bet) => bet.id + (bet.isCancelled ? ' cancelled' : '')
  ).join(', ')

test('a view moved to another market while a trade read is out shows that market, and so does the next view of it', async () => {
  const t = setup()
  const [a, b] = [market('A', 0.4), market('B', 0.2)]
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user buys on A (40% to 60%), and the read after it goes out.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // The view (not keyed by market) moves to B. A's read lands once React has
  // committed that, before B's effects run.
  await view.showAndPaint({ market: b }, () =>
    t.reply('market read', [market('A', 0.6)])
  )
  assert.equal(shown(view), 'B at 0.2')
  // What memory holds for B is what another view of it starts from.
  const other = await t.marketView(b)
  assert.equal(shown(other), 'B at 0.2')
  // B's own load lands.
  await t.at(4.1)
  await t.land(() => t.reply('market load', [b]))
  assert.equal(shown(view), 'B at 0.2')
})

test("a late read for the market a view left doesn't hold back a trade on the market it shows", async () => {
  const t = setup()
  const [a, b] = [market('A', 0.4), market('B', 0.2)]
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user buys on A; the read after it goes out at 4 s and is slow.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  // The view moves to B, which loads, and the user buys there: 20% to 60%.
  await t.at(4.5)
  await view.show({ market: b })
  await t.at(4.6)
  await t.land(() => t.reply('market load', [b]))
  await t.at(5)
  await t.trade('B')
  // A's read lands. The view changed since it started, but it shows B now:
  // A isn't read again.
  await t.at(5.5)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  await t.at(7.9)
  assert.equal(t.out('market read'), 0)
  // B's read, 3 s after the trade there, is used as it lands.
  await t.at(8)
  await t.land(() => t.reply('market read', [market('B', 0.6)]))
  assert.equal(shown(view), 'B at 0.6')
})

test("a trade shows when a slow page load sent before it lands in the same tick as the trade's read", async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  // The page's load goes out, and is slow.
  await t.at(0.1)
  assert.equal(t.out('market load'), 1)
  // The user buys: 40% to 60%.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // The load, holding the market from before the trade, and the read land
  // before React renders.
  await t.at(4.1)
  await t.land(
    () => t.reply('market load', [market('A', 0.4)]),
    () => t.reply('market read', [market('A', 0.6)])
  )
  // The load may be newer than that read, so the market is read again once
  // a read can't be older than the load.
  await t.at(6.2)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.6')
})

test('a trade shows when a live update and its read land before one render, in Strict Mode', async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4), { strict: true })
  await t.at(0.1)
  await t.land(() => t.reply('market load', [market('A', 0.4)]))
  await t.at(10)
  await t.trade('A')
  await t.at(13)
  // React runs the read's update twice in Strict Mode: both runs keep it.
  await t.land(
    () => t.broadcast('contract/A', { contract: { lastCommentTime: 5 } }),
    () => t.reply('market read', [market('A', 0.6)])
  )
  assert.equal(shown(view), 'A at 0.6')
  assert.equal(view.value.contract.lastCommentTime, 5)
  // The one read was enough.
  await t.at(20)
  assert.equal(t.out('market read'), 0)
})

test("the second of two trades shows when its read lands before the first's is rendered", async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [market('A', 0.4)]))
  // The user buys (40% to 60%); the read is slow. They buy again (to 70%):
  // that trade's read waits for the first to land.
  await t.at(10)
  await t.trade('A')
  await t.at(13)
  assert.equal(t.out('market read'), 1)
  await t.at(13.5)
  await t.trade('A')
  await t.at(17)
  assert.equal(t.out('market read'), 1)
  // Both reads land before React renders. A live update is queued first, so
  // React runs the reads' updates at that render, not as they're queued.
  await t.land(
    () => t.broadcast('contract/A', { contract: { lastCommentTime: 5 } }),
    () => t.reply('market read', [market('A', 0.6)]),
    () => t.reply('market read', [market('A', 0.7)])
  )
  // The second read can't be placed after what the first set, so the market
  // is read again.
  await t.at(19.1)
  await t.land(() => t.reply('market read', [market('A', 0.7)]))
  assert.equal(shown(view), 'A at 0.7')
})

test("a view back on a market shows the trade there, not a price kept from another market's live update", async () => {
  const t = setup()
  const [a, b] = [market('A', 0.4), market('B', 0.2)]
  // The view opens on B, and the user buys there: 20% to 60%. The page's
  // loads are slow throughout.
  const view = await t.marketView(b)
  await t.trade('B')
  // It moves to A, where a live update sets the price.
  await t.at(0.5)
  await view.show({ market: a })
  await t.at(1.2)
  await t.land(() => t.broadcast('contract/A', { contract: { prob: 0.5 } }))
  assert.equal(shown(view), 'A at 0.5')
  // Back on B, the trade's read lands.
  await t.at(1.5)
  await view.show({ market: b })
  await t.at(3)
  await t.land(() => t.reply('market read', [market('B', 0.6)]))
  // B is read again once a read can't be older than the move back.
  await t.at(3.6)
  await t.land(() => t.reply('market read', [market('B', 0.6)]))
  assert.equal(shown(view), 'B at 0.6')
})

test("a market view opened after the user's trade takes its own load, not an older one still out from a view closed before the trade", async () => {
  const t = setup()
  // A view opens at 0 s and closes; its load is still out.
  let view = await t.marketView(market('A', 0.4))
  await t.at(0.5)
  await view.close()
  // The user trades at 1 s, with no view open.
  await t.at(1)
  await t.trade('A')
  // A view opens at 5 s, after the trade's read was due: it loads anew.
  await t.at(5)
  view = await t.marketView(market('A', 0.4))
  await t.at(5.1)
  assert.equal(t.out('market load'), 2)
  // The first load lands, from before the trade: not the new view's.
  await t.land(() => t.reply('market load', [market('A', 0.4)]))
  assert.equal(shown(view), 'A at 0.4')
  // Then the new view's own.
  await t.at(5.2)
  await t.land(() => t.reply('market load', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.6')
  assert.equal(t.out('market read'), 0)
})

test('open orders opened again from memory: a cancelled order stays gone, and one cancelled meanwhile goes', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { createdTime: START - 1000 })
  let view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x, y]))
  assert.equal(listed(view), 'X, Y')
  // The user trades at 1 s: open orders are read again at 18 s.
  await t.at(1)
  await t.trade('M')
  // X is cancelled, and the list hears of it.
  await t.at(12)
  await t.land(() =>
    t.broadcast('contract/M/orders', { bets: [{ ...x, isCancelled: true }] })
  )
  assert.equal(listed(view), 'Y')
  // The list is closed. Y is cancelled: nothing hears of it.
  await t.at(13)
  await view.close()
  // Opened again, the list shows what memory holds. Its own load never
  // lands.
  await t.at(15)
  view = await t.openOrdersView('M')
  assert.equal(listed(view), 'Y')
  // The read after the trade gets a cached copy from 5 s, with both orders
  // open. What memory held may be newer, so the copy isn't used.
  await t.at(18)
  await t.land(() => t.reply('bets', [x, y], 18))
  assert.equal(listed(view), 'Y')
  // Orders are read again once a copy can't be older than the reopening.
  await t.at(31.1)
  await t.land(() => t.reply('bets', [], 31))
  assert.equal(listed(view), '')
})

test("the second of two orders shows in open orders when its read lands before the first's is rendered", async () => {
  const t = setup()
  const first = order('N1', { createdTime: START + 1000 })
  const second = order('N2', { createdTime: START + 3000 })
  const other = order('O', { userId: 'u2', createdTime: START + 20_500 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user places an order at 1 s and another at 3 s; no broadcast arrives.
  // Open orders are read at 18 s, slowly: the second order's read, due at
  // 20 s, waits for that one to land.
  await t.at(1)
  await t.trade('M')
  await t.at(3)
  await t.trade('M')
  await t.at(20.5)
  // Both reads land before React renders: a cached copy from before the
  // second order, then a newer one. Another trader's order arrives live
  // first, so React runs the reads' updates at that render.
  await t.land(
    () => t.broadcast('contract/M/orders', { bets: [other] }),
    () => t.reply('bets', [first]),
    () => t.reply('bets', [first, second])
  )
  assert.equal(listed(view), 'N1, O')
  // The second read can't be placed after what the first set, so orders are
  // read again.
  await t.at(36.6)
  await t.land(() => t.reply('bets', [first, second, other]))
  assert.equal(listed(view), 'N1, N2, O')
})

test("the user's trades list shows their cancel at once, and a read adds a missed trade without reopening the order", async () => {
  const t = setup()
  const bought = bet('T', { createdTime: START + 1000 })
  const placed = order('N', { createdTime: START + 1001 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // At 1 s the user buys and places an order; both broadcasts are missed.
  // Their trades are read again at 18 s.
  await t.at(1)
  await t.trade('M')
  assert.equal(listed(view), '')
  // They cancel the order: the cancel's reply shows it cancelled at once.
  await t.at(10)
  await t.trade('M', [placed])
  assert.equal(listed(view), 'N cancelled')
  // The read gets a cached copy from 5 s, with the order open.
  await t.at(18)
  await t.land(() => t.reply('bets', [bought, placed]))
  assert.equal(listed(view), 'T, N cancelled')
})

test('two trades whose reads run late, in a background tab, and share one read: the trade shows', async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [market('A', 0.4)]))
  // The user buys twice (40% to 60%, then 70%) and leaves the tab, whose
  // timers then run late: both refreshes go out at 20 s, and share one read.
  await t.at(10)
  await t.trade('A')
  await t.at(10.5)
  await t.trade('A')
  t.freezeTo(20)
  await t.at(20)
  assert.equal(t.out('market read'), 1)
  // The read lands, after a live update, so React runs both refreshes'
  // updates at one render.
  await t.land(
    () => t.broadcast('contract/A', { contract: { lastCommentTime: 5 } }),
    () => t.reply('market read', [market('A', 0.7)])
  )
  assert.equal(shown(view), 'A at 0.7')
})

test("a cancel stays shown in the user's trades when an older copy of the order is broadcast after it", async () => {
  const t = setup()
  const placed = order('N', { createdTime: START + 1000, fills: [{ a: 1 }] })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [placed]))
  // The user cancels: the reply holds the order with two fills.
  await t.at(10)
  await t.trade('M', [{ ...placed, fills: [{ a: 1 }, { a: 2 }] }])
  assert.equal(listed(view), 'N cancelled')
  // A broadcast sent before the cancel, with one fill, arrives after it.
  await t.at(10.5)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [placed] }))
  assert.equal(listed(view), 'N cancelled')
  assert.equal(view.value[0].fills.length, 2)
})

test('open orders keep the fills a read showed when an older copy is broadcast after it', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: open orders are read at 18 s, and X has two
  // fills by then.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  const twoFills = { ...x, fills: [{ a: 1 }, { a: 2 }] }
  await t.land(() => t.reply('bets', [twoFills]))
  assert.equal(view.value[0].fills.length, 2)
  // The broadcast of X's first fill arrives late.
  await t.land(() =>
    t.broadcast('contract/M/orders', { bets: [{ ...x, fills: [{ a: 1 }] }] })
  )
  assert.equal(view.value[0].fills.length, 2)
})

test("an order a read showed closed doesn't come back when an older copy is broadcast after it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: open orders are read at 18 s, and X is filled by
  // then.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', []))
  assert.equal(listed(view), '')
  // The broadcast of X's first fill arrives late.
  await t.land(() =>
    t.broadcast('contract/M/orders', { bets: [{ ...x, fills: [{ a: 1 }] }] })
  )
  assert.equal(listed(view), '')
})

// A multiple choice market, its answers given as [id, prob].
const multiMarket = (id, answers) => ({
  id,
  mechanism: 'cpmm-multi-2',
  outcomeType: 'MULTIPLE_CHOICE',
  answers: answers.map(([answerId, prob]) => ({
    id: answerId,
    contractId: id,
    prob,
  })),
})
const answerProb = (view, id) =>
  view.value.contract.answers.find((answer) => answer.id === id)?.prob

test("a trade shows in a view that hasn't rendered again since it mounted, when the page's load never lands", async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  // The page's load goes out and never lands (e.g. it failed).
  await t.at(0.1)
  assert.equal(t.out('market load'), 1)
  await t.at(10)
  await t.trade('A')
  await t.at(13)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.6')
})

test("a view mounted just after a trade shows it when the page's load never lands", async () => {
  const t = setup()
  await t.trade('A')
  await t.at(1)
  const view = await t.marketView(market('A', 0.4))
  await t.at(3)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  // The mount may be newer than that read: the market is read again.
  await t.at(3.1)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.6')
})

test('a trade shows when a page load that landed before the floor is rendered only as the read lands', async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  await t.at(0.1)
  await t.at(1)
  await t.trade('A')
  // The load lands at 1.5 s, and React doesn't render it before the read
  // lands at 4 s.
  await act(async () => {
    await t.at(1.5)
    t.reply('market load', [market('A', 0.4)])
    await settle()
    await t.at(4)
    t.reply('market read', [market('A', 0.6)])
    await settle()
  })
  assert.equal(shown(view), 'A at 0.6')
})

test("a new answer heard before a read's floor, but put in place after it, takes the read's price", async () => {
  const t = setup()
  const view = await t.marketView(multiMarket('A', [['a1', 0.5]]))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [multiMarket('A', [['a1', 0.5]])]))
  // The user trades at 1 s: the market is read at 4 s, with a floor of 2 s.
  await t.at(1)
  await t.trade('A')
  // A new answer arrives at 1.995 s, at 40%. A live update queued first
  // holds its update to the next render, 10 ms later.
  await t.at(1.995)
  await t.land(
    () => t.broadcast('contract/A', { contract: { lastCommentTime: 5 } }),
    () =>
      t.broadcast('contract/A/new-answer', {
        answer: { id: 'a2', contractId: 'A', prob: 0.4 },
      }),
    () => t.freezeTo(2.005)
  )
  assert.equal(answerProb(view, 'a2'), 0.4)
  // The read holds the answer at 70%: newer than the answer as it arrived.
  await t.at(4)
  await t.land(() =>
    t.reply('market read', [
      multiMarket('A', [
        ['a1', 0.3],
        ['a2', 0.7],
      ]),
    ])
  )
  assert.equal(answerProb(view, 'a2'), 0.7)
})

test("an answer whose creation is broadcast after an update of it shows that update, and takes the trade's read but for it", async () => {
  const t = setup()
  const view = await t.marketView(multiMarket('A', [['a1', 0.5]]))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [multiMarket('A', [['a1', 0.5]])]))
  // The user trades at 1 s: the market is read at 4 s.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // At 4.1 s answer a2 moves to 70%; its creation (at 40%) is broadcast
  // late, at 4.2 s.
  await t.at(4.1)
  await t.land(() =>
    t.broadcast('contract/A/updated-answers', {
      answers: [{ id: 'a2', prob: 0.7 }],
    })
  )
  await t.at(4.2)
  await t.land(() =>
    t.broadcast('contract/A/new-answer', {
      answer: { id: 'a2', contractId: 'A', prob: 0.4, text: 'Two' },
    })
  )
  assert.equal(answerProb(view, 'a2'), 0.7)
  // The read lands at 4.3 s with a2 at 70%, renamed: its name is taken.
  await t.at(4.3)
  await t.land(() =>
    t.reply('market read', [
      {
        ...multiMarket('A', [
          ['a1', 0.3],
          ['a2', 0.7],
        ]),
        answers: [
          { id: 'a1', contractId: 'A', prob: 0.3 },
          { id: 'a2', contractId: 'A', prob: 0.7, text: 'Two!' },
        ],
      },
    ])
  )
  const a2 = view.value.contract.answers.find((answer) => answer.id === 'a2')
  assert.equal(a2.prob, 0.7)
  assert.equal(a2.text, 'Two!')
})

test("an answer the view missed, brought by the trade's read, keeps the price a live update gave it after the read's floor", async () => {
  const t = setup()
  const view = await t.marketView(multiMarket('A', [['a1', 0.5]]))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [multiMarket('A', [['a1', 0.5]])]))
  // Answer a2 is added; its broadcast is missed. The user trades at 1 s: the
  // market is read at 4 s.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // At 4.1 s a2 moves to 70%: the view doesn't show a2.
  await t.at(4.1)
  await t.land(() =>
    t.broadcast('contract/A/updated-answers', {
      answers: [{ id: 'a2', prob: 0.7 }],
    })
  )
  // The read lands at 4.2 s with a2 at 40%, as it was when read.
  await t.at(4.2)
  await t.land(() =>
    t.reply('market read', [
      multiMarket('A', [
        ['a1', 0.3],
        ['a2', 0.4],
      ]),
    ])
  )
  assert.equal(answerProb(view, 'a1'), 0.3)
  assert.equal(answerProb(view, 'a2'), 0.7)
})

test("a read of one account's trades that lands while a switch back to it is suspended stays out of the other account's list", async () => {
  const t = setup()
  const bought = bet('T', { createdTime: START + 1000 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // u1 buys at 1 s and the broadcast is missed: their trades are read at
  // 18 s, slowly.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  // The view switches to account u2, whose list loads.
  await t.at(18.5)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [], 18.5))
  // A switch back to u1 renders, but suspends: React commits nothing.
  await t.at(19)
  await view.showSuspended({ userId: 'u1' })
  // u1's read lands.
  await t.land(() => t.reply('bets', [bought], 18))
  // u2's list, as another view of it starts from it, doesn't hold u1's
  // trade.
  const other = await t.tradesView('M', 'u2')
  assert.equal(listed(other), '')
})

test("a read of one market's open orders that lands while a move back to it is suspended stays out of the other market's list", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades on M at 1 s: open orders are read at 18 s, slowly.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  // The view moves to market N, whose load is slow. A move back to M
  // renders, but suspends.
  await t.at(18.5)
  await view.show({ marketId: 'N' })
  await t.at(19)
  await view.showSuspended({ marketId: 'M' })
  // M's read lands.
  await t.land(() => t.reply('bets', [x], 18))
  // N's list, as another view of it starts from it, doesn't hold M's order.
  const other = await t.openOrdersView('N')
  assert.equal(listed(other), '')
})

test("a read of open orders for a market the view left isn't taken again", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  // The view moves to N, whose orders load before M's read lands.
  await t.at(18.5)
  await view.show({ marketId: 'N' })
  await t.land(() => t.reply('bets', [], 18.5))
  await t.at(19)
  await t.land(() => t.reply('bets', [x], 18))
  // M isn't read again.
  await t.at(40)
  assert.equal(t.out('bets'), 0)
  assert.equal(listed(view), '')
})

test("the user's trades keep a fill heard before their order showed, when a read holds the order unfilled", async () => {
  const t = setup()
  const placed = order('N', { createdTime: START + 1000 })
  const view = await t.tradesView('M', 'u1')
  // The page's load goes out, and is slow. At 1 s the user places an order,
  // and its broadcast is missed.
  await t.at(1)
  await t.trade('M')
  // At 3 s the order fills. The list doesn't show it yet.
  await t.at(3)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...placed, amount: 25, fills: [{ a: 1 }] }],
    })
  )
  // At 4 s the load lands, with the order unfilled.
  await t.at(4)
  await t.land(() => t.reply('bets', [placed]))
  // The read after the trade gets a cached copy from 2 s, also unfilled.
  await t.at(18)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(view.value[0].fills.length, 1)
})

test("the user's trades keep the fills and the close a read showed when an older copy is broadcast after it", async () => {
  const t = setup()
  const placed = order('N', { createdTime: START + 500, fills: [{ a: 1 }] })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [placed]))
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() =>
    t.reply('bets', [
      { ...placed, fills: [{ a: 1 }, { a: 2 }], isCancelled: true },
    ])
  )
  await t.land(() => t.broadcast('contract/M/orders', { bets: [placed] }))
  assert.equal(listed(view), 'N cancelled')
  assert.equal(view.value[0].fills.length, 2)
})

test("an order broadcast for an order the user's trades don't show leaves the list as it was", async () => {
  const t = setup()
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [bet('T')]))
  const before = view.value
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [order('O', { userId: 'u2' })],
    })
  )
  assert.equal(view.value, before)
})

test("an order the user cancelled doesn't come back to open orders when a fill sent before the cancel is broadcast after it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(5)
  await t.trade('M', [{ ...x, isCancelled: true }])
  assert.equal(listed(view), '')
  await t.at(5.3)
  await t.land(() =>
    t.broadcast('contract/M/orders', { bets: [{ ...x, fills: [{ a: 1 }] }] })
  )
  assert.equal(listed(view), '')
})

test("an order a read showed closed doesn't come back to open orders opened again when an older copy is broadcast", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  let view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: open orders are read at 18 s, and X is filled by
  // then.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', []))
  assert.equal(listed(view), '')
  // The list is closed and opened again; its load also finds X gone.
  await view.close()
  await t.at(19)
  view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [], 19))
  // The broadcast of X's first fill arrives late.
  await t.at(20)
  await t.land(() =>
    t.broadcast('contract/M/orders', { bets: [{ ...x, fills: [{ a: 1 }] }] })
  )
  assert.equal(listed(view), '')
})

test("a read of one account's trades that lands just after a switch back to it, before its list is restored, keeps the other account's trades out", async () => {
  const t = setup()
  const bought = bet('T', { createdTime: START + 1000 })
  const theirs = bet('U', { userId: 'u2', createdTime: START + 500 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // u1 buys at 1 s and the broadcast is missed: their trades are read at
  // 18 s, slowly.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  // The view switches to account u2, whose list loads.
  await t.at(19)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [theirs], 19))
  assert.equal(listed(view), 'U')
  // It switches back to u1. u1's read lands once React has committed that,
  // before the list stored for u1 is restored.
  await t.at(20)
  await view.showAndPaint({ userId: 'u1' }, () => t.reply('bets', [bought], 18))
  assert.equal(listed(view), 'T')
  // The read changed only this view: the next view of u1's trades starts
  // from what's stored (as on main), and its own load shows T.
  const other = await t.tradesView('M', 'u1')
  assert.equal(listed(other), '')
  while (t.out('bets')) await t.land(() => t.reply('bets', [bought], 20))
  assert.equal(listed(other), 'T')
})

test("a cancel the user's trades list neither shows nor takes leaves it as it was", async () => {
  const t = setup()
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [bet('T')]))
  const before = view.value
  // The signed-in account, u2, cancels its own order on the market.
  await t.trade('M', [order('O', { userId: 'u2' })])
  assert.equal(view.value, before)
})

test('a filled order the user cancels too late shows filled in their trades, not cancelled', async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [x]))
  // X's last fill is heard first. The cancel's reply, read before the cancel
  // was queued, holds fewer fills.
  await t.at(5)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  await t.trade('M', [{ ...x, isCancelled: true }])
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].isFilled, true)
})

test('an order a read showed closed stays out of open orders opened again whose load holds an older copy', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  let view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: open orders are read at 18 s, and X is filled by
  // then.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', []))
  assert.equal(listed(view), '')
  // The list is closed and opened again; its load gets a cached copy with X
  // open.
  await view.close()
  await t.at(19)
  view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x], 19))
  assert.equal(listed(view), '')
  // X's fill is broadcast late: the list stays as it is.
  await t.at(20)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  assert.equal(listed(view), '')
})

test("a market's open orders load landing after the view moved to another market stays out of it, and the order's fills still show back on its market", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  // M's load is slow. The view moves to market N, whose load lands first.
  await t.at(0.5)
  await view.show({ marketId: 'N' })
  await t.land(() => t.reply('bets', [], 0.5))
  await t.land(() => t.reply('bets', [x], 0))
  assert.equal(listed(view), '')
  // The user trades on N: its orders are read at 18 s, and none are open.
  await t.at(1)
  await t.trade('N')
  await t.at(18)
  await t.land(() => t.reply('bets', [], 18))
  // Back on M, X loads, then fills in part.
  await t.at(19)
  await view.show({ marketId: 'M' })
  await t.land(() => t.reply('bets', [x], 19))
  assert.equal(listed(view), 'X')
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 10, fills: [{ a: 1 }] }],
    })
  )
  assert.equal(view.value[0].fills.length, 1)
})

test("an order the user cancelled doesn't come back to open orders opened again when a fill sent before the cancel is broadcast after it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  let view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(5)
  await t.trade('M', [{ ...x, isCancelled: true }])
  assert.equal(listed(view), '')
  // The list is closed and opened again; its load finds X gone.
  await view.close()
  await t.at(6)
  view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [], 6))
  // The fill, sent before the cancel, is broadcast after it.
  await t.at(7)
  await t.land(() =>
    t.broadcast('contract/M/orders', { bets: [{ ...x, fills: [{ a: 1 }] }] })
  )
  assert.equal(listed(view), '')
})

test("a second open orders view drops an order another view's read found closed, and the cancel's reply for it keeps it out", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  // One view (e.g. the trade panel) shows X.
  const first = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: open orders are read at 18 s. X fills at 5 s,
  // and nothing hears of it.
  await t.at(1)
  await t.trade('M')
  // A second view opens at 10 s, from memory with X. Its load is a cached
  // copy from before the fill.
  await t.at(10)
  const second = await t.openOrdersView('M')
  await t.at(10.2)
  await t.land(() => t.reply('bets', [x], 10))
  // The read at 18 s finds X gone: it's closed. The second view can't place
  // the read after its load, but drops X too.
  await t.at(18)
  await t.land(() => t.reply('bets', [], 18))
  assert.equal(listed(first), '')
  assert.equal(listed(second), '')
  // The user cancels X (e.g. from a list not yet updated). The reply holds
  // it filled.
  await t.at(20)
  await t.trade('M', [
    { ...x, fills: [{ a: 1 }], isFilled: true, isCancelled: true },
  ])
  assert.equal(listed(second), '')
})

test('an order heard filled stays out of open orders opened again whose load holds an older copy', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  let view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(5)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  assert.equal(listed(view), '')
  // The list is closed and opened again; its load gets a cached copy with X
  // open.
  await view.close()
  await t.at(6)
  view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x], 6))
  assert.equal(listed(view), '')
})

test("a read of one market's open orders that lands just after a move back to it, before its orders are restored, keeps another market's order out", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const z = order('Z', { createdTime: START + 10_000 })
  const y = order('Y', { contractId: 'N', createdTime: START + 19_000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades on M at 1 s: open orders are read at 18 s, slowly. Z is
  // placed on M at 10 s, and the list hears of it.
  await t.at(1)
  await t.trade('M')
  await t.at(10)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [z] }))
  assert.equal(listed(view), 'X, Z')
  await t.at(18)
  // The view moves to N, whose load is slow; Y is placed on N at 19 s.
  await t.at(18.5)
  await view.show({ marketId: 'N' })
  await t.at(19)
  await t.land(() => t.broadcast('contract/N/orders', { bets: [y] }))
  assert.equal(listed(view), 'Y')
  // It moves back to M. M's read, holding the copy from before Z, lands once
  // React has committed that, before its effects run.
  await t.at(20)
  await view.showAndPaint({ marketId: 'M' }, () => t.reply('bets', [x], 18))
  assert.equal(listed(view), 'X, Z')
  // So does the next view of M's orders, starting from what's stored.
  const other = await t.openOrdersView('M')
  assert.equal(listed(other), 'X, Z')
})

test("a read of one account's trades that lands just after a switch back to it, before its list is restored, keeps the trade it showed", async () => {
  const t = setup()
  const bought = bet('T', { createdTime: START + 1000 })
  const later = bet('L', { createdTime: START + 18_500 })
  const theirs = bet('U', { userId: 'u2', createdTime: START + 500 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // u1 buys at 1 s and the broadcast is missed: their trades are read at
  // 18 s, slowly. Another trade of theirs, at 18.5 s, is heard.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.at(18.5)
  await t.land(() => t.broadcast('contract/M/new-bet', { bets: [later] }))
  assert.equal(listed(view), 'L')
  // The view switches to account u2, whose list loads.
  await t.at(19)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [theirs], 19))
  assert.equal(listed(view), 'U')
  // It switches back to u1. u1's read, from before L, lands once React has
  // committed that, before its effects run.
  await t.at(20)
  await view.showAndPaint({ userId: 'u1' }, () => t.reply('bets', [bought], 18))
  assert.equal(listed(view), 'T, L')
  // The read changed only this view: the next view of u1's trades starts
  // from what's stored (L, heard live), and its own load shows T too.
  const other = await t.tradesView('M', 'u1')
  assert.equal(listed(other), 'L')
  while (t.out('bets')) await t.land(() => t.reply('bets', [bought, later], 20))
  assert.equal(listed(other), 'T, L')
})

test('an order whose cancel was answered while no open orders list was mounted stays out of one opened after', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  let view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The list is closed at 1 s; the cancel's reply comes at 2 s.
  await t.at(1)
  await view.close()
  await t.at(2)
  await t.trade('M', [{ ...x, isCancelled: true }])
  // Opened again at 3 s, from memory: X is gone, and stays gone when the
  // list's load gets a cached copy with X open.
  await t.at(3)
  view = await t.openOrdersView('M')
  assert.equal(listed(view), '')
  await t.land(() => t.reply('bets', [x], 3))
  assert.equal(listed(view), '')
})

test('an order broadcast for the market a view just left, before its subscription moves, stays out of the market it shows', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { contractId: 'N', createdTime: START + 2000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(1)
  await view.show({ marketId: 'N' })
  await t.at(2)
  // Back on M: Y, placed on N, is broadcast once React has committed the
  // move, before the subscription moves with it.
  await view.showAndPaint({ marketId: 'M' }, () =>
    t.broadcast('contract/N/orders', { bets: [y] })
  )
  assert.equal(listed(view), 'X')
  const other = await t.openOrdersView('M')
  assert.equal(listed(other), 'X')
})

test("a trade broadcast after a switch to another account on the same market goes into that account's list", async () => {
  const t = setup()
  const theirs = bet('U', { userId: 'u2', createdTime: START + 500 })
  const more = bet('V', { userId: 'u2', createdTime: START + 2000 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // The view switches to u2 on the same market: its subscription stays.
  await t.at(1)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [theirs], 1))
  assert.equal(listed(view), 'U')
  await t.at(2)
  await t.land(() => t.broadcast('contract/M/new-bet', { bets: [more] }))
  assert.equal(listed(view), 'U, V')
})

test("a second open orders view's read of an older cached copy leaves out an order another view's read showed closed", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const first = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s. A second view mounts at 10 s and loads X open.
  await t.at(1)
  await t.trade('M')
  await t.at(10)
  const second = await t.openOrdersView('M')
  await t.at(10.2)
  await t.land(() => t.reply('bets', [x], 10))
  // The first view's read at 18 s is fresh: X closed at 17 s. The second
  // view drops it too. Its load was at or after its floor, so it reads again
  // later.
  await t.at(18)
  await t.land(() => t.reply('bets', [], 18))
  assert.equal(listed(first), '')
  assert.equal(listed(second), '')
  // Its read at 26.3 s gets a cached copy from 12 s, with X open.
  await t.at(26.3)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x], 26))
  assert.equal(listed(second), '')
})

test('a trade another view stores as a view moves to its market, before its effects run, stays in both lists', async () => {
  const t = setup()
  const bought = bet('T', { createdTime: START + 2000 })
  const first = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // Rendered again with nothing pending: React runs the first view's next
  // update as it's set, not when it next renders.
  await first.show({ userId: 'u1' })
  const second = await t.tradesView('N', 'u1')
  await t.land(() => t.reply('bets', []))
  // The second view moves to M. Once React has committed that, before its
  // effects run, the first view hears of the user's trade T.
  await t.at(2)
  await second.showAndPaint({ userId: 'u1', marketId: 'M' }, () =>
    t.broadcast('contract/M/new-bet', { bets: [bought] })
  )
  assert.equal(listed(first), 'T')
  // The second view's load gets a cached copy from before T.
  await t.land(() => t.reply('bets', [], 2))
  assert.equal(listed(second), 'T')
  // So does the next view of M's trades, starting from what's stored.
  const third = await t.tradesView('M', 'u1')
  assert.equal(listed(third), 'T')
})

test("a cancel a trades list hears as it moves to a market, before its effects run, stays when another view stores that market's trades meanwhile", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = bet('Y', { createdTime: START + 2000 })
  const other = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [x]))
  // Rendered again with nothing pending: React runs the other view's next
  // update as it's set, not when it next renders.
  await other.show({ userId: 'u1' })
  const view = await t.tradesView('N', 'u1')
  await t.land(() => t.reply('bets', []))
  // At 2 s the view moves to M, from what's stored: X open. Once React has
  // committed that, before its effects run, the other view hears of the
  // user's bet Y (made in another tab) and stores it; then the reply to the
  // user's cancel of X lands.
  await t.at(2)
  await view.showAndPaint({ userId: 'u1', marketId: 'M' }, () => {
    t.broadcast('contract/M/new-bet', { bets: [y] })
    t.tradeReply('M', [x])
  })
  assert.equal(listed(view), 'X cancelled')
  assert.equal(listed(other), 'X cancelled, Y')
  // The view's own load of M lands.
  await t.land(() => t.reply('bets', [{ ...x, isCancelled: true }, y]))
  assert.equal(listed(view), 'X cancelled, Y')
})

test("a trade the user's trades read recovered stays after a render React dropped, when a live update follows", async () => {
  const t = setup()
  const bought = bet('T', { createdTime: START + 1000 })
  const z = bet('Z', { createdTime: START + 21_000 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // The user buys at 1 s; its broadcast is missed. The read at 18 s finds it
  // (only this view shows it: nothing is stored).
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', [bought], 18))
  assert.equal(listed(view), 'T')
  // At 20 s the view is rendered for N in a transition that suspends, which
  // React drops when the view is rendered for M again.
  await t.at(20)
  await view.showSuspended({ userId: 'u1', marketId: 'N' })
  await view.show({ userId: 'u1' })
  assert.equal(listed(view), 'T')
  // At 21 s the user's bet Z, made in another tab, is broadcast.
  await t.at(21)
  await t.land(() => t.broadcast('contract/M/new-bet', { bets: [z] }))
  assert.equal(listed(view), 'T, Z')
})

test('open orders hidden by Suspense while their first load is out show that load when they show again', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  assert.equal(t.out('bets'), 1)
  // Hidden at 1 s; the load lands at 2 s; shown again at 3 s.
  await t.at(1)
  await view.show({ marketId: 'M', suspend: true })
  await t.at(2)
  await t.land(() => t.reply('bets', [x]))
  await t.at(3)
  await view.show({ marketId: 'M' })
  assert.equal(listed(view), 'X')
})

test('open orders shown again after Suspense hid them take the read of a trade made while hidden at once', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { createdTime: START + 2000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // Hidden at 1 s. The user places Y at 2 s, its broadcast missed.
  await t.at(1)
  await view.show({ marketId: 'M', suspend: true })
  await t.at(2)
  await t.trade('M')
  // Shown again at 30 s: the trade's read goes out then and lands with Y.
  await t.at(30)
  await view.show({ marketId: 'M' })
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x, y], 30))
  assert.equal(listed(view), 'X, Y')
  await t.at(60)
  assert.equal(t.out('bets'), 0)
})

test("an open orders load that lands out of order adds its fills to the view only: what's stored keeps the orders a newer load stored", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const filledPart = {
    ...x,
    amount: 50,
    shares: 125,
    fills: [{ amount: 50, shares: 125, timestamp: START + 2000 }],
  }
  const y = order('Y', { userId: 'u2', createdTime: START + 2500 })
  // A's first load, sent at 0 s, is slow. A is hidden at 0.5 s and shown at
  // 0.6 s; that load lands first, with X.
  const a = await t.openOrdersView('M')
  await t.at(0.5)
  await a.show({ marketId: 'M', visible: false })
  await t.at(0.6)
  await a.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [x], 0.6))
  assert.equal(listed(a), 'X')
  // X half fills at 2 s and Y is placed at 2.5 s, both unheard. At 3 s view
  // B loads them and stores them.
  await t.at(3)
  const b = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [filledPart, y], 3))
  assert.equal(listed(b), 'X, Y')
  // At 4 s A's first load lands, with the same: out of order, it adds only
  // X's fill to what A shows.
  await t.at(4)
  await t.land(() => t.reply('bets', [filledPart, y]))
  assert.equal(listed(a), 'X')
  assert.equal(a.value[0].amount, 50)
  // A view opened next starts from what B stored.
  const c = await t.openOrdersView('M')
  assert.equal(listed(c), 'X, Y')
})

test("an open orders load that lands out of order keeps the fill it holds for an order the view doesn't show, for the read that brings it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const filledPart = {
    ...x,
    amount: 50,
    shares: 125,
    fills: [{ amount: 50, shares: 125, timestamp: START + 2000 }],
  }
  // The view's first load, sent at 0 s, is slow. The page is hidden at 0.3 s
  // and shown at 0.4 s; the last load lands first, with no orders.
  const view = await t.openOrdersView('M')
  await t.at(0.3)
  await view.show({ marketId: 'M', visible: false })
  await t.at(0.4)
  await view.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [], 0.4))
  assert.equal(listed(view), '')
  // The user places X at 1 s; it half fills at 2 s. Neither is heard.
  await t.at(1)
  await t.trade('M')
  // At 18.1 s the first load lands, out of order, with X half filled.
  await t.at(18.1)
  await t.land(() => t.reply('bets', [filledPart]))
  assert.equal(listed(view), '')
  // The trade's read, sent at 18 s, lands at 18.2 s with a cached copy of X
  // from before the fill.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 50)
})

test("an open orders load that lands out of order keeps the fill it holds for an order the view doesn't show when another such load, on a book of over 1,000 orders, follows it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const filledPart = {
    ...x,
    amount: 50,
    shares: 125,
    fills: [{ amount: 50, shares: 125, timestamp: START + 2000 }],
  }
  const others = Array.from({ length: 1000 }, (_, i) =>
    order(`O${i}`, { userId: 'u2', createdTime: START - 5000 + i })
  )
  // Three loads go out (the page hidden and shown at 0.2 s and 0.4 s); the
  // last lands first, with no orders.
  const view = await t.openOrdersView('M')
  await t.at(0.2)
  await view.show({ marketId: 'M', visible: false })
  await view.show({ marketId: 'M', visible: true })
  await t.at(0.4)
  await view.show({ marketId: 'M', visible: false })
  await view.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [], 0.4))
  assert.equal(listed(view), '')
  // The user places X at 1 s; it half fills at 2 s. Neither is heard.
  await t.at(1)
  await t.trade('M')
  // At 18.1 s the first load lands, out of order, with X half filled; at
  // 18.15 s the second, without X.
  await t.at(18.1)
  await t.land(() => t.reply('bets', [...others, filledPart]))
  await t.at(18.15)
  await t.land(() => t.reply('bets', others, 0.2))
  assert.equal(listed(view), '')
  // The trade's read lands at 18.2 s with a cached copy of X from before the
  // fill.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 50)
})

test('an open orders load that lands so late that the orders closed since it started may be forgotten adds only its fills, and orders are loaded again', async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user places X at 1 s, unheard: the trade's read shows it at 18 s.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(view), 'X')
  // The page is shown again at 20 s: that load is slow.
  await t.at(20)
  await view.show({ marketId: 'M', visible: false })
  await view.show({ marketId: 'M', visible: true })
  // X fills at 24 s, and the view hears it.
  await t.at(24)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  assert.equal(listed(view), '')
  // Another order closes at 146 s: X's close is forgotten then.
  await t.at(146)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...y, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // A 20 s load lands at 147 s with X open: it doesn't bring X back. The
  // other load from then is still out: no load is sent yet.
  await t.at(147)
  await t.land(() => t.reply('bets', [x], 20))
  assert.equal(listed(view), '')
  assert.equal(t.out('bets'), 1)
  // That one lands with X open too: orders are loaded again.
  await t.land(() => t.reply('bets', [x], 20))
  assert.equal(listed(view), '')
  await t.at(147.1)
  await t.land(() => t.reply('bets', [], 147))
  assert.equal(listed(view), '')
})

test("open orders shown again long after Suspense hid them, their trade's read still out, read again from then: that read would be too old to place", async () => {
  const t = setup()
  const placed = order('N', { createdTime: START + 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user places N at 1 s, its broadcast missed: orders are read at 18 s.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  assert.equal(t.out('bets'), 1)
  // Hidden at 19 s; shown again at 150 s with the 18 s read still out. It
  // lands at 151 s, too old to place: a read from the reveal goes out then
  // (the views' shared reads go one at a time).
  await t.at(19)
  await view.show({ marketId: 'M', suspend: true })
  await t.at(150)
  await view.show({ marketId: 'M' })
  await t.at(151)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(view), '')
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [placed], 151))
  assert.equal(listed(view), 'N')
})

test("an open orders read after the user's trade that lands too late to place is taken again, once", async () => {
  const t = setup()
  const placed = order('N', { createdTime: START + 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  // The 18 s read lands at 140 s: too old to place, so orders are read again.
  await t.at(140)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(view), '')
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [placed], 140))
  assert.equal(listed(view), 'N')
})

test('an open orders load that lands minutes later shows its orders when no close of the market has been forgotten since it started', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.at(300)
  await t.land(() => t.reply('bets', [x]))
  assert.equal(listed(view), 'X')
  assert.equal(t.out('bets'), 0)
})

test('open orders hidden by Suspense drop an order learnt closed while hidden, though that close is forgotten by the time they show again', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const z = order('Z', { userId: 'u2', createdTime: START + 200_000 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x, y]))
  assert.equal(listed(book), 'X, Y')
  // Hidden at 1 s. At 2 s the user's trades load, with X filled.
  await t.at(1)
  await book.show({ marketId: 'M', suspend: true })
  await t.at(2)
  await t.tradesView('M', 'u1')
  await t.land(() =>
    t.reply(
      'bets',
      [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
      2
    )
  )
  // Y fills at 145 s, heard: X's close is forgotten then.
  await t.at(145)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...y, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // Shown again at 146 s: X is gone, and stays gone when Z is placed.
  await t.at(146)
  await book.show({ marketId: 'M' })
  assert.equal(listed(book), '')
  await t.land(() => t.broadcast('contract/M/orders', { bets: [z] }))
  assert.equal(listed(book), 'Z')
})

test("a market view whose page load failed loads again, though another view's earlier load of the market lands", async () => {
  const t = setup()
  // A view loads A at 0 s; another, mounted at 0.2 s, loads it again.
  const first = await t.marketView(market('A', 0.4))
  await t.at(0.2)
  const second = await t.marketView(market('A', 0.4))
  await t.at(0.3)
  assert.equal(t.out('market load'), 2)
  // The second load fails; the first lands, answering the first view only.
  await t.land(() => t.fail('market load', 0.2))
  await t.at(0.4)
  await t.land(() => t.reply('market load', [market('A', 0.5)]))
  assert.equal(shown(first), 'A at 0.5')
  assert.equal(shown(second), 'A at 0.4')
  // The failed load is sent again a second later.
  await t.at(1.4)
  await t.land(() => t.reply('market load', [market('A', 0.5)], 1.3))
  assert.equal(shown(second), 'A at 0.5')
  reported.splice(0)
})

test("an open orders view moved to a market it has no orders for takes the trade's read there, whatever the last market's loads", async () => {
  const t = setup()
  const placed = order('N', { contractId: 'B', createdTime: START + 1000 })
  // The view shows market A; its load lands at 16 s.
  const view = await t.openOrdersView('A')
  // The user places an order on B at 1 s: B's orders are read at 18 s.
  await t.at(1)
  await t.trade('B')
  await t.at(16)
  await t.land(() => t.reply('bets', []))
  // The view moves to B at 17 s; B's own load never lands.
  await t.at(17)
  await view.show({ marketId: 'B' })
  await t.at(18)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(view), 'N')
  // Only B's own load is still out.
  assert.equal(t.out('bets'), 1)
})

test("an open orders load that lands out of order keeps the fill it holds for an order the view doesn't show, for a later load that brings it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const filledPart = {
    ...x,
    amount: 50,
    shares: 125,
    fills: [{ amount: 50, shares: 125, timestamp: START + 2000 }],
  }
  // As above: the first load is slow, the last lands first with no orders.
  const view = await t.openOrdersView('M')
  await t.at(0.3)
  await view.show({ marketId: 'M', visible: false })
  await t.at(0.4)
  await view.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [], 0.4))
  // X is placed at 1 s and half fills at 2 s, unheard. At 5 s the first load
  // lands, out of order, with X half filled.
  await t.at(5)
  await t.land(() => t.reply('bets', [filledPart]))
  assert.equal(listed(view), '')
  // The page is hidden and shown again at 6 s: that load lands in order, with
  // a cached copy of X from before the fill.
  await t.at(6)
  await view.show({ marketId: 'M', visible: false })
  await view.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [x], 6))
  await t.land(() => t.reply('bets', [x], 6))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 50)
})

test("an open orders load that lands out of order keeps the fill it holds for an order the view doesn't show, minutes later, for a load still out that brings it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const filledPart = {
    ...x,
    amount: 50,
    shares: 125,
    fills: [{ amount: 50, shares: 125, timestamp: START + 2000 }],
  }
  // As above: the first load is slow, so is the one from 0.3 s, and the last
  // lands first with no orders.
  const view = await t.openOrdersView('M')
  await t.at(0.3)
  await view.show({ marketId: 'M', visible: false })
  await t.at(0.4)
  await view.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [], 0.4))
  // X is placed at 1 s and half fills at 2 s, unheard. At 5 s the first load
  // lands, out of order, with X half filled.
  await t.at(5)
  await t.land(() => t.reply('bets', [filledPart]))
  assert.equal(listed(view), '')
  // The page is hidden and shown again at 6 s: those loads are slow too.
  await t.at(6)
  await view.show({ marketId: 'M', visible: false })
  await view.show({ marketId: 'M', visible: true })
  // At 150 s the load from 0.3 s lands, out of order, with no orders; then
  // those from 6 s land with a cached copy of X from before the fill.
  await t.at(150)
  await t.land(() => t.reply('bets', [], 0.3))
  await t.land(() => t.reply('bets', [x], 6))
  await t.land(() => t.reply('bets', [x], 6))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 50)
  // The first load, out of order, held X open when the view didn't show it:
  // orders were read again 16 s after it landed. That read is cached from
  // before the fill too, and lands too late to place against live updates:
  // orders are read again.
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x], 21))
  assert.equal(view.value[0].amount, 50)
  assert.equal(t.out('bets'), 0)
  await t.at(166.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x], 166))
  assert.equal(view.value[0].amount, 50)
})

test('open orders hidden by Suspense drop an order learnt closed while hidden after another update was queued, though that close is forgotten by the time they show again', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const z = order('Z', { userId: 'u2', createdTime: START + 1500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x, y]))
  // Hidden at 1 s. At 2 s Z is placed, heard: React runs that update as the
  // book shows again. Then the user's trades load, with X filled.
  await t.at(1)
  await book.show({ marketId: 'M', suspend: true })
  await t.at(2)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [z] }))
  await t.tradesView('M', 'u1')
  await t.land(() =>
    t.reply(
      'bets',
      [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
      2
    )
  )
  // Y fills at 145 s, heard: X's close is forgotten then.
  await t.at(145)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...y, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // Shown again at 146 s: Z, not X.
  await t.at(146)
  await book.show({ marketId: 'M' })
  assert.equal(listed(book), 'Z')
})

test("an open orders load holding an order open whose close is forgotten after it lands, before React runs its update, doesn't show it", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const v = order('V', { userId: 'u2', createdTime: START - 500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x, y]))
  // Hidden and shown again at 1 s: those loads are slow.
  await t.at(1)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // X fills at 2 s, heard.
  await t.at(2)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  assert.equal(listed(book), 'Y')
  // Another account's trades list loads at 100 s, slowly.
  await t.at(100)
  await t.tradesView('M', 'u2')
  // At 125 s, before React renders: Y part fills (heard), a load from 1 s
  // lands with a cached copy of X open, and the trades load lands with V
  // filled, which forgets X's close.
  await t.at(125)
  await t.land(
    () =>
      t.broadcast('contract/M/orders', {
        bets: [{ ...y, amount: 30, fills: [{ a: 1 }] }],
      }),
    () => t.reply('bets', [x, y], 1),
    () =>
      t.reply(
        'bets',
        [{ ...v, amount: 100, fills: [{ a: 1 }], isFilled: true }],
        100
      )
  )
  assert.equal(listed(book), 'Y')
  assert.equal(book.value[0].amount, 30)
})

test('an open orders load keeps the fill a dropped load held when that fill is forgotten after it lands, before React runs its update', async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const w = order('W', { userId: 'u2', createdTime: START + 140_000 })
  const filledPart = {
    ...x,
    amount: 50,
    shares: 125,
    fills: [{ amount: 50, shares: 125, timestamp: START + 2000 }],
  }
  // As above: the first load is slow, so is the one from 0.3 s, and the last
  // lands first with no orders.
  const view = await t.openOrdersView('M')
  await t.at(0.3)
  await view.show({ marketId: 'M', visible: false })
  await t.at(0.4)
  await view.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [], 0.4))
  // At 5 s the first load lands, out of order, with X half filled.
  await t.at(5)
  await t.land(() => t.reply('bets', [filledPart]))
  // Hidden and shown again at 6 s: those loads are slow too.
  await t.at(6)
  await view.show({ marketId: 'M', visible: false })
  await view.show({ marketId: 'M', visible: true })
  // At 150 s, before React renders: W is placed (heard), the loads from 6 s
  // land with a cached copy of X from before the fill, then the load from
  // 0.3 s lands out of order: no load is out, so the half fill it kept is
  // dropped.
  await t.at(150)
  await t.land(
    () => t.broadcast('contract/M/orders', { bets: [w] }),
    () => t.reply('bets', [x], 6),
    () => t.reply('bets', [x], 6),
    () => t.reply('bets', [], 0.3)
  )
  const shownX = view.value.find((bet) => bet.id === 'X')
  assert.equal(shownX.amount, 50)
})

test('an open orders load that lands too late to place, after the later loads failed, loads again', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const v = order('V', { userId: 'u2', createdTime: START - 500 })
  const book = await t.openOrdersView('M')
  // Hidden and shown again at 1 s; those loads fail at 5 s.
  await t.at(1)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  await t.at(5)
  await t.land(() => t.fail('bets', 1))
  await t.land(() => t.fail('bets', 1))
  // X fills at 6 s; V at 130 s, which forgets X's close. Both heard.
  await t.at(6)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  await t.at(130)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...v, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // The first load lands at 131 s with X and Y open: it can't be placed, and
  // orders are loaded again.
  await t.at(131)
  await t.land(() => t.reply('bets', [x, y]))
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [y], 131))
  assert.equal(listed(book), 'Y')
  reported.splice(0)
})

test('an open orders load that lands too late to place while later loads are out loads again when they fail', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const v = order('V', { userId: 'u2', createdTime: START - 500 })
  const book = await t.openOrdersView('M')
  // Hidden and shown again at 1 s: those loads are slow.
  await t.at(1)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // X fills at 6 s; V at 130 s, which forgets X's close. Both heard.
  await t.at(6)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  await t.at(130)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...v, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // The first load lands at 131 s with X and Y open: it can't be placed.
  // The later loads are out: they decide.
  await t.at(131)
  await t.land(() => t.reply('bets', [x, y]))
  assert.equal(t.out('bets'), 2)
  // They fail at 132 s: orders are loaded again, once.
  await t.at(132)
  await t.land(() => t.fail('bets', 1))
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.fail('bets', 1))
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [y], 132))
  assert.equal(listed(book), 'Y')
  reported.splice(0)
})

test('an open orders load out for over a day, landing with an order whose close was forgotten meanwhile, adds only its fills and loads again', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const v = order('V', { userId: 'u2', createdTime: START - 500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x, y]))
  // X fills at 1 s, heard.
  await t.at(1)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // Hidden and shown again at 10 s: those loads may hold a copy cached
  // before X filled, and they're slow.
  await t.at(10)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // V fills a day later, heard: X's close is forgotten.
  await t.at(86_405)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...v, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // The loads from 10 s land with X open: X stays gone, and orders are
  // loaded again.
  await t.land(() => t.reply('bets', [x, y], 10))
  await t.land(() => t.reply('bets', [x, y], 10))
  assert.equal(listed(book), 'Y')
  assert.equal(t.out('bets'), 1)
})

test('a market view whose page load failed, closed before the load is sent again, sends nothing', async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  await t.at(0.1)
  await t.land(() => t.fail('market load'))
  await t.at(0.5)
  await view.close()
  await t.at(1.2)
  assert.equal(t.out('market load'), 0)
  reported.splice(0)
})

test('whether two accounts hold a position on a market, asked at once, is loaded for each account apart', async () => {
  const t = setup()
  const a = await t.positionFlagView('M', 'A')
  const b = await t.positionFlagView('M', 'B')
  await t.at(0.1)
  assert.equal(t.out('positions of A'), 1)
  assert.equal(t.out('positions of B'), 1)
  await t.land(() => t.reply('positions of A', ['M']))
  assert.equal(a.value, true)
  assert.equal(b.value, false)
  await t.land(() => t.reply('positions of B', []))
  assert.equal(b.value, false)
})

test("a failed load of whether one account holds a position, sent again after a view moved to another account, doesn't answer that view", async () => {
  const t = setup()
  // Two views load whether A holds a position on M; the load fails.
  const stays = await t.positionFlagView('M', 'A')
  const moves = await t.positionFlagView('M', 'A')
  await t.at(0.1)
  await t.land(() => t.fail('positions of A'))
  // One moves to account B at 0.2 s; B's load is slow.
  await t.at(0.2)
  await moves.show({ userId: 'B' })
  // A's load goes again at 1.1 s and lands, with M.
  await t.at(1.2)
  await t.land(() => t.reply('positions of A', ['M']))
  assert.equal(stays.value, true)
  assert.equal(moves.value, false)
  await t.land(() => t.reply('positions of B', []))
  assert.equal(moves.value, false)
  reported.splice(0)
})

// Orders a market's live updates heard: enough that each new one forgets
// those older than two minutes.
const busyMarket = (t) =>
  t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: lodash
        .range(1001)
        .map((i) => order(`C${i}`, { userId: 'u2', isCancelled: true })),
    })
  )

test('a read of open orders keeps an order a live update placed since its floor when that update is forgotten after the read lands, before React runs its update', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 2100 })
  const y = order('Y', { userId: 'u2', createdTime: START + 122_000 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(0.5)
  await busyMarket(t)
  // The user trades at 1 s: open orders are read at 18 s. X is placed at
  // 2.1 s, heard.
  await t.at(1)
  await t.trade('M')
  await t.at(2.1)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [x] }))
  assert.equal(listed(book), 'X')
  // The read lands at 121.99 s with a cached copy from before X. Before
  // React runs its update, Y is placed at 122.2 s, heard: X's update is
  // forgotten.
  await t.at(121.99)
  await t.land(
    () => t.reply('bets', [], 18),
    () => t.freezeTo(122.2),
    () => t.broadcast('contract/M/orders', { bets: [y] })
  )
  assert.equal(listed(book), 'X, Y')
  // X isn't recorded closed: another book shows it.
  const other = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x, y], 122))
  assert.equal(listed(other), 'X, Y')
})

test("the user's trades keep a fill heard before a load brought its order, when that fill is forgotten after the load lands, before React runs its update", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const view = await t.tradesView('M', 'u1')
  // X half fills at 2.1 s, heard before the list has X.
  await t.at(2.1)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }],
    })
  )
  await t.at(3)
  await busyMarket(t)
  // At 121.99 s the user's bet Q is heard, then the load lands with a cached
  // copy of X from before the fill. Before React runs its update, another
  // order's fill at 122.2 s is heard: X's is forgotten.
  await t.at(121.99)
  await t.land(
    () =>
      t.broadcast('contract/M/new-bet', {
        bets: [bet('Q', { createdTime: START + 121_000 })],
      }),
    () => t.reply('bets', [x]),
    () => t.freezeTo(122.2),
    () =>
      t.broadcast('contract/M/orders', {
        bets: [order('W', { userId: 'u2', isCancelled: true })],
      })
  )
  assert.equal(view.value.find((bet) => bet.id === 'X').amount, 50)
})

test("the user's trades keep a fill heard before their trade's read brought its order, when that fill is forgotten after the read lands, before React runs its update", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // The user trades at 1 s: their trades are read at 18 s. X half fills at
  // 2.1 s, heard before the list has X.
  await t.at(1)
  await t.trade('M')
  await t.at(2.1)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }],
    })
  )
  await t.at(3)
  await busyMarket(t)
  // At 121.99 s the user's bet Q is heard, then the read lands with a cached
  // copy of X from before the fill; another order's fill at 122.2 s is heard
  // before React runs its update.
  await t.at(121.99)
  await t.land(
    () =>
      t.broadcast('contract/M/new-bet', {
        bets: [bet('Q', { createdTime: START + 121_000 })],
      }),
    () => t.reply('bets', [x], 18),
    () => t.freezeTo(122.2),
    () =>
      t.broadcast('contract/M/orders', {
        bets: [order('W', { userId: 'u2', isCancelled: true })],
      })
  )
  assert.equal(view.value.find((bet) => bet.id === 'X').amount, 50)
})

test('an open orders load out while an order is learnt closed twice, two minutes apart, is placed: that close is known', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const filledX = { ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }
  // The book's load is slow. The user's trades load at 1 s and at 122 s,
  // each with X filled.
  const book = await t.openOrdersView('M')
  await t.at(1)
  await t.historyView({ userId: 'u1' })
  await t.land(() => t.reply('bets', [filledX], 1))
  await t.at(122)
  await t.historyView({ userId: 'u1', contractId: 'M' })
  await t.land(() => t.reply('bets', [filledX], 122))
  // The book's load lands at 125 s with Y: it shows, and nothing is loaded
  // again.
  await t.at(125)
  await t.land(() => t.reply('bets', [y]))
  assert.equal(listed(book), 'Y')
  assert.equal(t.out('bets'), 0)
})

test('an open orders load landing too late to place, with two later loads out, waits for both when the newest fails first', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 2000 })
  const y = order('Y', { userId: 'u2', createdTime: START - 1000 })
  const v = order('V', { userId: 'u2', createdTime: START - 500 })
  // The book's first load is slow. X fills at 1 s, heard.
  const book = await t.openOrdersView('M')
  await t.at(1)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // Hidden at 20 s and shown again at 21 s: those loads are slow too.
  await t.at(20)
  await book.show({ marketId: 'M', visible: false })
  await t.at(21)
  await book.show({ marketId: 'M', visible: true })
  // V fills at 130 s, heard: X's close is forgotten.
  await t.at(130)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...v, amount: 100, fills: [{ a: 1 }], isFilled: true }],
    })
  )
  // The first load lands at 131 s with X open: it can't be placed. The
  // load from 21 s fails: the one from 20 s is still out, and decides.
  await t.at(131)
  await t.land(() => t.reply('bets', [x, y]))
  await t.land(() => t.fail('bets', 21))
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [y], 20))
  assert.equal(listed(book), 'Y')
  assert.equal(t.out('bets'), 0)
  reported.splice(0)
})

test("an open orders load sent just before the trade's read, landing after it with an order the read doesn't hold, has orders loaded again", async () => {
  const t = setup()
  const z = order('Z', { userId: 'u2', createdTime: START + 18_100 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user trades at 1 s: open orders are read at 18 s. The page is
  // hidden and shown again at 17.9 s: those loads are slow.
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands first, at 18.2 s, with no orders. Z is placed at 18.1 s,
  // unheard; the loads land at 18.4 s with it.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  await t.at(18.4)
  await t.land(() => t.reply('bets', [z], 17.9))
  await t.land(() => t.reply('bets', [z], 17.9))
  assert.equal(listed(book), '')
  // Orders are loaded again once a cached copy can't be from before they
  // landed: once.
  await t.at(34.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [z], 34))
  assert.equal(listed(book), 'Z')
})

test("a failed load of whether one account holds a position, sent again as its view moves to another account, doesn't answer that view between its commit and effects", async () => {
  const t = setup()
  const view = await t.positionFlagView('M', 'A')
  await t.at(0.1)
  await t.land(() => t.fail('positions of A'))
  // A's load goes again at 1.1 s. The view moves to B; A's load lands, with
  // M, after the commit, before effects run.
  await t.at(1.2)
  await view.showAndPaint({ userId: 'B' }, () =>
    t.reply('positions of A', ['M'])
  )
  assert.equal(view.value, false)
  // B's load goes 10 ms later.
  await t.at(1.3)
  await t.land(() => t.reply('positions of B', []))
  assert.equal(view.value, false)
  reported.splice(0)
})

test('a failed load sent again after its last view closed, before the batch goes, sends nothing', async () => {
  const t = setup()
  const view = await t.positionFlagView('M', 'A')
  await t.at(0.1)
  await t.land(() => t.fail('positions of A'))
  // The load goes again at 1.1 s, in a batch sent 10 ms later. The view
  // closes in between.
  await t.at(1.1)
  await view.close()
  await t.at(1.2)
  assert.equal(t.out('positions of A'), 0)
  reported.splice(0)
})

test("a user's trades list of open orders only isn't read again after their trade: a read can't show an order leaving it", async () => {
  const t = setup()
  const view = await t.tradesView('M', 'u1', { kinds: 'open-limit' })
  await t.land(() => t.reply('bets', [order('X', { userId: 'u1' })]))
  assert.equal(listed(view), 'X')
  await t.at(1)
  await t.trade('M')
  await t.at(30)
  assert.equal(t.out('bets'), 0)
})

test("an open orders load sent before the view moved away and back stays out once a read after the user's order showed it", async () => {
  const t = setup()
  const placed = order('Z', { createdTime: START + 3000 })
  const view = await t.openOrdersView('M')
  // M's load is slow. The view moves to N at 1 s and back at 2 s.
  await t.at(1)
  await view.show({ marketId: 'N' })
  await t.land(() => t.reply('bets', [], 1))
  await t.at(2)
  await view.show({ marketId: 'M' })
  await t.land(() => t.reply('bets', [], 2))
  // The user places Z at 3 s and its broadcast is missed: open orders are
  // read at 20 s.
  await t.at(3)
  await t.trade('M')
  await t.at(20)
  await t.land(() => t.reply('bets', [placed], 20))
  assert.equal(listed(view), 'Z')
  // M's first load lands, with the orders as they were at 0 s.
  await t.at(21)
  await t.land(() => t.reply('bets', [], 0))
  assert.equal(listed(view), 'Z')
})

test('an open orders load sent before the view moved away and back stays out once a live update showed an order', async () => {
  const t = setup()
  const placed = order('Z', { createdTime: START + 3000 })
  const view = await t.openOrdersView('M')
  // M's load is slow. The view moves to N at 1 s and back at 2 s.
  await t.at(1)
  await view.show({ marketId: 'N' })
  await t.land(() => t.reply('bets', [], 1))
  await t.at(2)
  await view.show({ marketId: 'M' })
  await t.land(() => t.reply('bets', [], 2))
  // Z is placed at 3 s, and the list hears of it.
  await t.at(3)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [placed] }))
  assert.equal(listed(view), 'Z')
  // M's first load lands, with the orders as they were at 0 s.
  await t.at(4)
  await t.land(() => t.reply('bets', [], 0))
  assert.equal(listed(view), 'Z')
})

test("a slow open orders load sent before a read after the user's order showed it stays out", async () => {
  const t = setup()
  const placed = order('Z', { createdTime: START + 1000 })
  const view = await t.openOrdersView('M')
  // The list's load is slow. The user places Z at 1 s and its broadcast is
  // missed: open orders are read at 18 s.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(view), 'Z')
  // The load lands, with the orders as they were at 0 s.
  await t.at(19)
  await t.land(() => t.reply('bets', [], 0))
  assert.equal(listed(view), 'Z')
})

test('open orders show the first load when it lands while later loads are out, and not an earlier one after a later one', async () => {
  const t = setup()
  const view = await t.openOrdersView('M')
  // The page is hidden at 1 s and shown again at 2 s: each sends a load.
  await t.at(1)
  await view.show({ marketId: 'M', visible: false })
  await t.at(2)
  await view.show({ marketId: 'M', visible: true })
  assert.equal(t.out('bets'), 3)
  // The first lands while the others are still out.
  await t.land(() => t.reply('bets', [order('X')]))
  assert.equal(listed(view), 'X')
  // The third lands, then the second.
  await t.land(() => t.reply('bets', [order('X'), order('Y')], 2))
  assert.equal(listed(view), 'X, Y')
  await t.land(() => t.reply('bets', [order('X')]))
  assert.equal(listed(view), 'X, Y')
})

test("an open orders load sent before the view moved away and back stays out while the new visit's load is out", async () => {
  const t = setup()
  const placed = order('Z', { createdTime: START + 3000 })
  const view = await t.openOrdersView('M')
  // Every load is slow. The view moves to N at 1 s and back at 2 s.
  await t.at(1)
  await view.show({ marketId: 'N' })
  await t.at(2)
  await view.show({ marketId: 'M' })
  // Z is placed at 3 s, and the list hears of it.
  await t.at(3)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [placed] }))
  assert.equal(listed(view), 'Z')
  // M's first load lands, with the orders as they were at 0 s.
  await t.at(4)
  await t.land(() => t.reply('bets', [], 0))
  assert.equal(listed(view), 'Z')
  await t.land(() => t.reply('bets', [], 1))
  await t.land(() => t.reply('bets', [placed], 2))
  assert.equal(listed(view), 'Z')
})

test('an order another open orders view stores as a second one moves to its market, before its effects run, takes a fill heard after a read from before', async () => {
  const t = setup()
  const placed = order('Z', { createdTime: START + 3500 })
  const first = await t.openOrdersView('M')
  const second = await t.openOrdersView('N')
  // The first view's load is slow. The user trades at 1 s: open orders are
  // read at 18 s.
  await t.at(1)
  await t.trade('M')
  // At 4 s the second view moves to M, with no orders stored for it. Before
  // its effects run, the first view hears of Z and stores it.
  await t.at(4)
  await second.showAndPaint({ marketId: 'M' }, () =>
    t.broadcast('contract/M/orders', { bets: [placed] })
  )
  assert.equal(listed(first), 'Z')
  assert.equal(listed(second), 'Z')
  // The read gets a cached copy from 3 s, without Z.
  await t.at(18)
  await t.land(() => t.reply('bets', [], 18))
  // Z is partly filled at 19 s.
  await t.at(19)
  const filled = { ...placed, amount: 40, shares: 80, fills: [{ amount: 40 }] }
  await t.land(() => t.broadcast('contract/M/orders', { bets: [filled] }))
  assert.equal(listed(first), 'Z')
  assert.equal(listed(second), 'Z')
  assert.equal(second.value[0].amount, 40)
})

test("the user's trades show an order filled when a load as the page is shown again holds it filled", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 1000 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // The user places X at 1 s and its broadcast is missed: their trades are
  // read at 18 s.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(view), 'X')
  // X fills at 19 s and that broadcast is missed too. The page is hidden,
  // and shown again at 21 s: its load holds X filled.
  await t.at(20)
  await view.show({ userId: 'u1', visible: false })
  await t.at(21)
  await view.show({ userId: 'u1', visible: true })
  const filledX = { ...placed, amount: 100, shares: 200, isFilled: true }
  await t.land(() => t.reply('bets', [filledX], 21))
  assert.equal(view.value[0].isFilled, true)
})

test("an order the user's trades hear filled stays out of open orders opened after, whose read holds it open", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const trades = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [placed]))
  // The user trades at 1 s. At 15 s their trades hear X filled.
  await t.at(1)
  await t.trade('M')
  await t.at(15)
  const filledX = { ...placed, amount: 100, shares: 200, isFilled: true }
  await t.land(() => t.broadcast('contract/M/orders', { bets: [filledX] }))
  // Open orders open at 16 s; their load is slow. The reads at 18 s (the
  // trades', then the open orders') get a cached copy from 10 s, with X open.
  await t.at(16)
  const book = await t.openOrdersView('M')
  await t.at(18)
  assert.equal(t.out('bets'), 3)
  await t.land(() => t.reply('bets', [placed], 18))
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(t.out('bets'), 1)
  assert.equal(listed(book), '')
  assert.equal(listed(trades), 'X')
  assert.equal(trades.value[0].isFilled, true)
})

test("an open orders load sent as the page is shown again, at the same time as the trade's read, stays out once the read showed a fill", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [placed]))
  // The user trades at 1 s: open orders are read at 18 s. The page is
  // hidden at 1.5 s and shown again at 18 s, as the read starts.
  await t.at(1)
  await t.trade('M')
  await t.at(1.5)
  await view.show({ marketId: 'M', visible: false })
  await t.land(() => t.reply('bets', [placed], 1.5))
  await t.at(18)
  await view.show({ marketId: 'M', visible: true })
  assert.equal(t.out('bets'), 2)
  // The read lands first, with X half filled.
  const half = { ...placed, amount: 50, shares: 100, fills: [{ amount: 50 }] }
  await t.land(() => t.reply('bets', [half], 18))
  assert.equal(view.value[0].amount, 50)
  // The load lands with a cached copy, X not filled.
  await t.at(19)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(view.value[0].amount, 50)
})

test("a live price heard just before the system clock jumps forward stays when the trade's read lands with an older one", async () => {
  const t = setup()
  const view = await t.marketView(market('M', 0.4))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [market('M', 0.4)]))
  // The user trades at 1 s: the market is read at 4 s.
  await t.at(1)
  await t.trade('M')
  await t.at(3.8)
  await t.land(() => t.broadcast('contract/M', { contract: { prob: 0.7 } }))
  // The system clock jumps a minute ahead (corrected). The read gets a
  // cached copy from 3 s.
  t.setBack(-60)
  await t.at(4)
  await t.land(() => t.reply('market read', [market('M', 0.6)]))
  assert.equal(shown(view), 'M at 0.7')
})

test("a trade's read due as the view moves to another market, before effects run, isn't sent for that market", async () => {
  const t = setup()
  const [a, b] = [market('A', 0.4), market('B', 0.2)]
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user trades on A at 1 s: A is read at 4 s.
  await t.at(1)
  await t.trade('A')
  // The view moves to B at 4 s; A's read comes due before effects run.
  await t.at(3.9)
  await view.showAndPaint({ market: b }, () => t.runDue(4))
  await t.at(5)
  assert.equal(t.out('market read'), 0)
  assert.equal(shown(view), 'B at 0.2')
})

test('an order whose cancel is answered as the view moves back to its market, before effects run, goes', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(1)
  await view.show({ marketId: 'N' })
  await t.land(() => t.reply('bets', [], 1))
  // Back on M at 2 s: X's cancel is answered once React has committed the
  // move, before effects run.
  await t.at(2)
  await view.showAndPaint({ marketId: 'M' }, () =>
    t.tradeReply('M', [{ ...x, isCancelled: true }])
  )
  assert.equal(listed(view), '')
  // M's load gets a cached copy with X open.
  await t.land(() => t.reply('bets', [x], 2))
  assert.equal(listed(view), '')
})

test("a cancel answered as the user's trades switch back to their account, before effects run, shows", async () => {
  const t = setup()
  const placed = order('N', { createdTime: START + 500 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [placed]))
  await t.at(1)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [], 1))
  // Back on u1 at 2 s: the cancel is answered once React has committed the
  // switch, before effects run.
  await t.at(2)
  await view.showAndPaint({ userId: 'u1' }, () => t.tradeReply('M', [placed]))
  assert.equal(listed(view), 'N cancelled')
})

test("a cancel on another answer stays out of the user's trades on one answer", async () => {
  const t = setup()
  const placed = order('B1', { answerId: 'B', createdTime: START + 500 })
  const view = await t.tradesView('M', 'u1', { answerId: 'A' })
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M', [placed])
  assert.equal(listed(view), '')
})

test("a bet in reply to a comment shows in the comment threads when its broadcast is missed, and other trades don't read them again", async () => {
  const t = setup()
  const replied = bet('R', {
    replyToCommentId: 'k1',
    createdTime: START + 31_000,
  })
  const view = await t.commentThreadsView('M')
  await t.land(() => t.reply('bets', []))
  // An ordinary trade at 1 s doesn't read the threads' bets again.
  await t.at(1)
  await t.trade('M')
  await t.at(30)
  assert.equal(t.out('bets'), 0)
  // A bet in reply to a comment at 31 s, whose broadcast is missed, is read
  // at 48 s.
  await t.at(31)
  await t.trade('M', undefined, true)
  await t.at(47.9)
  assert.equal(t.out('bets'), 0)
  await t.at(48)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [replied], 48))
  assert.equal(listed(view), 'R')
})

test("comment threads opened just after the user's ordinary trade don't read their bets again", async () => {
  const t = setup()
  await t.at(1)
  await t.trade('M')
  // Opened at 2 s: only their own load goes out.
  await t.at(2)
  await t.commentThreadsView('M')
  await t.land(() => t.reply('bets', [], 2))
  await t.at(30)
  assert.equal(t.out('bets'), 0)
})

test("a live price heard after the clock is set back stays when the trade's read lands with an older one", async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [market('A', 0.4)]))
  // The user buys at 1 s: 40% to 60%. The read after it goes out at 4 s.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // The system clock is set back 3 s. Another trade moves the price to 70%,
  // heard live.
  t.setBack(3)
  await t.land(() => t.broadcast('contract/A', { contract: { prob: 0.7 } }))
  assert.equal(shown(view), 'A at 0.7')
  // The read lands with a copy from before that trade.
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.7')
})

test('a read by an open orders view whose last render was dropped keeps an order only another view loaded', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const z = order('Z', { userId: 'u2', createdTime: START + 9000 })
  const w = order('W', { userId: 'u3', createdTime: START + 19_000 })
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: open orders are read again at 18 s. Z is placed
  // at 9 s and its broadcast is missed. A second view, opened at 10 s, loads
  // it.
  await t.at(1)
  await t.trade('M')
  await t.at(10)
  const b = await t.openOrdersView('M')
  await t.at(10.2)
  await t.land(() => t.reply('bets', [x, z], 10))
  assert.equal(listed(a), 'X')
  assert.equal(listed(b), 'X, Z')
  // The first view is rendered for N in a transition that suspends: React
  // commits nothing.
  await t.at(17)
  await a.showSuspended({ marketId: 'N' })
  // The read at 18 s gets a cached copy from 5 s, before Z.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  // W is placed at 19 s, and the second view hears of it.
  await t.at(19)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [w] }))
  assert.equal(listed(b), 'X, Z, W')
  // A view opened at 30 s, whose load holds all three, shows them.
  await t.at(30)
  const c = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x, z, w], 30))
  assert.equal(listed(c), 'X, Z, W')
})

test('an order broadcast for the market shown, after a dropped render for another market, goes into its own list', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { contractId: 'N', createdTime: START - 500 })
  const z = order('Z', { createdTime: START + 2000 })
  // N's orders are in memory from an earlier view.
  const earlier = await t.openOrdersView('N')
  await t.land(() => t.reply('bets', [y]))
  await earlier.close()
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // Rendered for N in a transition that suspends: React commits nothing.
  await t.at(1)
  await view.showSuspended({ marketId: 'N' })
  await t.at(2)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [z] }))
  // New views start from what's stored for each market.
  const other = await t.openOrdersView('M')
  assert.equal(listed(other), 'X, Z')
  const otherN = await t.openOrdersView('N')
  assert.equal(listed(otherN), 'Y')
})

test('a trade broadcast for the account shown, after a dropped render for another account, goes into its own list', async () => {
  const t = setup()
  const mine = bet('T', { createdTime: START + 500 })
  const theirs = bet('U', { userId: 'u2', createdTime: START + 100 })
  const more = bet('V', { createdTime: START + 2000 })
  // u2's trades are in memory from an earlier view.
  const earlier = await t.tradesView('M', 'u2')
  await t.land(() => t.reply('bets', [theirs]))
  await earlier.close()
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [mine]))
  // Rendered for u2 in a transition that suspends: React commits nothing.
  await t.at(1)
  await view.showSuspended({ userId: 'u2' })
  await t.at(2)
  await t.land(() => t.broadcast('contract/M/new-bet', { bets: [more] }))
  // New views start from what's stored for each account.
  const other = await t.tradesView('M', 'u1')
  assert.equal(listed(other), 'T, V')
  const otherU2 = await t.tradesView('M', 'u2')
  assert.equal(listed(otherU2), 'U')
})

test('a read from before a move back, landing between its commit and effects, keeps an order another view stored meanwhile', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const z = order('Z', { createdTime: START + 19_000 })
  const w = order('W', { createdTime: START + 21_000 })
  const a = await t.openOrdersView('M')
  const b = await t.openOrdersView('M')
  await t.land(
    () => t.reply('bets', [x]),
    () => t.reply('bets', [x])
  )
  // The user trades at 1 s: open orders are read again at 18 s, slowly.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  // The first view moves to N at 18.5 s. Z is placed on M at 19 s, and only
  // the second view hears of it.
  await t.at(18.5)
  await a.show({ marketId: 'N' })
  await t.at(19)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [z] }))
  assert.equal(listed(b), 'X, Z')
  // The first view moves back at 20 s. The read from 18 s, from before Z,
  // lands once React has committed that, before its effects run.
  await t.at(20)
  await a.showAndPaint({ marketId: 'M' }, () => t.reply('bets', [x], 18))
  assert.equal(listed(a), 'X, Z')
  // W is placed at 21 s: both views show it, with Z.
  await t.at(21)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [w] }))
  assert.equal(listed(b), 'X, Z, W')
  const c = await t.openOrdersView('M')
  assert.equal(listed(c), 'X, Z, W')
})

test("open orders keep a fill an earlier load holds when it lands after the trade's read, which holds an older copy", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [placed]))
  // The user trades at 1 s: open orders are read at 18 s. The page is
  // hidden at 1.5 s and shown again at 17.9 s, just before the read starts.
  await t.at(1)
  await t.trade('M')
  await t.at(1.5)
  await view.show({ marketId: 'M', visible: false })
  await t.land(() => t.reply('bets', [placed], 1.5))
  await t.at(17.9)
  await view.show({ marketId: 'M', visible: true })
  await t.at(18)
  assert.equal(t.out('bets'), 2)
  // The read lands first with a cached copy, X not filled; then the load,
  // with X half filled.
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(view.value[0].amount, 0)
  const half = { ...placed, amount: 50, shares: 100, fills: [{ amount: 50 }] }
  await t.land(() => t.reply('bets', [half], 17.9))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 50)
})

test("open orders keep a fill the trade's read showed when a later load lands with an older copy", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [placed]))
  // The user trades at 1 s: open orders are read at 18 s. The page is
  // hidden at 1.5 s and shown again at 18.1 s, just after the read starts.
  await t.at(1)
  await t.trade('M')
  await t.at(1.5)
  await view.show({ marketId: 'M', visible: false })
  await t.land(() => t.reply('bets', [placed], 1.5))
  await t.at(18.1)
  await view.show({ marketId: 'M', visible: true })
  assert.equal(t.out('bets'), 2)
  // The read lands with X half filled; then the load, with a cached copy.
  const half = { ...placed, amount: 50, shares: 100, fills: [{ amount: 50 }] }
  await t.land(() => t.reply('bets', [half], 18))
  assert.equal(view.value[0].amount, 50)
  await t.land(() => t.reply('bets', [placed], 18.1))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 50)
})

test("an order the user's trades read filled stays out of open orders, whose read lands after with an older copy", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const trades = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [placed]))
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [placed]))
  assert.equal(listed(book), 'X')
  // The user trades at 1 s. X fills at 15 s; its broadcast is missed.
  await t.at(1)
  await t.trade('M')
  // At 18 s the trades are read, then the open orders. The trades' read
  // holds X filled; the open orders' gets a cached copy from 10 s.
  await t.at(18)
  assert.equal(t.out('bets'), 2)
  const filledX = { ...placed, amount: 100, shares: 200, isFilled: true }
  await t.land(() => t.reply('bets', [filledX], 18))
  assert.equal(trades.value[0].isFilled, true)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(book), '')
})

test("an order the read holds open, that a wrong clock shows expired, isn't taken as closed: a later fill shows", async () => {
  const t = setup()
  const placed = order('X', {
    createdTime: START + 500,
    expiresAt: START + 55_000,
  })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [placed]))
  // The user trades at 1 s: open orders are read at 18 s. As the read
  // lands, the system clock is a minute fast: X looks expired.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  t.setBack(-60)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(view), '')
  // The clock is put right at 19 s, and X is partly filled.
  await t.at(19)
  t.setBack(60)
  const filled = { ...placed, amount: 40, shares: 80, fills: [{ amount: 40 }] }
  await t.land(() => t.broadcast('contract/M/orders', { bets: [filled] }))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 40)
})

test("the user's trades keep the list and its bets when a load as the page is shown again changes nothing", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const made = bet('B', { createdTime: START + 600 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [placed, made]))
  const list = view.value
  assert.equal(listed(view), 'X, B')
  // The page is hidden at 1 s and shown again at 2 s: its load holds the
  // same bets.
  await t.at(1)
  await view.show({ userId: 'u1', visible: false })
  await t.at(2)
  await view.show({ userId: 'u1', visible: true })
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [placed, made], 2))
  assert.equal(view.value, list)
})

test("an order the user's trades load filled stays out of open orders opened after, whose load gets an older cached copy", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const filledX = { ...placed, amount: 100, shares: 200, isFilled: true }
  // The user's trades load X filled. Open orders open at 2 s; their load
  // gets a cached copy from before, X open.
  const trades = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [filledX]))
  assert.equal(trades.value[0].isFilled, true)
  await t.at(2)
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [placed], 2))
  assert.equal(listed(book), '')
})

test('a live update after a render React dropped builds on the orders the view showed, and the read after keeps the order it took live', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const z = order('Z', { userId: 'u2', createdTime: START + 9000 })
  const q = order('Q', { userId: 'u3', createdTime: START + 17_500 })
  const w = order('W', { userId: 'u3', createdTime: START + 19_000 })
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: A reads at 18 s. Z is placed at 9 s and its
  // broadcast is missed; B opens at 10 s and loads it, and stores it.
  await t.at(1)
  await t.trade('M')
  await t.at(10)
  const b = await t.openOrdersView('M')
  await t.at(10.2)
  await t.land(() => t.reply('bets', [x, z], 10))
  assert.equal(listed(a), 'X')
  assert.equal(listed(b), 'X, Z')
  // At 17 s A is rendered for N in a transition that suspends, which React
  // drops when A is rendered for M again.
  await t.at(17)
  await a.showSuspended({ marketId: 'N' })
  await a.show({ marketId: 'M' })
  // Q is placed at 17.5 s: A's list adds it to what A showed (Z shows in A
  // at its next load).
  await t.at(17.5)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [q] }))
  assert.equal(listed(a), 'X, Q')
  // A's read gets a cached copy from 5 s, with X only: Q, heard since, stays.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  while (t.out('bets')) await t.land(() => t.reply('bets', [x, z, q]))
  assert.equal(listed(a), 'X, Q')
  await t.at(19)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [w] }))
  assert.equal(listed(a), 'X, Q, W')
  assert.equal(listed(b), 'X, Z, Q, W')
})

test("an order the user's trades read filled, after the open orders' read held it open, goes from open orders", async () => {
  const t = setup()
  const placed = order('X', { createdTime: START + 500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [placed]))
  const trades = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [placed]))
  // The user trades at 1 s. X fills at 15 s; its broadcast is missed.
  await t.at(1)
  await t.trade('M')
  // At 18 s the open orders are read, then the trades. The open orders'
  // read lands first, a cached copy from 10 s with X open; then the trades'
  // read, with X filled.
  await t.at(18)
  assert.equal(t.out('bets'), 2)
  await t.land(() => t.reply('bets', [placed], 18))
  assert.equal(listed(book), 'X')
  const filledX = { ...placed, amount: 100, shares: 200, isFilled: true }
  await t.land(() => t.reply('bets', [filledX], 18))
  assert.equal(trades.value[0].isFilled, true)
  assert.equal(listed(book), '')
})

test('an older open orders load that lands after a dropped render builds on the orders the view showed', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const z = order('Z', { userId: 'u2', createdTime: START + 9000 })
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // A is hidden at 0.5 s and shown at 0.6 s: a load each. The later lands
  // first, so the earlier is out of order when it lands.
  await t.at(0.5)
  await a.show({ marketId: 'M', visible: false })
  await t.at(0.6)
  await a.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [x], 0.6))
  // The user trades at 1 s: A reads at 18 s. Z is placed at 9 s and its
  // broadcast is missed; B opens at 10 s, loads it and stores it.
  await t.at(1)
  await t.trade('M')
  await t.at(10)
  const b = await t.openOrdersView('M')
  await t.at(10.2)
  await t.land(() => t.reply('bets', [x, z], 10))
  assert.equal(listed(a), 'X')
  // At 17 s A is rendered for N in a transition that suspends, which React
  // drops when A is rendered for M again.
  await t.at(17)
  await a.showSuspended({ marketId: 'N' })
  await a.show({ marketId: 'M' })
  // The load from 0.5 s lands at 17.5 s: out of order, it adds only fills
  // to what A showed.
  await t.at(17.5)
  await t.land(() => t.reply('bets', [x]))
  assert.equal(listed(a), 'X')
  // A's read gets a cached copy from 5 s, with X only.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(a), 'X')
  // Orders are read again 16 s after the load out of order landed: Z shows
  // in A then.
  for (const at of [19, 30, 45]) {
    await t.at(at)
    while (t.out('bets')) await t.land(() => t.reply('bets', [x, z]))
  }
  assert.equal(listed(a), 'X, Z')
  assert.equal(listed(b), 'X, Z')
})

test("an order placed during the trade's read, that a wrong clock shows expired as the read lands without it, isn't taken as closed: a later fill shows", async () => {
  const t = setup()
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user trades at 1 s: open orders are read at 18 s. X is placed at
  // 18.1 s, after the read's copy, and its broadcast is heard.
  await t.at(1)
  await t.trade('M')
  await t.at(18.1)
  const x = order('X', {
    createdTime: START + 18_100,
    expiresAt: START + 55_000,
  })
  await t.land(() => t.broadcast('contract/M/orders', { bets: [x] }))
  assert.equal(listed(view), 'X')
  // As the read lands without X, the system clock is a minute fast: X looks
  // expired.
  t.setBack(-60)
  await t.land(() => t.reply('bets', [], 18))
  assert.equal(listed(view), '')
  // The clock is put right at 19 s, and X is partly filled.
  await t.at(19)
  t.setBack(60)
  const filled = { ...x, amount: 40, shares: 80, fills: [{ amount: 40 }] }
  await t.land(() => t.broadcast('contract/M/orders', { bets: [filled] }))
  assert.equal(listed(view), 'X')
  assert.equal(view.value[0].amount, 40)
})

test('an older open orders load that lands after a later one, with no new fills, leaves out an order expired since', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000, expiresAt: START + 3000 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // Hidden at 0.5 s and shown at 0.6 s: a load each. The later lands first.
  await t.at(0.5)
  await view.show({ marketId: 'M', visible: false })
  await t.at(0.6)
  await view.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [x], 0.6))
  assert.equal(listed(view), 'X')
  // X expires at 3 s. The earlier load lands at 4 s, X as before.
  await t.at(4)
  await t.land(() => t.reply('bets', [x]))
  assert.equal(listed(view), '')
})

test("the user's open orders, as a trades list, drop one a broadcast filled when a load as the page is shown again holds none", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const view = await t.tradesView('M', 'u1', { kinds: 'open-limit' })
  await t.land(() => t.reply('bets', [x]))
  assert.equal(listed(view), 'X')
  // X fills at 5 s.
  await t.at(5)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, shares: 200, isFilled: true }],
    })
  )
  // The page is hidden, then shown again at 6 s: the load holds no open
  // orders.
  await view.show({ userId: 'u1', visible: false })
  await t.at(6)
  await view.show({ userId: 'u1', visible: true })
  await t.land(() => t.reply('bets', [], 6))
  assert.equal(listed(view), '')
  // A load that changes nothing keeps the list.
  const before = view.value
  await view.show({ userId: 'u1', visible: false })
  await t.at(7)
  await view.show({ userId: 'u1', visible: true })
  await t.land(() => t.reply('bets', [], 7))
  assert.equal(view.value, before)
})

test("an order learnt closed goes from a view that shows it, which doesn't store its older list over the one another view stored since", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START + 1000 })
  // Views A and B show X.
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  const b = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // At 2 s A loads again (the page hidden and shown) and stores Y: X filled
  // meanwhile, and nothing heard of it. B still shows X.
  await t.at(2)
  await a.show({ marketId: 'M', visible: false })
  await a.show({ marketId: 'M', visible: true })
  await t.land(
    () => t.reply('bets', [y], 2),
    () => t.reply('bets', [y], 2)
  )
  assert.equal(listed(a), 'Y')
  assert.equal(listed(b), 'X')
  // At 3 s the user's trades load with X filled: B drops it from what it
  // shows (Y shows in B at its next load), and doesn't store its own list
  // over the one A stored.
  await t.at(3)
  await t.tradesView('M', 'u1')
  const filledX = { ...x, amount: 100, shares: 200, isFilled: true }
  await t.land(() => t.reply('bets', [filledX], 3))
  assert.equal(listed(a), 'Y')
  assert.equal(listed(b), '')
  // A view opened at 4 s starts from what's stored: Y.
  await t.at(4)
  const c = await t.openOrdersView('M')
  assert.equal(listed(c), 'Y')
})

test("an order the user's trade history loads filled leaves open orders shown", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(2)
  await t.historyView({ contractId: 'M', userId: 'u1' })
  await t.land(() =>
    t.reply('bets', [{ ...x, amount: 100, shares: 200, isFilled: true }], 2)
  )
  assert.equal(listed(view), '')
})

test("an order the user's trade history loads filled stays out of open orders, whose read after the user's trade holds an older copy", async () => {
  const t = setup()
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user places X at 1 s; it fills at 8 s. Both broadcasts are missed.
  await t.at(1)
  await t.trade('M')
  const x = order('X', { createdTime: START + 1000 })
  // At 10 s the user's trade history loads, with X filled.
  await t.at(10)
  await t.historyView({ contractId: 'M', userId: 'u1' })
  await t.land(() =>
    t.reply('bets', [{ ...x, amount: 100, shares: 200, isFilled: true }], 10)
  )
  // The read at 18 s gets a cached copy from 3 s, with X open.
  await t.at(18)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(view), '')
})

test("the user's open orders, as a trades list, drop an order as its fill is heard, and a later load's older copy doesn't bring it back", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const view = await t.tradesView('M', 'u1', { kinds: 'open-limit' })
  await t.land(() => t.reply('bets', [x]))
  // The page is hidden, then shown again at 2 s: a load, slow to land.
  await view.show({ userId: 'u1', visible: false })
  await t.at(2)
  await view.show({ userId: 'u1', visible: true })
  // X fills at 3 s.
  await t.at(3)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [{ ...x, amount: 100, shares: 200, isFilled: true }],
    })
  )
  assert.equal(listed(view), '')
  // The load lands with its copy from before, X open.
  await t.land(() => t.reply('bets', [x], 2))
  assert.equal(listed(view), '')
})

test("an order broadcast after the user's trades switch to another account on the same market keeps that account's trades", async () => {
  const t = setup()
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // The view switches to u2 at 1 s; its subscription to the market's orders
  // stays as it was.
  await t.at(1)
  await view.show({ userId: 'u2' })
  const b2 = bet('B2', { userId: 'u2', createdTime: START + 500 })
  await t.land(() => t.reply('bets', [b2], 1))
  assert.equal(listed(view), 'B2')
  // At 2 s another user's order is broadcast.
  await t.at(2)
  await t.land(() =>
    t.broadcast('contract/M/orders', {
      bets: [order('Z', { userId: 'u3', createdTime: START + 2000 })],
    })
  )
  assert.equal(listed(view), 'B2')
  // As stored: another view of u2's trades starts from it.
  const other = await t.tradesView('M', 'u2')
  assert.equal(listed(other), 'B2')
})

test("an order the user cancels goes from a view that still showed an older list, which doesn't store that list over the newer one another view stored", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START + 1000 })
  // Views A and B show X.
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  const b = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // At 2 s A loads again (the page hidden and shown) and stores X and Y: Y's
  // broadcast was missed. B still shows X alone. A closes.
  await t.at(2)
  await a.show({ marketId: 'M', visible: false })
  await a.show({ marketId: 'M', visible: true })
  while (t.out('bets')) await t.land(() => t.reply('bets', [x, y], 2))
  assert.equal(listed(a), 'X, Y')
  assert.equal(listed(b), 'X')
  await a.close()
  // At 3 s the user cancels X: B drops it from what it shows, and X leaves
  // what's stored.
  await t.at(3)
  await t.trade('M', [{ ...x, isCancelled: true }])
  assert.equal(listed(b), '')
  // A view opened at 4 s starts from what's stored: Y.
  await t.at(4)
  const c = await t.openOrdersView('M')
  assert.equal(listed(c), 'Y')
})

test('an order the user cancels goes from every open orders view that shows it, and from what is stored', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START + 1000 })
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  const b = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(2)
  await a.show({ marketId: 'M', visible: false })
  await a.show({ marketId: 'M', visible: true })
  while (t.out('bets')) await t.land(() => t.reply('bets', [x, y], 2))
  await t.at(3)
  await t.trade('M', [{ ...x, isCancelled: true }])
  assert.equal(listed(a), 'Y')
  assert.equal(listed(b), '')
  await t.at(4)
  const c = await t.openOrdersView('M')
  assert.equal(listed(c), 'Y')
})

test("a market view that Suspense hides while its trade's read waits reads the market as soon as it shows again, once", async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user buys on A at 1 s (40% to 60%): A is to be read at 4 s.
  await t.at(1)
  await t.trade('A')
  // At 2 s a sibling suspends and Suspense hides the view, keeping its state.
  await t.at(2)
  await view.show({ market: a, suspend: true })
  await t.at(6)
  assert.equal(t.out('market read'), 0)
  // Shown again at 6 s: the read is overdue, and goes out at once.
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 6))
  assert.equal(shown(view), 'A at 0.6')
  // Hidden and shown again: the trade is read already.
  await t.at(7)
  await view.show({ market: a, suspend: true })
  await t.at(8)
  await view.show({ market: a })
  await t.at(12)
  assert.equal(t.out('market read'), 0)
})

test("a market view that Suspense hides and shows again before its trade's read is due reads the market when it is due, once", async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  await t.at(1)
  await t.trade('A')
  await t.at(2)
  await view.show({ market: a, suspend: true })
  await t.at(3)
  await view.show({ market: a })
  await t.at(3.9)
  assert.equal(t.out('market read'), 0)
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 4))
  assert.equal(shown(view), 'A at 0.6')
  // Hidden and shown again after: the trade is read already.
  await t.at(5)
  await view.show({ market: a, suspend: true })
  await t.at(6)
  await view.show({ market: a })
  await t.at(12)
  assert.equal(t.out('market read'), 0)
})

test("a market view that Suspense hides while its trade's read is out, which it drops, reads the market again when it shows", async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user buys on A at 1 s (40% to 60%): the read goes out at 4 s.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // Hidden at 4.2 s; the read lands at 4.5 s, while the view is hidden.
  await t.at(4.2)
  await view.show({ market: a, suspend: true })
  await t.at(4.5)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  // Shown again at 5 s: the market is read again at once.
  await t.at(5)
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 5))
  assert.equal(shown(view), 'A at 0.6')
})

test('a market view hidden by Suspense for longer than the trade history keeps, reads the market when it shows', async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user buys on A at 1 s, and the view is hidden at 2 s.
  await t.at(1)
  await t.trade('A')
  await t.at(2)
  await view.show({ market: a, suspend: true })
  // A trade on B at 602 s: the history forgets A's.
  await t.at(602)
  await t.trade('B')
  await t.at(603)
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 603))
  assert.equal(shown(view), 'A at 0.6')
})

test('a market view Suspense hid before a trade it never hears reads the market when it shows, once hidden longer than the trade history keeps', async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // Hidden at 1 s; the user buys on A at 2 s, which the hidden view doesn't
  // hear.
  await t.at(1)
  await view.show({ market: a, suspend: true })
  await t.at(2)
  await t.trade('A')
  // A trade on B at 603 s: the history forgets A's.
  await t.at(603)
  await t.trade('B')
  await t.at(605)
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 605))
  assert.equal(shown(view), 'A at 0.6')
  // Hidden briefly and shown again: nothing more is read.
  await t.at(606)
  await view.show({ market: a, suspend: true })
  await t.at(607)
  await view.show({ market: a })
  await t.at(640)
  assert.equal(t.out('market read'), 0)
})

test('a market view Suspense hid again before its read for a forgotten trade landed reads the market again when it shows', async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // Hidden at 1 s; the user buys on A at 2 s, unheard. A trade on B at
  // 603 s: the history forgets A's.
  await t.at(1)
  await view.show({ market: a, suspend: true })
  await t.at(2)
  await t.trade('A')
  await t.at(603)
  await t.trade('B')
  // Shown at 605 s: the market is read. Hidden again before the read lands,
  // which it does while hidden.
  await t.at(605)
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.at(605.2)
  await view.show({ market: a, suspend: true })
  await t.at(605.5)
  while (t.out('market read'))
    await t.land(() => t.reply('market read', [market('A', 0.6)], 605))
  // Shown again at 606 s: it's read again.
  await t.at(606)
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 606))
  assert.equal(shown(view), 'A at 0.6')
})

test("a market view hidden with a trade's read out doesn't take that read when it shows after another trade there, and reads the market from then", async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user buys at 1 s (40% to 60%): the read goes out at 4 s, and is slow.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // Hidden at 4.5 s. The user buys on A again at 5 s (60% to 70%), unheard.
  // A trade on B at 606 s: the history forgets both.
  await t.at(4.5)
  await view.show({ market: a, suspend: true })
  await t.at(5)
  await t.trade('A')
  await t.at(606)
  await t.trade('B')
  // Shown at 606.5 s. The 4 s read lands with 60%, from before the 5 s
  // trade: not taken.
  await t.at(606.5)
  await view.show({ market: a })
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.4')
  // The market is read from then, once: 70%.
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.7)], 606.5))
  assert.equal(shown(view), 'A at 0.7')
  await t.at(640)
  assert.equal(t.out('market read'), 0)
})

test('a market view hidden twice, its overdue read landing while hidden the second time, reads again when it shows, however long after', async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // Hidden at 1 s; the user buys on A at 2 s (40% to 60%), unheard.
  await t.at(1)
  await view.show({ market: a, suspend: true })
  await t.at(2)
  await t.trade('A')
  // Shown at 10 s: the overdue read goes out. Hidden again at 11 s, it lands
  // at 12 s, while hidden.
  await t.at(10)
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.at(11)
  await view.show({ market: a, suspend: true })
  await t.at(12)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  // A trade on B at 603 s: the history forgets A's. Shown at 604 s: A is
  // read again.
  await t.at(603)
  await t.trade('B')
  await t.at(604)
  await view.show({ market: a })
  assert.equal(shown(view), 'A at 0.4')
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 604))
  assert.equal(shown(view), 'A at 0.6')
})

test('a market view hidden in the same tick as a trade there reads the market when it shows, however long after', async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // Hidden at 1 s, and the user buys on A in the same tick, unheard.
  await t.at(1)
  await view.show({ market: a, suspend: true })
  await t.trade('A')
  // A trade on B at 602 s: the history forgets A's. Shown at 603 s.
  await t.at(602)
  await t.trade('B')
  await t.at(603)
  await view.show({ market: a })
  assert.equal(t.out('market read'), 1)
  await t.land(() => t.reply('market read', [market('A', 0.6)], 603))
  assert.equal(shown(view), 'A at 0.6')
})

test("a market view whose read for a forgotten trade landed while hidden needs no other once a later trade's read lands while it shows", async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // Hidden at 1 s; the user buys on A at 2 s, unheard; a trade on B at
  // 603 s: the history forgets A's.
  await t.at(1)
  await view.show({ market: a, suspend: true })
  await t.at(2)
  await t.trade('A')
  await t.at(603)
  await t.trade('B')
  // Shown at 605 s: the market is read. Hidden again at 605.2 s; the read
  // lands while hidden.
  await t.at(605)
  await view.show({ market: a })
  await t.at(605.2)
  await view.show({ market: a, suspend: true })
  await t.at(605.5)
  while (t.out('market read'))
    await t.land(() => t.reply('market read', [market('A', 0.6)]))
  // The user buys on A again at 606 s (to 70%), unheard; shown at 607 s.
  // The reads made then land while it shows.
  await t.at(606)
  await t.trade('A')
  await t.at(607)
  await view.show({ market: a })
  for (const at of [607, 612, 625]) {
    await t.at(at)
    while (t.out('market read'))
      await t.land(() => t.reply('market read', [market('A', 0.7)]))
  }
  assert.equal(shown(view), 'A at 0.7')
  // Hidden briefly and shown again: nothing more is read.
  await t.at(640)
  await view.show({ market: a, suspend: true })
  await t.at(641)
  await view.show({ market: a })
  await t.at(680)
  assert.equal(t.out('market read'), 0)
})

test('a comment threads view Suspense hid reads nothing when it shows after the history forgets an ordinary trade on its market: only a forgotten reply to a comment counts', async () => {
  const t = setup()
  const view = await t.commentThreadsView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await view.show({ suspend: true })
  // An ordinary trade on M at 2 s; a trade on B at 603 s: the history
  // forgets M's.
  await t.at(2)
  await t.trade('M')
  await t.at(603)
  await t.trade('B')
  await t.at(605)
  await view.show({})
  await t.at(640)
  assert.equal(t.out('bets'), 0)
})

test('views Suspense hid for longer than the trade history keeps read nothing when they show, if the user made no trade meanwhile', async () => {
  const t = setup()
  const a = market('M', 0.4)
  const marketView = await t.marketView(a)
  const book = await t.openOrdersView('M')
  const trades = await t.tradesView('M', 'u1')
  await t.at(0.1)
  await t.land(
    () => t.reply('market load', [a]),
    () => t.reply('bets', []),
    () => t.reply('bets', [])
  )
  assert.equal(t.out('bets'), 0)
  // Hidden at 1 s, shown at 602 s.
  await t.at(1)
  for (const view of [marketView, book])
    await view.show({ market: a, marketId: 'M', suspend: true })
  await trades.show({ userId: 'u1', suspend: true })
  await t.at(602)
  for (const view of [marketView, book])
    await view.show({ market: a, marketId: 'M' })
  await trades.show({ userId: 'u1' })
  await t.at(640)
  assert.equal(t.out('market read'), 0)
  assert.equal(t.out('bets'), 0)
})

test('a page load landing while Suspense hides the market view shows when it shows again', async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(0.1)
  await view.show({ market: a, suspend: true })
  await t.at(0.2)
  await t.land(() => t.reply('market load', [market('A', 0.5)]))
  await t.at(0.3)
  await view.show({ market: a })
  assert.equal(shown(view), 'A at 0.5')
  assert.equal(t.out('market load'), 0)
})

test('a page load for the market a view just left, landing before its effects run, stays out of the market it shows, and a trade there shows', async () => {
  const t = setup()
  const [a, b] = [market('A', 0.4), market('B', 0.2)]
  // A's page load is still out when the view moves to B.
  const view = await t.marketView(a)
  // The user buys on B at 1 s (20% to 60%).
  await t.at(1)
  await t.trade('B')
  // At 1.3 s the view moves to B; A's load lands once React has committed
  // that, before effects run.
  await t.at(1.3)
  await view.showAndPaint({ market: b }, () => t.reply('market load', [a]))
  assert.equal(shown(view), 'B at 0.2')
  // B's read at 4 s shows the trade.
  await t.at(4)
  await t.land(() => t.reply('market read', [market('B', 0.6)], 4))
  assert.equal(shown(view), 'B at 0.6')
  // Nothing of A is stored for B, and the read changed only this view:
  // another view of B starts from B as its page gave it, then loads (its own
  // load: the first view's, from before, is still out).
  const other = await t.marketView(b)
  assert.equal(shown(other), 'B at 0.2')
  await t.at(4.1)
  await t.land(() => t.reply('market load', [market('B', 0.6)], 4))
  assert.equal(shown(other), 'B at 0.6')
})

test("a market read after the user's trade changes only the view that asked: a newer price another view stored stays stored", async () => {
  const t = setup()
  const a = await t.marketView(market('A', 0.4))
  await t.at(0.1)
  await t.land(() => t.reply('market load', [market('A', 0.4)]))
  // The user buys at 1 s (40% to 60%): the read goes out at 4 s.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  assert.equal(t.out('market read'), 1)
  // Another user buys (to 70%), unheard here. At 4.2 s view B opens, loads
  // 70%, stores it and closes.
  await t.at(4.2)
  const b = await t.marketView(market('A', 0.4))
  await t.at(4.3)
  await t.land(() => t.reply('market load', [market('A', 0.7)]))
  assert.equal(shown(b), 'A at 0.7')
  await b.close()
  // At 4.5 s A's read lands, a cached copy from before that buy: A shows
  // 60% until it next hears of the market.
  await t.at(4.5)
  while (t.out('market read'))
    await t.land(() => t.reply('market read', [market('A', 0.6)], 3.5))
  assert.equal(shown(a), 'A at 0.6')
  // A view opened next starts from what B stored.
  const c = await t.marketView(market('A', 0.4))
  assert.equal(shown(c), 'A at 0.7')
})

test("an open orders read after the user's trade changes only the view that asked: what's stored stays as page loads left it", async () => {
  const t = setup()
  // The user's order X, placed at 1 s with its broadcast missed.
  const x = order('X', { createdTime: START + 1000 })
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  // A's read goes out at 18 s.
  await t.at(18)
  assert.equal(t.out('bets'), 1)
  // X fills, unheard. At 19 s view B loads no orders, stores that, and
  // closes.
  await t.at(19)
  const b = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [], 19))
  assert.equal(listed(b), '')
  await b.close()
  // At 20 s A's read lands, a cached copy from before the fill: X open. A
  // shows it until its next load.
  await t.at(20)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(a), 'X')
  // A view opened next starts from what B stored: X isn't put back.
  const c = await t.openOrdersView('M')
  assert.equal(listed(c), '')
})

test("a read of the user's trades after their trade changes only the view that asked: what's stored stays as loads and live updates left it", async () => {
  const t = setup()
  const bought = bet('T', { createdTime: START + 1000 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // u1 buys at 1 s and the broadcast is missed: their trades are read at 18 s.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  await t.land(() => t.reply('bets', [bought], 18))
  assert.equal(listed(view), 'T')
  // The next view of u1's trades starts from what's stored, and its own load
  // shows T.
  await t.at(19)
  const other = await t.tradesView('M', 'u1')
  assert.equal(listed(other), '')
  await t.land(() => t.reply('bets', [bought], 19))
  assert.equal(listed(other), 'T')
})

test("open orders turned off and on again after the trade's read was due load once", async () => {
  const t = setup()
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user trades at 1 s: the read is due at 18 s.
  await t.at(1)
  await t.trade('M')
  await t.at(2)
  await view.show({ marketId: 'M', enabled: false })
  await t.at(20)
  await view.show({ marketId: 'M' })
  assert.equal(t.out('bets'), 1)
})

test('one open orders view stores its orders in the order the updates came, a load between two live updates included', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START + 2000 })
  const z = order('Z', { userId: 'u3', createdTime: START + 1500 })
  const view = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The page is hidden and shown at 2 s: a load goes out.
  await t.at(2)
  await view.show({ marketId: 'M', visible: false })
  await view.show({ marketId: 'M', visible: true })
  // Before React renders again: X partly fills, the load lands with X and Z,
  // and Y is placed.
  const partX = { ...x, amount: 10, shares: 20, fills: [{ amount: 10 }] }
  await t.land(
    () => t.broadcast('contract/M/orders', { bets: [partX] }),
    () => t.reply('bets', [x, z], 2),
    () => t.broadcast('contract/M/orders', { bets: [y] })
  )
  assert.equal(listed(view), 'X, Z, Y')
  // As stored: a view opened after this one closes starts from it.
  await view.close()
  const other = await t.openOrdersView('M')
  assert.equal(listed(other), 'X, Z, Y')
})

test("an open orders view Suspense hid while the user cancelled an order drops it when it shows, and doesn't store its older list", async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START + 1000 })
  const a = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  const b = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // At 2 s A loads again and stores X and Y. B still shows X alone.
  await t.at(2)
  await a.show({ marketId: 'M', visible: false })
  await a.show({ marketId: 'M', visible: true })
  await t.land(() => t.reply('bets', [x, y], 2))
  assert.equal(listed(b), 'X')
  // B is hidden at 2.5 s. At 3 s the user cancels X; B shows again at 4 s.
  await t.at(2.5)
  await b.show({ marketId: 'M', suspend: true })
  await t.at(3)
  await t.trade('M', [{ ...x, isCancelled: true }])
  await t.at(4)
  await b.show({ marketId: 'M' })
  assert.equal(listed(a), 'Y')
  assert.equal(listed(b), '')
  await a.close()
  await b.close()
  const c = await t.openOrdersView('M')
  assert.equal(listed(c), 'Y')
})

test('an open orders view in StrictMode stores each order heard before its first load lands', async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START + 2000 })
  const view = await t.openOrdersView('M', { strict: true })
  await t.at(1)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [x] }))
  await t.at(2)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [y] }))
  assert.equal(listed(view), 'X, Y')
  await view.close()
  const other = await t.openOrdersView('M')
  assert.equal(listed(other), 'X, Y')
})

test('a live update for the market a view just left, heard before its subscription moves, stays out of the market it shows, and a trade there shows', async () => {
  const t = setup()
  const [a, b] = [market('A', 0.4), market('B', 0.2)]
  const view = await t.marketView(a)
  await t.at(0.1)
  await t.land(() => t.reply('market load', [a]))
  // The user buys on B at 1 s (20% to 60%).
  await t.at(1)
  await t.trade('B')
  // At 1.3 s the view moves to B; a live update for A lands once React has
  // committed that, before effects run.
  await t.at(1.3)
  await view.showAndPaint({ market: b }, () =>
    t.broadcast('contract/A', { contract: { id: 'A', prob: 0.7 } })
  )
  assert.equal(shown(view), 'B at 0.2')
  // B's read at 4 s shows the trade.
  await t.at(4)
  await t.land(() => t.reply('market read', [market('B', 0.6)], 4))
  assert.equal(shown(view), 'B at 0.6')
})

test("a cancel's reply heard by one view of the user's trades shows there, and leaves the fill another view of the same trades stored", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const first = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [x]))
  // At 1 s a second view of the same trades loads X with M$20 filled, and
  // closes.
  await t.at(1)
  const second = await t.tradesView('M', 'u1')
  const filled = { ...x, amount: 20, shares: 40, fills: [{ amount: 20 }] }
  await t.land(() => t.reply('bets', [filled], 1))
  await second.close()
  // At 1.1 s the cancel's reply, its copy from before the fill.
  await t.at(1.1)
  await t.trade('M', [{ ...x, isCancelled: true }])
  const amountOf = (view) => view.value.find((bet) => bet.id === 'X').amount
  assert.equal(listed(first), 'X cancelled')
  // The reply changed only that view: the next view of the trades starts
  // from what's stored, with the fill, and its own load shows the cancel.
  const third = await t.tradesView('M', 'u1')
  assert.equal(listed(third), 'X')
  assert.equal(amountOf(third), 20)
  await t.land(() => t.reply('bets', [{ ...filled, isCancelled: true }], 1.1))
  assert.equal(listed(third), 'X cancelled')
  assert.equal(amountOf(third), 20)
})

test("an order filled in a read of the user's trades that lands after that list closes leaves open orders", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  const trades = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: both lists read at 18 s.
  await t.at(1)
  await t.trade('M')
  await t.at(18)
  assert.equal(t.out('bets'), 2)
  // The open orders' read lands first, with a cached copy of X open.
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(book), 'X')
  // The trades list closes; its read then lands with X filled.
  await trades.close()
  await t.land(() =>
    t.reply('bets', [{ ...x, amount: 100, shares: 200, isFilled: true }], 18)
  )
  assert.equal(listed(book), '')
})

test("a cancel's reply from before a fill the user's trades showed keeps that fill, after the list switches accounts and back and a cached load lands", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const amountOf = (view) => view.value.find((bet) => bet.id === 'X').amount
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: their trades are read at 18 s, with X M$50
  // filled.
  await t.at(1)
  await t.trade('M')
  await t.at(18.1)
  const filled = { ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }
  await t.land(() => t.reply('bets', [filled], 18))
  assert.equal(amountOf(view), 50)
  // At 18.2 s the cancel's reply, its copy from before the fill.
  await t.at(18.2)
  await t.trade('M', [{ ...x, isCancelled: true }])
  assert.equal(listed(view), 'X cancelled')
  assert.equal(amountOf(view), 50)
  // At 19 s the list shows another account's trades, then the user's again:
  // its load lands with a cached copy of X from before the fill.
  await t.at(19)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [], 19))
  await view.show({ userId: 'u1' })
  await t.land(() => t.reply('bets', [x], 19))
  assert.equal(listed(view), 'X cancelled')
  assert.equal(amountOf(view), 50)
})

test('orders read again to settle loads that disagree keep an order placed while that read is out', async () => {
  const t = setup()
  const x = order('X', { createdTime: START - 1000 })
  const y = order('Y', { userId: 'u2', createdTime: START + 18_100 })
  const z = order('Z', { userId: 'u2', createdTime: START + 34_500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // The user trades at 1 s: open orders are read at 18 s. The page is
  // hidden and shown again at 17.9 s: those loads are slow.
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands first, at 18.2 s, with X. Y is placed at 18.1 s,
  // unheard; the loads land at 18.4 s with it.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  await t.at(18.4)
  await t.land(() => t.reply('bets', [x, y], 17.9))
  await t.land(() => t.reply('bets', [x, y], 17.9))
  assert.equal(listed(book), 'X')
  // Orders are read again at 34.4 s. Z is placed at 34.5 s, heard, while
  // that read is out; it lands at 35 s with a cached copy without Z.
  await t.at(34.45)
  assert.equal(t.out('bets'), 1)
  await t.at(34.5)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [z] }))
  assert.equal(listed(book), 'X, Z')
  await t.at(35)
  await t.land(() => t.reply('bets', [x, y], 34))
  assert.equal(listed(book), 'X, Y, Z')
  assert.equal(t.out('bets'), 0)
})

test("an open orders load that disagrees with the trade's read landing just before it, before React renders either, has orders read again", async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 17_000 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read sees X open; X fills at 18.3 s, unheard, and the loads see no
  // orders. All land at 18.4 s, before React renders.
  await t.at(18.4)
  await t.land(
    () => t.reply('bets', [x], 18),
    () => t.reply('bets', [], 17.9),
    () => t.reply('bets', [], 17.9)
  )
  assert.equal(listed(book), 'X')
  // Orders are read again once a cached copy can't be from before the loads
  // landed.
  await t.at(34.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [], 34))
  assert.equal(listed(book), '')
})

test('a second open orders load that disagrees puts off the read that settles them, so it reads past both', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 18_100 })
  const y = order('Y', { userId: 'u2', createdTime: START + 29_000 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands at 18.2 s with no orders. X is placed at 18.1 s and Y at
  // 29 s, unheard. One load lands at 19 s with X, the other at 30 s with
  // both.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  await t.at(19)
  await t.land(() => t.reply('bets', [x], 17.9))
  await t.at(30)
  await t.land(() => t.reply('bets', [x, y], 17.9))
  assert.equal(listed(book), '')
  // Not read at 35 s, when a cached copy could be from before Y: at 46 s.
  await t.at(45.9)
  assert.equal(t.out('bets'), 0)
  await t.at(46.1)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x, y], 46))
  assert.equal(listed(book), 'X, Y')
})

test("an open orders load without an order the trade's read held open has orders read again, though a live update touched the order earlier", async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 10_000 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  // X is placed at 10 s, heard.
  await t.at(10)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [x] }))
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands at 18.2 s with X. X fills at 18.3 s, unheard; the loads
  // land at 18.4 s without it.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  await t.at(18.4)
  await t.land(() => t.reply('bets', [], 17.9))
  await t.land(() => t.reply('bets', [], 17.9))
  assert.equal(listed(book), 'X')
  await t.at(34.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [], 34))
  assert.equal(listed(book), '')
})

test("a market view whose page load hasn't landed counts as loaded once the trade's read shows the whole market, until it moves to another", async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  assert.equal(view.value.hasLoaded, false)
  // The page load is slow. The user trades at 1 s: the market is read at
  // 4 s.
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.6')
  assert.equal(view.value.hasLoaded, true)
  // A live update since keeps it loaded.
  await t.at(5)
  await t.land(() => t.broadcast('contract/A', { contract: { prob: 0.7 } }))
  assert.equal(shown(view), 'A at 0.7')
  assert.equal(view.value.hasLoaded, true)
  // Moved to another market and back, it waits for a load.
  await view.show({ market: market('B', 0.2) })
  assert.equal(view.value.hasLoaded, false)
  await view.show({ market: market('A', 0.4) })
  assert.equal(view.value.hasLoaded, false)
})

test('a failed load sent again in the same batch as a new view of it goes once, and answers both views', async () => {
  const t = setup()
  const first = await t.positionFlagView('M', 'A')
  await t.at(0.1)
  await t.land(() => t.fail('positions of A'))
  // A second view of the same position mounts at 1.096 s, just before the
  // failed load goes again at 1.1 s: both go in the batch sent 10 ms later.
  await t.at(1.096)
  const second = await t.positionFlagView('M', 'A')
  await t.at(1.2)
  assert.equal(t.out('positions of A'), 1)
  await t.land(() => t.reply('positions of A', ['M']))
  assert.equal(first.value, true)
  assert.equal(second.value, true)
  reported.splice(0)
})

test('a read that settles open orders loads out of order, landing too late to place against live updates, is read once more, placed against the live updates since', async () => {
  const t = setup()
  const z = order('Z', { userId: 'u2', createdTime: START + 18_100 })
  const w = order('W', { userId: 'u2', createdTime: START + 160_050 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The trade's read lands at 18.2 s with no orders; the loads land at
  // 18.4 s with Z, placed at 18.1 s.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  await t.at(18.4)
  await t.land(() => t.reply('bets', [z], 17.9))
  await t.land(() => t.reply('bets', [z], 17.9))
  // The read that settles them goes at 34.4 s and lands at 160 s: too late
  // to place. Orders are read again at once.
  await t.at(160)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [z], 34))
  assert.equal(listed(book), '')
  assert.equal(t.out('bets'), 1)
  // W is placed at 160.05 s, heard at 160.1 s; the read lands at 160.2 s
  // with a cached copy from before it: W stays.
  await t.at(160.1)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [w] }))
  await t.at(160.2)
  await t.land(() => t.reply('bets', [z], 160))
  assert.equal(listed(book), 'Z, W')
  await t.at(200)
  assert.equal(t.out('bets'), 0)
})

test('a read that settles open orders loads out of order, landing too late to place, and the read after it too, loads orders once', async () => {
  const t = setup()
  const z = order('Z', { userId: 'u2', createdTime: START + 18_100 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  await t.at(18.4)
  await t.land(() => t.reply('bets', [z], 17.9))
  await t.land(() => t.reply('bets', [z], 17.9))
  // The read that settles them lands at 160 s, the one after it at 300 s:
  // both too late. Orders are loaded, once.
  await t.at(160)
  await t.land(() => t.reply('bets', [z], 34))
  await t.at(300)
  await t.land(() => t.reply('bets', [z], 160))
  assert.equal(listed(book), '')
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [z], 300))
  assert.equal(listed(book), 'Z')
  await t.at(400)
  assert.equal(t.out('bets'), 0)
})

test("an open orders load out of order without an order the trade's read kept for its live update has orders read again", async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 10_000 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  // X is placed at 10 s, heard.
  await t.at(10)
  await t.land(() => t.broadcast('contract/M/orders', { bets: [x] }))
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands at 18.2 s with a cached copy from 5 s, without X: X
  // stays, heard since. X fills at 18.3 s, unheard; the loads land at
  // 18.4 s without it.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  assert.equal(listed(book), 'X')
  await t.at(18.4)
  await t.land(() => t.reply('bets', [], 17.9))
  await t.land(() => t.reply('bets', [], 17.9))
  assert.equal(listed(book), 'X')
  await t.at(34.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [], 34))
  assert.equal(listed(book), '')
})

test('an open orders load out of order landing while the read that settles loads is out puts that read off, and drops it', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 18_100 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands at 18.2 s with no orders; one load lands at 19 s with X,
  // placed at 18.1 s: orders are read at 35 s.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  await t.at(19)
  await t.land(() => t.reply('bets', [x], 17.9))
  await t.at(35.1)
  assert.equal(t.out('bets'), 2)
  // X fills at 35.2 s, unheard. The other load, from 17.9 s, lands at 35.4 s
  // without it; the read from 35 s lands at 36 s with X open.
  await t.at(35.4)
  await t.land(() => t.reply('bets', [], 17.9))
  await t.at(36)
  await t.land(() => t.reply('bets', [x], 35))
  assert.equal(listed(book), '')
  // Orders are read again at 51.4 s.
  await t.at(51.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [], 51))
  assert.equal(listed(book), '')
})

test('an open orders load out of order that agrees with what shows still puts off the read that settles an earlier one', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 18_100 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands at 18.2 s with no orders. One load lands at 19 s with X,
  // placed at 18.1 s; X fills at 29 s, unheard, and the other lands at 30 s
  // without it.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  await t.at(19)
  await t.land(() => t.reply('bets', [x], 17.9))
  await t.at(30)
  await t.land(() => t.reply('bets', [], 17.9))
  // Not read at 35 s, when a cached copy could be from before the fill: at
  // 46 s.
  await t.at(45.9)
  assert.equal(t.out('bets'), 0)
  await t.at(46.1)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [], 46))
  assert.equal(listed(book), '')
})

test('open orders turned off drop the read that settles their loads out of order', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 18_100 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  await t.at(18.2)
  await t.land(() => t.reply('bets', [], 18))
  await t.at(19)
  await t.land(() => t.reply('bets', [x], 17.9))
  await t.land(() => t.reply('bets', [x], 17.9))
  // Turned off at 20 s: nothing is read at 35 s.
  await t.at(20)
  await book.show({ marketId: 'M', enabled: false })
  await t.at(40)
  assert.equal(t.out('bets'), 0)
})

test("a fill the user's trades learnt from their trade's read stays when the list switches accounts and back and a cached load lands", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const amountOf = (view) => view.value.find((bet) => bet.id === 'X').amount
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [x]))
  // X fills M$50 at 17 s, unheard; the trade's read at 18 s shows it.
  await t.at(1)
  await t.trade('M')
  await t.at(18.1)
  const filled = { ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }
  await t.land(() => t.reply('bets', [filled], 18))
  assert.equal(amountOf(view), 50)
  // At 19 s the list shows another account's trades, then the user's again:
  // its load lands with a cached copy of X from before the fill.
  await t.at(19)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [], 19))
  await view.show({ userId: 'u1' })
  await t.land(() => t.reply('bets', [x], 19))
  assert.equal(amountOf(view), 50)
})

test("a fill open orders learnt from the trade's read stays when the view moves to another market and back and a cached load lands", async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START - 1000 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  // X fills M$50 at 17 s, unheard; the trade's read at 18 s shows it.
  await t.at(1)
  await t.trade('M')
  await t.at(18.1)
  const filled = { ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }
  await t.land(() => t.reply('bets', [filled], 18))
  assert.equal(book.value[0].amount, 50)
  // At 19 s the view moves to N, then back to M at 20 s: its load lands
  // with a cached copy of X from before the fill.
  await t.at(19)
  await book.show({ marketId: 'N' })
  await t.land(() => t.reply('bets', [], 19))
  await t.at(20)
  await book.show({ marketId: 'M' })
  await t.land(() => t.reply('bets', [x], 20))
  assert.equal(listed(book), 'X')
  assert.equal(book.value[0].amount, 50)
})

test("a market view whose page load found no market shows the trade's read of it, and counts as loaded", async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  await t.at(0.2)
  await t.land(() => t.reply('market load', []))
  assert.equal(shown(view), 'A at 0.4')
  assert.equal(view.value.hasLoaded, false)
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  await t.land(() => t.reply('market read', [market('A', 0.7)]))
  assert.equal(shown(view), 'A at 0.7')
  assert.equal(view.value.hasLoaded, true)
})

test('two failed loads of the same position, sent again in the same batch, go once and answer both views', async () => {
  const t = setup()
  const first = await t.positionFlagView('M', 'A')
  await t.at(0.1)
  const second = await t.positionFlagView('M', 'A')
  await t.at(0.2)
  assert.equal(t.out('positions of A'), 2)
  // Both fail at 0.5 s: both go again at 1.5 s, in one batch.
  await t.at(0.5)
  await t.land(
    () => t.fail('positions of A'),
    () => t.fail('positions of A')
  )
  await t.at(1.6)
  assert.equal(t.out('positions of A'), 1)
  await t.land(() => t.reply('positions of A', ['M']))
  assert.equal(first.value, true)
  assert.equal(second.value, true)
  reported.splice(0)
})

test("a cancel's reply keeps the fill one view of the user's trades loaded, when another view stored a cached copy over it, after the list switches accounts and back", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const filled = { ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }
  const amountOf = (view) => view.value.find((bet) => bet.id === 'X').amount
  // Two views of the list: A's load lands with X's M$50 fill, unheard; B's
  // with a cached copy from before it, stored over A's.
  const a = await t.tradesView('M', 'u1')
  const b = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [filled]))
  await t.land(() => t.reply('bets', [x]))
  assert.equal(amountOf(a), 50)
  assert.equal(amountOf(b), 0)
  // At 2 s the cancel's reply, its copy from before the fill.
  await t.at(2)
  await t.trade('M', [{ ...x, isCancelled: true }])
  assert.equal(listed(a), 'X cancelled')
  assert.equal(amountOf(a), 50)
  // At 3 s A shows another account's trades, then the user's again: its
  // load lands with a cached copy of X from before the fill.
  await t.at(3)
  await a.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [], 3))
  await a.show({ userId: 'u1' })
  await t.land(() => t.reply('bets', [x], 3))
  assert.equal(listed(a), 'X cancelled')
  assert.equal(amountOf(a), 50)
})

test("an open orders load sent just after the trade's read, landing after it with a cached copy from before an order the read showed, keeps that order and has orders read again", async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 17_500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  // The user trades at 1 s: the read goes at 18 s. The page is shown again
  // at 18.2 s.
  await t.at(1)
  await t.trade('M')
  await t.at(18.2)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands at 18.3 s with X, placed at 17.5 s, unheard. The loads
  // land at 18.4 s with a cached copy from before X.
  await t.at(18.3)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(book), 'X')
  await t.at(18.4)
  await t.land(() => t.reply('bets', [], 18.2))
  await t.land(() => t.reply('bets', [], 18.2))
  assert.equal(listed(book), 'X')
  // Orders are read again at 34.4 s.
  await t.at(34.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x], 34))
  assert.equal(listed(book), 'X')
  await t.at(60)
  assert.equal(t.out('bets'), 0)
  assert.equal(listed(book), 'X')
})

test("an order the trade's read showed comes back once orders are read again, when the view moves to another market and back and its load holds a cached copy from before it", async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START + 17_500 })
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', []))
  await t.at(1)
  await t.trade('M')
  await t.at(18.3)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(book), 'X')
  // To N at 19 s, back to M at 20 s: M's load lands with a cached copy from
  // before X.
  await t.at(19)
  await book.show({ marketId: 'N' })
  await t.land(() => t.reply('bets', [], 19))
  await t.at(20)
  await book.show({ marketId: 'M' })
  await t.land(() => t.reply('bets', [], 20))
  // Orders are read again 16 s later: X shows.
  await t.at(36.6)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x], 36))
  assert.equal(listed(book), 'X')
})

test('a read that settles open orders, put off as it lands, keeps the fills it holds', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START - 1000 })
  const filled = { ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }
  const book = await t.openOrdersView('M')
  await t.land(() => t.reply('bets', [x]))
  await t.at(1)
  await t.trade('M')
  await t.at(17.9)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  // The read lands at 18.2 s; one load at 19 s, after it: orders are read
  // at 35 s.
  await t.at(18.2)
  await t.land(() => t.reply('bets', [x], 18))
  await t.at(19)
  await t.land(() => t.reply('bets', [x], 17.9))
  await t.at(35.1)
  assert.equal(t.out('bets'), 2)
  // The other load lands at 35.4 s: that read is put off to 51.4 s. X fills
  // M$50 at 35.8 s, unheard; the read from 35 s lands at 36 s with it.
  await t.at(35.4)
  await t.land(() => t.reply('bets', [x], 17.9))
  await t.at(36)
  await t.land(() => t.reply('bets', [filled], 35))
  assert.equal(book.value[0].amount, 50)
  // The read from 51.4 s gets a cached copy from before the fill.
  await t.at(51.5)
  assert.equal(t.out('bets'), 1)
  await t.land(() => t.reply('bets', [x], 51))
  assert.equal(listed(book), 'X')
  assert.equal(book.value[0].amount, 50)
})

test('an open orders load out of order landing after the book is turned off reads nothing', async () => {
  const t = setup()
  const x = order('X', { userId: 'u2', createdTime: START - 1000 })
  const book = await t.openOrdersView('M')
  // Shown again at 1 s; those loads land first, at 1.5 s.
  await t.at(1)
  await book.show({ marketId: 'M', visible: false })
  await book.show({ marketId: 'M', visible: true })
  await t.at(1.5)
  await t.land(() => t.reply('bets', [x], 1))
  await t.land(() => t.reply('bets', [x], 1))
  // Turned off at 2 s; the load from 0 s lands at 3 s.
  await t.at(2)
  await book.show({ marketId: 'M', enabled: false })
  await t.at(3)
  await t.land(() => t.reply('bets', [x]))
  await t.at(30)
  assert.equal(t.out('bets'), 0)
})

test("a bet the user's trades learnt from their trade's read stays when the list switches accounts and back and a cached load from before it lands", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 17_500 })
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', []))
  // X is placed at 17.5 s in another tab, unheard: the trade's read at 18 s
  // shows it.
  await t.at(1)
  await t.trade('M')
  await t.at(18.1)
  await t.land(() => t.reply('bets', [x], 18))
  assert.equal(listed(view), 'X')
  await t.at(19)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [], 19))
  await view.show({ userId: 'u1' })
  await t.land(() => t.reply('bets', [], 19))
  assert.equal(listed(view), 'X')
})

test("a fill the user's trades learnt from their trade's read stays through a load that lands minutes later on a busy market", async () => {
  const t = setup()
  const x = order('X', { createdTime: START + 500 })
  const filled = { ...x, amount: 50, shares: 125, fills: [{ amount: 50 }] }
  const amountOf = (view) => view.value.find((bet) => bet.id === 'X').amount
  const others = (n, at) =>
    Array.from({ length: n }, (_, i) =>
      bet(`o${at}-${i}`, { userId: 'u3', createdTime: START + at * 1000 })
    )
  const view = await t.tradesView('M', 'u1')
  await t.land(() => t.reply('bets', [x]))
  await t.at(1)
  await t.trade('M')
  await t.at(18.1)
  await t.land(() => t.reply('bets', [filled], 18))
  assert.equal(amountOf(view), 50)
  // Switched to another account and back at 19 s: its load is slow.
  await t.at(19)
  await view.show({ userId: 'u2' })
  await t.land(() => t.reply('bets', [], 19))
  await view.show({ userId: 'u1' })
  // Over a thousand bets are heard at 139 s and 140 s.
  await t.at(139)
  await t.land(() =>
    t.broadcast('contract/M/new-bet', { bets: others(1001, 139) })
  )
  await t.at(140)
  await t.land(() =>
    t.broadcast('contract/M/new-bet', { bets: others(1, 140) })
  )
  // The load from 19 s lands at 145 s with a cached copy from before the
  // fill.
  await t.at(145)
  await t.land(() => t.reply('bets', [x], 19))
  assert.equal(amountOf(view), 50)
})

test("a market view whose page load found no market keeps a newer market its page passes in, over the trade's read from before it", async () => {
  const t = setup()
  const view = await t.marketView(market('A', 0.4))
  await t.at(0.2)
  await t.land(() => t.reply('market load', []))
  await t.at(1)
  await t.trade('A')
  // The read goes at 4 s; the page passes in the market at 0.8 at 4.1 s.
  await t.at(4.05)
  assert.equal(t.out('market read'), 1)
  const passed = market('A', 0.8)
  await t.at(4.1)
  await view.show({ market: passed })
  assert.equal(shown(view), 'A at 0.8')
  // The read lands at 4.2 s at 0.6: from before. It's read again.
  await t.at(4.2)
  await t.land(() => t.reply('market read', [market('A', 0.6)]))
  assert.equal(shown(view), 'A at 0.8')
  // Read again unchanged, it keeps the market the page passed in.
  for (const at of [7, 10, 15]) {
    await t.at(at)
    while (t.out('market read'))
      await t.land(() => t.reply('market read', [market('A', 0.8)]))
  }
  assert.equal(shown(view), 'A at 0.8')
  assert.equal(view.value.contract, passed)
  assert.equal(view.value.hasLoaded, true)
})

test("a market view whose page load hasn't landed counts as loaded once the trade's read finds the market unchanged, for that visit only", async () => {
  const t = setup()
  const a = market('A', 0.4)
  const view = await t.marketView(a)
  await t.at(1)
  await t.trade('A')
  await t.at(4)
  await t.land(() => t.reply('market read', [market('A', 0.4)]))
  assert.equal(shown(view), 'A at 0.4')
  assert.equal(view.value.hasLoaded, true)
  // Moved to another market and back to the same one: it waits for a load.
  await view.show({ market: market('B', 0.2) })
  await view.show({ market: a })
  assert.equal(view.value.hasLoaded, false)
})

test("a failed load sent again with another view's failed load of the same position goes with the most tries left", async () => {
  const t = setup()
  const first = await t.positionFlagView('M', 'A')
  // The first view's load fails at 0.5 s: sent again at 1.5 s.
  await t.at(0.5)
  await t.land(() => t.fail('positions of A'))
  // A second view mounts at 1 s: its own load goes at once.
  await t.at(1)
  const second = await t.positionFlagView('M', 'A')
  await t.at(1.55)
  assert.equal(t.out('positions of A'), 2)
  // Both fail at 1.6 s, the first view's second try first: sent again
  // together at 2.6 s, as one request.
  await t.at(1.6)
  await t.land(
    () => t.fail('positions of A', 1.5),
    () => t.fail('positions of A')
  )
  await t.at(2.7)
  assert.equal(t.out('positions of A'), 1)
  // That fails too: one more try is left, at 3.7 s.
  await t.land(() => t.fail('positions of A'))
  await t.at(3.8)
  assert.equal(t.out('positions of A'), 1)
  await t.land(() => t.reply('positions of A', ['M']))
  assert.equal(first.value, true)
  assert.equal(second.value, true)
  reported.splice(0)
})
