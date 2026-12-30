const assert = require('node:assert/strict')
const { test, afterEach } = require('node:test')
const { JSDOM } = require('./runtime/node_modules/jsdom')
const React = require('react')
const { createRoot } = require('react-dom/client')
const { load } = require('./load-ts.cjs')
const { liveContracts } = require('./live-contract.cjs')
const { act } = React
const dom = new JSDOM('<body></body>', {
  url: 'https://preview.vercel.app/browse',
})
global.window = dom.window
global.document = dom.window.document
global.IS_REACT_ACT_ENVIRONMENT = true
window.scrollTo = () => {}
const globals = { window, document, process, AbortController }
const useEvent = load('client-common/src/hooks/use-event.ts', {
  react: React,
  'client-common/hooks/use-safe-layout-effect': {
    useSafeLayoutEffect: React.useLayoutEffect,
  },
})
const json = load('common/src/util/json.ts', {})
const persistent = load('web/hooks/use-persistent-local-state.ts', {
  react: React,
  'common/util/json': json,
  'web/lib/util/local': { safeLocalStorage: undefined },
  'client-common/hooks/use-persistent-in-memory-state': {
    isFunction: (v) => typeof v === 'function',
  },
  'client-common/hooks/use-event': useEvent,
  'web/hooks/use-is-client': { useIsClient: () => true },
})
const random = load('common/src/util/random.ts', {})
const ab = load('common/src/ab-test.ts', { './util/random': random })
const rules = load('common/src/browse-rollout.ts', { './ab-test': ab })
const mounted = []
async function mount(render, renderValue = false) {
  const element = document.createElement('div')
  document.body.appendChild(element)
  const root = createRoot(element)
  mounted.push(root)
  let value
  function Probe() {
    value = render()
    return renderValue ? value : null
  }
  await act(async () => root.render(React.createElement(Probe)))
  return {
    get value() {
      return value
    },
    rerender: () => act(async () => root.render(React.createElement(Probe))),
  }
}

function visibilityFixture() {
  const observers = []
  const timers = new Map()
  let nextTimer = 0
  class IntersectionObserver {
    constructor(callback) {
      this.callback = callback
      this.active = false
      observers.push(this)
    }
    observe() {
      this.active = true
    }
    unobserve() {
      this.active = false
    }
    disconnect() {
      this.active = false
    }
    emit(visible) {
      this.callback([{ isIntersecting: visible }])
    }
  }
  const { LoadMoreUntilNotVisible } = load(
    'web/components/widgets/visibility-observer.tsx',
    {
      react: React,
      'react/jsx-runtime': require('react/jsx-runtime'),
      'client-common/hooks/use-event': useEvent,
    },
    {
      ...globals,
      IntersectionObserver,
      setTimeout: (callback) => {
        const id = ++nextTimer
        timers.set(id, callback)
        return id
      },
      clearTimeout: (id) => timers.delete(id),
    }
  )
  return {
    Loader: LoadMoreUntilNotVisible,
    observers,
    timers,
    tick: () => {
      const pending = [...timers.values()]
      timers.clear()
      pending.forEach((callback) => callback())
    },
  }
}

test('load-more cancels a scheduled repeat when its sentinel unmounts', async () => {
  const f = visibilityFixture()
  let calls = 0
  let show = true
  const probe = await mount(
    () =>
      show
        ? React.createElement(f.Loader, {
            loadMore: async () => {
              calls++
              return true
            },
          })
        : null,
    true
  )
  await act(async () => f.observers.at(-1).emit(true))
  assert.equal(calls, 1)
  assert.equal(f.timers.size, 1)
  show = false
  await probe.rerender()
  await act(async () => f.tick())
  assert.equal(calls, 1, 'an unmounted sentinel must not load again')
  assert.equal(f.timers.size, 0)
})

test('load-more cannot restart when an in-flight request resolves after unmount', async () => {
  const f = visibilityFixture()
  const page = deferred()
  let calls = 0
  let show = true
  const probe = await mount(
    () =>
      show
        ? React.createElement(f.Loader, {
            loadMore: () => {
              calls++
              return page.promise
            },
          })
        : null,
    true
  )
  const observer = f.observers.at(-1)
  await act(async () => observer.emit(true))
  show = false
  await probe.rerender()
  // An observer notification already queued before disconnect is stale too.
  await act(async () => observer.emit(true))
  await act(async () => page.resolve(true))
  await act(async () => f.tick())
  assert.equal(calls, 1)
  assert.equal(f.timers.size, 0)
})

test('load-more stays serial and resumes on visibility in StrictMode', async () => {
  const f = visibilityFixture()
  const page = deferred()
  let calls = 0
  await mount(
    () =>
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(f.Loader, {
          loadMore: async () => {
            calls++
            return calls === 1 ? page.promise : false
          },
        })
      ),
    true
  )
  const observer = f.observers.at(-1)
  await act(async () => {
    observer.emit(true)
    observer.emit(true)
  })
  assert.equal(
    calls,
    1,
    'visibility callbacks must not start overlapping loops'
  )
  await act(async () => page.resolve(true))
  assert.equal(f.timers.size, 1)
  await act(async () => observer.emit(false))
  await act(async () => f.tick())
  assert.equal(calls, 1)
  await act(async () => observer.emit(true))
  assert.equal(calls, 2)
  assert.equal(f.timers.size, 0, 'exhausted results must stop pagination')
})

async function settleUntil(check) {
  const deadline = Date.now() + 3000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'React did not reach the expected state')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('a lens switch cannot let an orphaned sentinel paginate the new feed', async () => {
  // Use normal React scheduling: act() can batch away the intermediate loading
  // render that unmounts the old sentinel during a real query change.
  global.IS_REACT_ACT_ENVIRONMENT = false
  const f = visibilityFixture()
  const calls = []
  const useMarkets = markets(async (_, args) => {
    calls.push(args)
    return [0, 1].map((i) => ({ id: `${args.sort}-${args.offset + i}` }))
  })
  let feed
  function Feed({ sort }) {
    feed = useMarkets({ sort }, 2)
    return feed.contracts && feed.hasMore
      ? React.createElement(f.Loader, { loadMore: feed.loadMore })
      : null
  }
  const element = document.createElement('div')
  document.body.appendChild(element)
  const root = createRoot(element)
  try {
    root.render(React.createElement(Feed, { sort: 'score' }))
    await settleUntil(() => f.observers.some((o) => o.active))
    f.observers.at(-1).emit(true)
    await settleUntil(() => feed.contracts?.length === 4 && f.timers.size > 0)
    root.render(React.createElement(Feed, { sort: 'most-popular' }))
    await settleUntil(
      () =>
        feed.contracts?.[0]?.id === 'most-popular-0' && f.observers.length > 1
    )
    assert.equal(f.observers[0].active, false)
    const before = calls.length
    // Neither a new observation nor user scrolling has made the new sentinel visible.
    f.tick()
    await new Promise((resolve) => setTimeout(resolve, 30))
    f.tick()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(calls.length, before, 'old loop must not page the new lens')
    assert.equal(feed.contracts.length, 2)
    assert.equal(f.timers.size, 0)
    // Normal pagination still works once the replacement sentinel is visible.
    f.observers.at(-1).emit(true)
    await settleUntil(() => feed.contracts.length === 4)
    root.unmount()
    const afterUnmount = calls.length
    f.tick()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(
      calls.length,
      afterUnmount,
      'navigation away must stop requests'
    )
    assert.equal(f.timers.size, 0)
  } finally {
    root.unmount()
    global.IS_REACT_ACT_ENVIRONMENT = true
  }
})
afterEach(async () => {
  await act(async () => mounted.splice(0).forEach((root) => root.unmount()))
  document.body.innerHTML = ''
})
const zod = require('zod')
let bdlEnabled = true
const rollout = { isSportsBdlEnabled: () => bdlEnabled }
const marketSearchTypes = load('common/src/api/market-search-types.ts', {
  '../bdl/rollout': rollout,
  zod,
  './zod-types': load('common/src/api/zod-types.ts', { zod }),
})

function markets(api) {
  const transport = {
    APIError: class APIError extends Error {},
    api: async (name, params, options) => {
      const page = await api(name, params, options)
      if (!params.sportsDiscovery || !page.length) return page
      return page.map((row, i) =>
        i === page.length - 1 ? { ...row, sportsDiscoveryFiltered: true } : row
      )
    },
  }
  const discovery = load('web/lib/api/discovery-markets.ts', {
    'common/api/market-search-types': marketSearchTypes,
    // The existing lifecycle fixtures contain only ordinary markets.
    'common/sports-discovery': { isOfficialSportsGameMarket: () => false },
    './api': transport,
  })
  return load(
    'web/components/browse-v2/use-browse-markets.ts',
    {
      react: React,
      lodash: require('lodash'),
      'next/router': { useRouter: () => ({ pathname: '/browse' }) },
      'client-common/hooks/use-event': useEvent,
      'web/lib/api/discovery-markets': discovery,
      'common/bdl/rollout': rollout,
    },
    { AbortController }
  ).useBrowseMarkets
}

// Exercise the actual Browse caller and pagination hook, replacing only the
// surrounding widgets and network boundary.
function browsePageFixture(query = {}, results = []) {
  const empty = () => null
  const shared = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    clsx: { default: require('clsx') },
    '@heroicons/react/outline': {
      SearchIcon: empty,
      ViewGridIcon: empty,
      ViewListIcon: empty,
      XIcon: empty,
    },
  }
  const lenses = load('web/components/browse-v2/lens-bar.tsx', {
    ...shared,
    '@headlessui/react': {},
    '@heroicons/react/solid': {},
    'common/topics': { SEARCH_TOPICS_TO_SUBTOPICS: {} },
    'common/util/string': { removeEmojis: (value) => value },
  })
  const calls = []
  let controls
  window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })
  const Market = ({ contract }) =>
    React.createElement('div', { 'data-market-id': contract.id })
  const { BrowseV2 } = load(
    'web/components/browse-v2/browse-v2.tsx',
    {
      ...shared,
      'client-common/hooks/use-persistent-in-memory-state': {
        usePersistentInMemoryState: React.useState,
      },
      'next/router': { useRouter: () => ({ isReady: true, query }) },
      'web/components/widgets/visibility-observer': {
        LoadMoreUntilNotVisible: empty,
      },
      'web/hooks/use-persistent-local-state': persistent,
      'web/hooks/use-is-mobile': { useIsMobile: () => false },
      'web/hooks/use-user': { useUser: () => null },
      'web/lib/firebase/users': { firebaseLogin: empty },
      'web/lib/service/analytics': { track: empty },
      'web/lib/supabase/groups': { listGroupsBySlug: async () => [] },
      './browse-topics': {
        BrowseTopicsProvider: ({ children }) => children,
        useBrowseTopics: () => ({
          version: 0,
          followed: [],
          isExcluded: () => false,
        }),
      },
      './hub-cards': { HubCards: empty },
      './hub-fold': { isHubMarket: () => false },
      './lens-bar': {
        ...lenses,
        LensBar: (props) => {
          controls = props
          return null
        },
      },
      './market-card': {
        MarketCard: Market,
        MarketListRow: Market,
        MarketCardSkeleton: empty,
        MarketRowSkeleton: empty,
      },
      './market-shelves': {
        ClosingSoonList: empty,
        MoversStrip: empty,
        NewMarketsList: empty,
      },
      './use-browse-markets': {
        useBrowseMarkets: markets(async (endpoint, params) => {
          assert.equal(endpoint, 'search-markets-full')
          calls.push(params)
          return results
        }),
      },
      './your-topics-modal': { YourTopicsModal: empty },
      './use-scroll-reveal': { useScrollReveal: empty },
      './search-results': { SearchResults: empty, SearchTabs: empty },
    },
    { ...globals, setTimeout, clearTimeout }
  )
  return {
    calls,
    get controls() {
      return controls
    },
    mount: () => mount(() => React.createElement(BrowseV2), true),
  }
}

test('Closing soonest preserves closing-week and substitutes open for all', async () => {
  const f = browsePageFixture({ s: 'close-date', f: 'closing-week' })
  await f.mount()
  assert.equal(f.calls.at(-1).sort, 'close-date')
  assert.equal(f.calls.at(-1).filter, 'closing-week')
  await act(async () =>
    f.controls.onFilters({ ...f.controls.filters, status: 'all' })
  )
  assert.equal(f.calls.at(-1).sort, 'close-date')
  assert.equal(f.calls.at(-1).filter, 'open')
})

test('Browse enables semantic text search, omits it for browsing and keeps server order', async () => {
  const f = browsePageFixture({ q: '  climate  ' }, [
    { id: 'z-lexical', searchMatchType: 'lexical' },
    { id: 'a-semantic', searchMatchType: 'semantic' },
  ])
  await f.mount()
  assert.equal(f.calls.at(-1).term, 'climate')
  assert.equal(f.calls.at(-1).enableSemanticSearch, true)
  assert.deepEqual(
    [...document.querySelectorAll('[data-market-id]')].map((element) =>
      element.getAttribute('data-market-id')
    ),
    ['z-lexical', 'a-semantic']
  )
  for (const query of [{}, { q: '   ' }]) {
    const browsing = browsePageFixture(query)
    await browsing.mount()
    assert.equal(browsing.calls.at(-1).enableSemanticSearch, undefined)
  }
})

function browseFixture() {
  const AuthContext = React.createContext(null)
  const events = []
  const auth = { currentUser: null }
  const { useBrowseView } = load(
    'web/components/browse-v2/use-browse-view.ts',
    {
      react: React,
      'common/browse-rollout': rules,
      'web/lib/util/event-environment': load(
        'web/lib/util/event-environment.ts',
        {},
        globals
      ),
      'next/router': { useRouter: () => ({ pathname: '/home' }) },
      'web/components/auth-context': { AuthContext },
      'web/hooks/use-persistent-local-state': persistent,
      'web/lib/firebase/users': { auth },
      'web/lib/service/analytics': {
        track: (name, data) => events.push({ name, data }),
      },
      'web/lib/util/device-token': {
        getDeviceHistory: () => undefined,
        ensureDeviceToken: () => 'ephemeral',
      },
    },
    globals
  )
  return { useBrowseView, events, auth, AuthContext }
}

test('blocked storage: opt in to new Browse, settle the lens and fetch markets', async () => {
  const { useBrowseView, events } = browseFixture()
  const calls = []
  const useMarkets = markets(async (...args) => {
    calls.push(args)
    return [{ id: 'first' }]
  })
  const probe = await mount(() => {
    const view = useBrowseView()
    const [lens, , ready] = persistent.usePersistentLocalState(
      'best',
      'browse-v2-lens'
    )
    const feed = useMarkets(
      view.ready && view.view === 'new' && ready
        ? { sort: 'score' }
        : undefined,
      40
    )
    return { view, ready, lens, feed }
  })
  assert.equal(probe.value.view.view, 'legacy')
  assert.equal(calls.length, 0)
  await act(async () => probe.value.view.setView('new'))
  assert.equal(probe.value.ready, true)
  assert.equal(probe.value.lens, 'best')
  assert.equal(probe.value.feed.contracts[0].id, 'first')
  assert.equal(calls.length, 1)
  assert.equal(
    events.filter((e) => e.name === rules.BROWSE_TOGGLE_EVENT).length,
    1
  )
})

test('signed-out /home does not enroll or expose a layout before redirect', async () => {
  const { useBrowseView, events } = browseFixture()
  let enabled = false
  const probe = await mount(() => useBrowseView({ enabled }))
  assert.equal(probe.value.ready, false)
  assert.equal(events.length, 0)
  // An actual public browse route can then enable the same hook.
  enabled = true
  await probe.rerender()
  assert.equal(probe.value.ready, true)
  assert.equal(events.length, 1)
  enabled = false
  await probe.rerender()
  assert.equal(probe.value.ready, false)
  assert.equal(events.length, 1)
})

test('the real Home page disables enrollment for loading and signed-out users', async () => {
  const { useBrowseView, events } = browseFixture()
  let user
  const empty = () => null
  const { default: Home } = load(
    'web/pages/home/index.tsx',
    {
      'react/jsx-runtime': require('react/jsx-runtime'),
      'next/router': {},
      'web/components/SEO': { SEO: empty },
      'web/components/home/daily-stats': { DailyStats: empty },
      'web/components/layout/page': { Page: empty },
      'web/components/nav/banner': { DowntimeBanner: empty },
      'web/components/onboarding/welcome': { Welcome: empty },
      'web/components/onboarding/verification-result-modal': {
        VerificationResultModal: empty,
      },
      'web/components/user/flagged-account-banner': {
        FlaggedAccountBanner: empty,
      },
      'web/components/wrapped/wrapped-banner': { WrappedBanner: empty },
      'web/hooks/use-redirect-if-signed-out': { useRedirectIfSignedOut: empty },
      'web/hooks/use-save-referral': { useSaveReferral: empty },
      'web/hooks/use-user': { useUser: () => user },
      'web/lib/service/analytics': { track: empty },
      '../browse': { BrowsePageContent: empty, BrowseViewToggle: empty },
      'web/components/browse-v2/use-browse-view': { useBrowseView },
      'web/public/custom-components/manaCoin': { ManaCoin: empty },
    },
    globals
  )
  const probe = await mount(() => Home())
  assert.equal(events.length, 0)
  user = null
  await probe.rerender()
  assert.equal(events.length, 0)
})

test('disabled rollout keeps the original browse pagination and sitemap entries for official sports', async () => {
  bdlEnabled = false
  try {
    const sport = {
      id: 'game',
      creatorUsername: 'ManifoldSports',
      slug: 'game',
      sportsEventId: 'fd-90',
      createdTime: 100,
      volume24Hours: 20,
    }
    const calls = []
    const useMarkets = markets(async (_name, params) => {
      calls.push(params)
      return calls.length === 1 ? [sport] : []
    })
    const probe = await mount(() => useMarkets({ sort: 'newest' }, 1))
    await act(async () => probe.value.loadMore())
    assert.equal(probe.value.contracts[0].id, sport.id)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].beforeTime, 100)
    for (const params of calls) {
      assert.equal(Object.hasOwn(params, 'sportsDiscovery'), false)
      assert.equal(Object.hasOwn(params, 'sportsDiscoveryCursor'), false)
    }

    const reads = []
    const discovery = load('web/lib/api/discovery-markets.ts', {
      'common/api/market-search-types': marketSearchTypes,
      'common/sports-discovery': { isOfficialSportsGameMarket: () => true },
      './api': {
        api: async (name, params) => {
          reads.push([name, params])
          return [sport]
        },
      },
    })
    const sitemap = load('web/pages/server-sitemap.xml.tsx', {
      'next-sitemap': { getServerSideSitemap: (_ctx, fields) => fields },
      'web/lib/api/discovery-markets': discovery,
    })
    const fields = await sitemap.getServerSideProps({})
    assert.equal(fields[0].loc, 'https://manifold.markets/ManifoldSports/game')
    assert.equal(reads.length, 1)
    assert.equal(reads[0][0], 'search-markets-full')
    assert.deepEqual(
      { ...reads[0][1] },
      { term: '', filter: 'all', sort: 'score', limit: 1000 }
    )
  } finally {
    bdlEnabled = true
  }
})

for (const sort of ['score', 'newest']) {
  test(`failed ${sort} page retries the same cursor and preserves existing results`, async () => {
    const calls = []
    const first = [
      { id: 'a', createdTime: 10 },
      { id: 'b', createdTime: 10 },
    ]
    const useMarkets = markets(async (_, args) => {
      calls.push(args)
      if (calls.length === 1) return first
      if (calls.length === 2) throw new Error('offline')
      return [{ id: 'c', createdTime: 10 }]
    })
    const probe = await mount(() => useMarkets({ sort }, 2))
    await act(async () => probe.value.loadMore())
    assert.match(probe.value.error, /offline/)
    assert.equal(probe.value.hasMore, false)
    assert.deepEqual(
      probe.value.contracts.map((c) => c.id),
      ['a', 'b']
    )
    await act(async () => probe.value.retry())
    assert.deepEqual(calls[2], calls[1])
    assert.equal(calls[2].offset, sort === 'newest' ? 0 : 2)
    assert.equal(calls[2].beforeTime, undefined)
    assert.equal(
      calls[2].sportsDiscoveryCursor,
      sort === 'newest' ? '10:b' : undefined
    )
    assert.deepEqual(
      probe.value.contracts.map((c) => c.id),
      ['a', 'b', 'c']
    )
    assert.equal(probe.value.error, undefined)
  })
}

test('failed first page can retry, and stale query responses cannot replace it', async () => {
  let resolveOld
  let calls = 0
  const useMarkets = markets(async (_, args) => {
    calls++
    if (args.term === 'old')
      return new Promise((resolve) => {
        resolveOld = resolve
      })
    if (calls === 2) throw new Error('offline')
    return [{ id: 'new' }]
  })
  let term = 'old'
  const probe = await mount(() => useMarkets({ term }, 2))
  term = 'new'
  await probe.rerender()
  await act(async () => resolveOld([{ id: 'old' }]))
  assert.match(probe.value.error, /offline/)
  await act(async () => probe.value.retry())
  assert.equal(probe.value.contracts[0].id, 'new')
})

test('inactive search categories do not request data', async () => {
  const { useSearchResults } = load(
    'web/components/browse-v2/use-search-results.ts',
    {
      react: React,
      lodash: require('lodash'),
      'client-common/hooks/use-event': useEvent,
    },
    globals
  )
  let enabled = false
  let calls = 0
  const probe = await mount(() =>
    useSearchResults(
      'mnx',
      20,
      async () => {
        calls++
        return []
      },
      enabled
    )
  )
  assert.equal(calls, 0)
  enabled = true
  await probe.rerender()
  assert.equal(calls, 1)
})

test('Supabase auth can reset REST and realtime credentials after logout', () => {
  const realtime = []
  const db = {
    rest: { headers: {} },
    realtime: { setAuth: (token) => realtime.push(token) },
  }
  const { updateSupabaseAuth } = load(
    'web/lib/supabase/db.ts',
    {
      'common/supabase/utils': { createClient: () => db },
      'common/envs/constants': { ENV_CONFIG: {} },
    },
    { process: { env: {} } }
  )
  updateSupabaseAuth('old-account')
  assert.equal(db.rest.headers.Authorization, 'Bearer old-account')
  updateSupabaseAuth(undefined)
  assert.equal(db.rest.headers.Authorization, undefined)
  assert.deepEqual(realtime, ['old-account', null])
})

async function authFixture() {
  const noop = () => {}
  const auth = { currentUser: null }
  const realtime = []
  const db = {
    rest: { headers: {} },
    realtime: { setAuth: (token) => realtime.push(token) },
  }
  const supabase = load(
    'web/lib/supabase/db.ts',
    {
      'common/supabase/utils': { createClient: () => db },
      'common/envs/constants': { ENV_CONFIG: {} },
    },
    { process: { env: {} } }
  )
  // The provider listens for ID token changes more than once (its own
  // profile loading, and the websocket's identity): a change reaches them all.
  const listeners = []
  // Who the websocket client was last told is signed in.
  const websocketUsers = []
  const listener = (user) =>
    Promise.all(listeners.map((notify) => notify(user)))
  let tokenRequest = async () => ({ jwt: `jwt-${auth.currentUser.uid}` })
  const { AuthProvider } = load(
    'web/components/auth-context.tsx',
    {
      react: React,
      'react/jsx-runtime': require('react/jsx-runtime'),
      lodash: require('lodash'),
      'firebase/auth': {
        onIdTokenChanged: (_, callback) => {
          listeners.push(callback)
          return noop
        },
      },
      'web/lib/firebase/users': { auth, firebaseLogout: async () => {} },
      'web/lib/api/api': {
        getSupabaseToken: () => tokenRequest(),
        createUser: () => {
          throw new Error('Unexpected signup')
        },
      },
      'web/hooks/use-state-check-equality': {
        useStateCheckEquality: React.useState,
      },
      'common/envs/constants': {
        AUTH_COOKIE_NAME: 'auth',
        BANNED_TRADING_USER_IDS: [],
        TEN_YEARS_SECS: 315360000,
      },
      'web/lib/util/cookie': { getCookie: noop, setCookie: noop },
      'web/lib/native/native-messages': {
        nativePassUsers: noop,
        nativeSetStreak: noop,
        nativeSignOut: noop,
      },
      'web/lib/native/is-native': {
        clearLocalStoragePreservingNativeInfo: noop,
      },
      'common/native-message': { streakBonusPerDay: () => 0 },
      'web/lib/util/local': { safeLocalStorage: undefined },
      'web/hooks/use-save-visits': { getSavedContractVisitsLocally: () => [] },
      'web/hooks/use-user': {
        useWebsocketUser: noop,
        useWebsocketPrivateUser: noop,
      },
      'client-common/hooks/use-websocket-user': {
        trackUserChanges: () => ({ since: {}, stop: noop }),
      },
      'client-common/hooks/use-api-subscription': {
        setWebsocketFirebaseUser: (user) =>
          websocketUsers.push(user?.uid ?? null),
        setWebsocketLocalUser: noop,
      },
      'web/hooks/use-effect-check-equality': {
        useEffectCheckEquality: React.useEffect,
      },
      'web/lib/supabase/users': {
        getUserSafe: async (id) => ({ id }),
        getPrivateUserSafe: async () => ({ id: auth.currentUser.uid }),
      },
      'react-hot-toast': { default: { success: noop } },
      'web/lib/util/device-token': { ensureDeviceToken: () => 'device' },
      './layout/row': { Row: noop },
      './widgets/token-number': { TokenNumber: noop },
      'web/lib/supabase/db': supabase,
      'common/util/api': { setLocalOnlyUserId: noop },
    },
    { ...globals, process: { env: {} }, console: { error: noop } }
  )
  const probe = await mount(() =>
    AuthProvider({ children: null, serverUser: null })
  )
  return {
    db,
    realtime,
    websocketUsers,
    probe,
    request: (fn) => {
      tokenRequest = fn
    },
    change: (uid) => {
      auth.currentUser = uid
        ? {
            uid,
            toJSON: () => ({ uid, stsTokenManager: {} }),
            getIdToken: async () => 'firebase-token',
          }
        : null
      return listener(auth.currentUser)
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('the notification bell resumes from the newest HTTP row after a live delivery', async () => {
  const first = { id: 'first', createdTime: 10 }
  const missed = { id: 'missed', createdTime: 20 }
  const live = { id: 'live', createdTime: 30 }
  const firstRead = deferred()
  const calls = []
  const api = async (params) => {
    calls.push(params)
    return calls.length === 1 ? firstRead.promise : [missed, live]
  }

  const stored = new Map()
  function usePersistentLocalState(initialValue, key) {
    const [value, setValue] = React.useState(
      () => stored.get(key) ?? initialValue
    )
    React.useEffect(() => {
      stored.set(key, value)
    }, [key, value])
    return [value, setValue, true]
  }
  const handlers = new Map()
  const { useNotifications } = load(
    'client-common/src/hooks/use-notifications.ts',
    {
      react: React,
      lodash: require('lodash'),
      'client-common/hooks/use-api-subscription': {
        useApiSubscription: ({ topics, onBroadcast }) =>
          handlers.set(topics[0], onBroadcast),
      },
    }
  )
  const renderBell = () =>
    useNotifications('bob', api, usePersistentLocalState, 30, true)
  const bell = await mount(renderBell)

  // Keep the first read pending so its merge sees the later live notification.
  await act(async () => {
    handlers.get('user-notifications/bob')({ data: { notification: live } })
  })
  assert.equal(bell.value.notifications[0].id, live.id)
  await act(async () => firstRead.resolve([first]))
  await act(async () => mounted.pop().unmount())

  const remounted = await mount(renderBell)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].after, first.createdTime)
  assert.deepEqual(
    Array.from(remounted.value.notifications, (n) => n.id).sort(),
    ['first', 'live', 'missed']
  )
  assert.equal(stored.get('latest-notification-time-bob'), live.createdTime)
})

test('same-user refresh failure retains the JWT, and a later refresh replaces it', async () => {
  const f = await authFixture()
  await act(async () => f.change('alice'))
  assert.equal(f.db.rest.headers.Authorization, 'Bearer jwt-alice')
  const calls = f.realtime.length
  f.request(async () => {
    throw new Error('temporary network failure')
  })
  await act(async () => f.change('alice'))
  assert.equal(f.db.rest.headers.Authorization, 'Bearer jwt-alice')
  assert.equal(f.realtime.length, calls)
  assert.equal(f.probe.value.props.value.authLoaded, true)
  f.request(async () => ({ jwt: 'refreshed-alice' }))
  await act(async () => f.change('alice'))
  assert.equal(f.db.rest.headers.Authorization, 'Bearer refreshed-alice')
})

test('account change clears the previous JWT immediately, even if new credentials fail', async () => {
  const f = await authFixture()
  await act(async () => f.change('alice'))
  const next = deferred()
  f.request(() => next.promise)
  let pending
  await act(async () => {
    pending = f.change('bob')
  })
  assert.equal(f.db.rest.headers.Authorization, undefined)
  assert.equal(f.realtime.at(-1), null)
  // The websocket hears of Bob at once, while his credentials are pending.
  assert.equal(f.websocketUsers.at(-1), 'bob')
  assert.equal(f.probe.value.props.value.authLoaded, false)
  await act(async () => {
    next.reject(new Error('offline'))
    await pending
  })
  assert.equal(f.db.rest.headers.Authorization, undefined)
  assert.equal(f.probe.value.props.value.user.id, 'bob')
  f.request(async () => ({ jwt: 'jwt-bob' }))
  await act(async () => f.change('bob'))
  assert.equal(f.db.rest.headers.Authorization, 'Bearer jwt-bob')
})

for (const nextUser of [null, 'bob']) {
  test(`a late refresh cannot restore Alice's credentials after ${
    nextUser ? 'switching accounts' : 'logout'
  }`, async () => {
    const f = await authFixture()
    await act(async () => f.change('alice'))
    const old = deferred()
    f.request(() => old.promise)
    let pending
    await act(async () => {
      pending = f.change('alice')
    })
    f.request(async () => ({ jwt: 'jwt-bob' }))
    await act(async () => f.change(nextUser))
    const expected = nextUser ? 'Bearer jwt-bob' : undefined
    assert.equal(f.db.rest.headers.Authorization, expected)
    assert.equal(f.websocketUsers.at(-1), nextUser)
    await act(async () => {
      old.resolve({ jwt: 'stale-alice' })
      await pending
    })
    assert.equal(f.db.rest.headers.Authorization, expected)
    assert.equal(f.probe.value.props.value?.user.id ?? null, nextUser)
  })
}

// The real sidebar, with every icon and widget a stand-in: which links it
// shows, in which order.
async function sidebarLinks({ user = null, isMobile = false } = {}) {
  const Stub = () => null
  const stubs = new Proxy(
    {},
    { get: (_, key) => (key === '__esModule' ? false : Stub) }
  )
  const Sidebar = load('web/components/nav/sidebar.tsx', {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    '@heroicons/react/outline': stubs,
    clsx: { default: (...names) => names.filter(Boolean).join(' ') },
    'web/lib/icons/trophy-icon.svg': { default: Stub },
    'common/util/array': load('common/src/util/array.ts', {
      lodash: require('lodash'),
    }),
    'common/shop/items': { SHOP_ITEMS: [] },
    'common/sweepstakes': { getTotalPrizePool: () => 0 },
    'common/util/time': { DAY_MS: 86400000, isAprilFools: () => false },
    'next/dist/shared/lib/app-router-context.shared-runtime': {},
    'next/navigation': {
      usePathname: () => '/home',
      useRouter: () => ({ push: () => {} }),
    },
    'react-icons/lu': stubs,
    'react-icons/io5': stubs,
    'react-icons/tb': stubs,
    'web/components/buttons/app-badges-or-get-app-button': stubs,
    'web/components/buttons/create-question-button': stubs,
    'web/components/notifications-icon': stubs,
    'web/hooks/use-admin': { useAdminOrMod: () => false },
    'web/hooks/use-api-getter': { useAPIGetter: () => ({ data: undefined }) },
    'web/hooks/use-jobs-new-badge': { useJobsNewBadge: () => false },
    'web/hooks/use-theme': {
      useTheme: () => ({ theme: 'auto', setTheme: Stub }),
    },
    'web/hooks/use-user': { useUser: () => user },
    'web/hooks/use-wrapped-promotion': {
      useWrappedPromotion: () => false,
      WRAPPED_PROMOTION_YEAR: 2026,
    },
    'web/lib/firebase/users': stubs,
    'web/lib/service/analytics': { withTracking: (f) => f },
    '../buttons/mobile-apps-qr-code-button': stubs,
    '../buttons/sign-up-button': stubs,
    '../layout/col': { Col: ({ children }) => children },
    '../widgets/dropdown-menu': { default: Stub },
    '../profile/add-funds-button': stubs,
    '../reports-icon': stubs,
    '../tv-icon': stubs,
    '../tv/tv-schedule': { useTVIsLive: () => false },
    './manifold-logo': stubs,
    './profile-summary': stubs,
    './sidebar-item': {
      SidebarItem: ({ item }) =>
        React.createElement('a', {
          'data-nav': item.name,
          'data-href': item.href ?? '',
        }),
    },
  }).default
  await mount(() => React.createElement(Sidebar, { isMobile }), true)
  const links = [...document.querySelectorAll('[data-nav]')].map((a) => ({
    name: a.getAttribute('data-nav'),
    href: a.getAttribute('data-href'),
  }))
  // The list the links sit in: on desktop it scrolls on its own, so the
  // controls below it stay on a short screen.
  const listScrolls = document
    .querySelector('[data-nav]')
    .closest('ul')
    .className.split(' ')
    .includes('overflow-y-auto')
  await act(async () => mounted.splice(0).forEach((root) => root.unmount()))
  document.body.innerHTML = ''
  return Object.assign(links, { listScrolls })
}

test('the sidebar links Sports right after Browse, signed in or out, and first in the phone menu; not Perps or Elections', async () => {
  const hubs = [{ name: 'Sports', href: '/sports' }]
  const signedOut = await sidebarLinks()
  assert.deepEqual(signedOut.slice(0, 2), [
    { name: 'Browse', href: '/' },
    ...hubs,
  ])
  const user = { id: 'u1', createdTime: 0 }
  const signedIn = await sidebarLinks({ user })
  assert.deepEqual(signedIn.slice(0, 2), [
    { name: 'Browse', href: '/home' },
    ...hubs,
  ])
  const phone = await sidebarLinks({ user, isMobile: true })
  assert.deepEqual(phone.slice(0, 1), hubs)
  // Each hub once in each list, including the lower links on the phone, and
  // no perps or election link in any of them.
  for (const links of [signedOut, signedIn, phone]) {
    for (const hub of hubs)
      assert.equal(links.filter((link) => link.href === hub.href).length, 1)
    assert.deepEqual(
      links.filter((link) => /^\/(election|perps)/.test(link.href)),
      []
    )
  }
  // With more links, the desktop list scrolls on a short screen rather
  // than pushing "More" (theme, sign out) below it. The phone drawer scrolls
  // as a whole.
  assert.equal(signedOut.listScrolls, true)
  assert.equal(signedIn.listScrolls, true)
  assert.equal(phone.listScrolls, false)
})

const homeRules = load('common/src/home/home-rollout.ts', { '../ab-test': ab })
const homeLaunch = '2026-01-01T00:00:00Z'
const startTime = Date.parse(homeLaunch)
const homeHistory = Array.from({ length: 20 }, (_, i) => ({
  firstSeenTime: startTime,
  browserId: 'test-' + i,
})).find(
  (history) =>
    homeRules.getHomeLandingAssignment({
      preview: false,
      signedIn: false,
      experimentStart: startTime,
      now: startTime,
      history,
    }).showHome
)

function homeFixture(options = {}) {
  const events = []
  const router = { query: options.query ?? {} }
  const state = { reads: 0, signedIn: options.signedIn }
  const context = {
    window: {
      innerWidth: 400,
      location: { hostname: options.hostname ?? 'manifold.markets' },
    },
    process: {
      env: {
        NEXT_PUBLIC_HOME_EXPERIMENT_START: options.off
          ? undefined
          : options.start ?? homeLaunch,
        NEXT_PUBLIC_BROWSE_EXPERIMENT_START: options.browseStart,
      },
    },
  }
  const services = {
    react: React,
    'web/lib/util/event-environment': load(
      'web/lib/util/event-environment.ts',
      {},
      context
    ),
    'web/lib/service/analytics': {
      track: (name, data) => events.push({ name, ...data }),
    },
  }
  const enrollment = load('web/lib/util/home-enrollment.ts', {})
  const tracking = load(
    'web/components/home-landing/home-tracking.ts',
    services,
    context
  )
  const { useHomeLanding } = load(
    'web/hooks/use-home-landing.ts',
    {
      ...services,
      'common/home/home-rollout': homeRules,
      'web/lib/util/home-enrollment': enrollment,
      'next/router': { useRouter: () => router },
      'web/hooks/use-user': { useIsAuthorized: () => state.signedIn },
      'web/lib/firebase/users': { auth: { currentUser: null } },
      'web/lib/util/device-token': {
        getDeviceHistory: () => {
          state.reads++
          return 'history' in options ? options.history : homeHistory
        },
      },
    },
    context
  )
  return { useHomeLanding, state, router, events, tracking, enrollment }
}

test('Home off renders Browse immediately without reading history or logging', async () => {
  const f = homeFixture({ off: true })
  const unavailable = () => assert.fail('Home must stay unloaded')
  const { default: Index } = load('web/pages/index.tsx', {
    'react/jsx-runtime': require('react/jsx-runtime'),
    'next/dynamic': { default: () => unavailable },
    'web/components/home-landing/home-skeleton': { HomeSkeleton: unavailable },
    'web/hooks/use-home-landing': f,
    'web/lib/firebase/server-auth': { redirectIfLoggedIn: () => unavailable },
    './browse': { default: () => 'Browse' },
  })
  assert.equal(
    require('react-dom/server').renderToString(React.createElement(Index)),
    'Browse'
  )
  await mount(() => React.createElement(Index), true)
  assert.equal(document.body.textContent, 'Browse')
  assert.equal(f.state.reads, 0)
  assert.deepEqual(f.events, [])
})

test('Home decides ineligible visits before auth, waits for eligible ones and remembers the assignment', async () => {
  for (const history of [
    undefined,
    { ...homeHistory, firstSeenTime: startTime - 1 },
  ]) {
    const f = homeFixture({ history })
    const probe = await mount(f.useHomeLanding)
    assert.equal(probe.value.showHome, false)
    assert.equal(f.events.length, 0)
  }
  const f = homeFixture()
  const probe = await mount(f.useHomeLanding)
  assert.equal(probe.value, undefined)
  assert.equal(f.events.length, 0)
  f.state.signedIn = false
  await probe.rerender()
  assert.equal(probe.value.showHome, true)
  const renders = []
  await mount(() => renders.push(f.useHomeLanding()?.showHome))
  assert.equal(renders[0], true)
  assert.equal(
    f.events.filter((e) => e.name === homeRules.HOME_EXPOSURE_EVENT).length,
    2
  )
})

test('Browse tracking requires a live Home enrollment outside preview', async () => {
  for (const options of [
    { start: 'invalid' },
    { start: '2099-01-01T00:00:00Z' },
    { browseStart: homeLaunch },
    { signedIn: true },
    { query: { home: 'preview' } },
  ]) {
    const f = homeFixture({ signedIn: false, ...options })
    await mount(f.useHomeLanding)
    assert.equal(f.enrollment.getHomeEnrollment(), undefined)
  }
  const f = homeFixture({ signedIn: false, query: { q: 'term' } })
  const probe = await mount(f.useHomeLanding)
  const enrolled = probe.value.enrollment
  assert.equal(f.enrollment.getHomeEnrollment(), enrolled)
  f.router.query = { home: 'preview' }
  await probe.rerender()
  assert.equal(f.enrollment.getHomeEnrollment(), undefined)
  f.router.query = {}
  await probe.rerender()
  assert.equal(f.enrollment.getHomeEnrollment(), enrolled)
  assert.equal(f.events.length, 2)
})

test('Home honors Browse params without changing the assignment or counting another exposure', async () => {
  const f = homeFixture({ signedIn: false, query: { q: 'term' } })
  const probe = await mount(f.useHomeLanding)
  assert.equal(f.events[0].browseParams, true)
  assert.equal(f.events[0].variant, 'treatment')
  for (const key of [
    'q',
    's',
    'f',
    'ct',
    't',
    'p',
    'fy',
    'tf',
    'topic',
    'sw',
    'gids',
    'li',
    'hb',
  ]) {
    f.router.query = { [key]: '' }
    await probe.rerender()
    assert.equal(probe.value.showHome, false, key)
  }
  f.router.query = { utm_source: 'newsletter' }
  await probe.rerender()
  assert.equal(probe.value.showHome, true)
  assert.equal(f.events.length, 2)
})

test('Home exposure, view and interactions carry the same environment and browser', async () => {
  for (const [hostname, expected] of [
    ['manifold.markets', 'production'],
    ['www.manifold.markets', 'production'],
    ['localhost', 'local'],
    ['127.0.0.1', 'local'],
    ['preview.vercel.app', 'preview'],
  ]) {
    const f = homeFixture({ signedIn: false, hostname })
    const probe = await mount(f.useHomeLanding)
    const { HomeTracking, useTrackHome } = f.tracking
    let send
    const Child = () => {
      send = useTrackHome()
      return null
    }
    await mount(
      () =>
        React.createElement(
          HomeTracking.Provider,
          { value: probe.value.enrollment },
          React.createElement(Child)
        ),
      true
    )
    send('home bet press', { contractId: 'one' })
    assert.deepEqual(
      f.events.map((e) => e.name),
      ['home landing exposure', 'home view', 'home bet press']
    )
    for (const e of f.events) {
      assert.equal(e.environment, expected)
      assert.equal(e.browserId, homeHistory.browserId)
    }
  }
})

function homeContract(hooks) {
  return load(
    'web/components/home-landing/use-home-contract.ts',
    {
      react: React,
      'common/envs/constants': { HIDE_FROM_NEW_USER_SLUGS: ['hidden'] },
      'web/hooks/use-contract': hooks,
    },
    globals
  )
}

test('Home drops unavailable live contracts and keeps valid ones', async () => {
  const { useHomeContract } = homeContract({
    useLiveContractFrom: (contract) => ({ contract, hasLoaded: true }),
  })
  const market = { id: 'one', visibility: 'public' }
  let live = market
  const probe = await mount(() => useHomeContract(live))
  assert.equal(probe.value, market)
  for (const update of [
    { isResolved: true },
    { deleted: true },
    { visibility: 'unlisted' },
    { closeTime: Date.now() },
    { groupSlugs: ['hidden'] },
    {
      homePageScoreAdjustment: -1,
      homePageScoreAdjustmentExpiresAt: Date.now() + 60000,
    },
  ]) {
    live = { ...market, ...update }
    await probe.rerender()
    assert.equal(probe.value, undefined)
  }
})

const homeHour = 3600000
const homeCacheMs = 120_000
const homeContracts = (day, lastUpdatedTime = 1) =>
  Object.fromEntries(
    ['a', 'b', 'c'].map((id) => [
      id,
      {
        id,
        question: id,
        visibility: 'public',
        lastUpdatedTime,
        probChanges: { day },
      },
    ])
  )

async function homePage(clockOffset = 0, strict = false, persisted) {
  const builtTime = Date.now()
  let now = builtTime + clockOffset
  let mono = 0
  const timers = new Set()
  const nextTimer = () => require('lodash').minBy([...timers], 'at')
  const page = new window.EventTarget()
  const browser = new window.EventTarget()
  browser.setTimeout = (run, delay) => {
    const timer = { run, at: mono + delay }
    timers.add(timer)
    return timer
  }
  browser.clearTimeout = (timer) => timers.delete(timer)

  const requests = []
  const api = (_path, _props, options) => {
    const request = deferred()
    requests.push({ ...request, cache: options?.cache })
    return request.promise
  }
  // Back restores a JSON copy before the getter returns the cached object.
  const live = liveContracts(persisted, undefined, {
    performance: { now: () => mono },
  })
  const { memory } = live
  const getter = load('client-common/src/hooks/use-api-getter.ts', {
    react: React,
    './use-persistent-in-memory-state': memory,
    './use-event': useEvent,
  })
  const empty = () => null
  const home = homeContract(live.hooks)
  const { PerpTrade } = load('web/components/home-landing/perp-trade.tsx', {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    clsx: { default: require('clsx') },
    'next/dynamic': { default: () => empty },
    'web/components/buttons/button': { Button: 'button' },
    'web/components/layout/modal': {
      Modal: ({ children }) =>
        React.createElement('dialog', { open: true }, children),
    },
  })
  const Card = ({ contract, market }) => {
    const current = home.useHomeContract(contract ?? market.contract)
    if (!current) return null
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(
        'output',
        { 'data-id': current.id },
        current.probChanges.day
      ),
      current.mechanism === 'perp' &&
        React.createElement(PerpTrade, { contract: current })
    )
  }
  const shared = {
    react: React,
    lodash: require('lodash'),
    clsx: { default: require('clsx') },
    'react/jsx-runtime': require('react/jsx-runtime'),
    'common/home/home-config': {
      HOME_CACHE_MS: homeCacheMs,
      HOME_MAX_AGE_MS: homeHour,
      HOME_FEATURED_COUNT: 3,
      HOME_MOVERS_COUNT: 4,
      HOME_CARDS_PER_TAB: 12,
    },
    './home-tracking': {
      HomeTracking: React.createContext(),
      useTrackHome: () => empty,
    },
    './use-home-contract': home,
  }
  let tabs
  const { HomeLanding } = load(
    'web/components/home-landing/home-landing.tsx',
    {
      ...shared,
      'client-common/hooks/use-persistent-in-memory-state': memory,
      'client-common/hooks/use-event': useEvent,
      'client-common/hooks/use-api-getter': getter,
      'web/lib/api/api': { api },
      'web/hooks/use-save-referral': { useSaveReferral: empty },
      'web/hooks/use-user': { useUser: empty },
      'web/components/layout/page': { Page: ({ children }) => children },
      'web/components/nav/manifold-logo': { ManifoldLogo: empty },
      'web/components/onboarding/verification-result-modal': {
        VerificationResultModal: empty,
      },
      'web/components/onboarding/welcome': { Welcome: empty },
      './featured': load(
        'web/components/home-landing/featured.tsx',
        {
          ...shared,
          dayjs: { default: require('dayjs') },
          'web/hooks/use-page-visible': { useIsPageVisible: () => true },
          './featured-market': { FeaturedMarket: Card },
        },
        globals
      ),
      './home-search': { HomeSearch: empty },
      './home-skeleton': { HomeSkeleton: () => 'loading' },
      './home-tabs': {
        HomeTabs: (props) => {
          tabs = props
          return null
        },
      },
      './live-now': load('web/components/home-landing/live-now.tsx', {
        ...shared,
        './mover-row': { MoverRow: Card },
        './tracked-market': { TrackedMarket: empty },
        'web/components/sports/game-row': { GameRow: empty },
        'web/hooks/use-sports-schedule': { useSportsSchedule: () => ({}) },
      }),
      './market-grid': load('web/components/home-landing/market-grid.tsx', {
        ...shared,
        'next/link': { default: empty },
        './grid-card': { GridCard: Card },
      }),
    },
    {
      ...globals,
      Date: { now: () => now },
      performance: { now: () => mono },
      document: page,
      window: browser,
    }
  )
  let key = 0
  let show = true
  const renders = []
  const probe = await mount(
    () =>
      show &&
      React.createElement(
        React.Profiler,
        { id: 'home', onRender: () => renders.push(document.body.textContent) },
        React.createElement(
          strict ? React.StrictMode : React.Fragment,
          null,
          React.createElement(HomeLanding, { key, fallback: 'fallback' })
        )
      ),
    true
  )
  const payload = {
    builtTime,
    featured: [{ contractId: 'a' }, { contractId: 'b' }],
    movers: ['a', 'b', 'c'],
    contracts: homeContracts(0.1),
    tabs: [
      { key: 'trending', contractIds: [] },
      { key: 'ai', contractIds: ['a'] },
    ],
  }
  const elapse = (ms) => {
    now += ms
    mono += ms
  }
  const advance = async (ms) => {
    const end = mono + ms
    let timer = nextTimer()
    while (timer && timer.at <= end) {
      assert.ok(timer.at > mono, 'timer must advance the clock')
      elapse(timer.at - mono)
      timers.delete(timer)
      await act(async () => timer.run())
      timer = nextTimer()
    }
    elapse(end - mono)
  }
  return {
    requests,
    renders,
    live,
    builtTime,
    advance,
    elapse,
    shiftWall: (ms) => (now += ms),
    visibility: (state) =>
      act(async () => {
        page.visibilityState = state
        page.dispatchEvent(new window.Event('visibilitychange'))
      }),
    online: () =>
      act(async () => browser.dispatchEvent(new window.Event('online'))),
    get tabs() {
      return tabs
    },
    get delay() {
      return nextTimer()?.at - mono
    },
    receive: (fields) =>
      act(async () => requests.at(-1).resolve({ ...payload, ...fields })),
    receiveAt: (index, fields) =>
      act(async () => requests[index].resolve({ ...payload, ...fields })),
    fail: (error = Object.assign(new Error('unavailable'), { status: 503 })) =>
      act(async () => requests.at(-1).reject(error)),
    leave: () => {
      show = false
      return probe.rerender()
    },
    back: (elapsed) => {
      elapse(elapsed)
      show = true
      key++
      renders.length = 0
      return probe.rerender()
    },
    expire: () => advance(nextTimer().at - mono),
    rerender: probe.rerender,
  }
}

test('Home shows a skeleton on first load and Browse if that load fails', async () => {
  const f = await homePage()
  assert.equal(document.body.textContent, 'loading')
  await f.fail()
  assert.equal(document.body.textContent, 'fallback')
})

test('Home shows a new response on a fast clock', async () => {
  const f = await homePage(2 * homeHour)
  await f.receive()
  assert.match(document.body.textContent, /Bet on the future/)
  assert.equal(f.tabs.tabs.length, 1)
  assert.equal(f.tabs.active, 'ai')
  assert.equal(f.requests.length, 1)
  assert.equal(f.delay, homeHour)
})

test('Home expires after one monotonic hour despite a 26-day clock rollback', async () => {
  const slow = -26 * 24 * homeHour
  const f = await homePage(slow)
  await f.receive()
  f.shiftWall(slow)
  await f.advance(homeHour - 1)
  assert.equal(f.requests.length, 1)
  await f.advance(1)
  assert.equal(f.requests[1]?.cache, 'no-store')
})

test('Home checks wall time on becoming visible after sleep', async () => {
  const f = await homePage()
  await f.receive()
  f.shiftWall(180_000)
  await f.visibility('visible')
  assert.equal(f.requests.length, 1)
  f.shiftWall(2 * homeHour)
  await f.visibility('hidden')
  assert.equal(f.requests.length, 1)
  await f.visibility('visible')
  assert.equal(f.requests[1]?.cache, 'no-store')
  assert.equal(f.delay, homeCacheMs)
  await f.visibility('visible')
  assert.equal(f.requests.length, 2)
})

async function answerRetry(f, response) {
  const count = f.requests.length
  await f.advance(14_999)
  assert.equal(f.requests.length, count)
  await f.advance(1)
  assert.equal(f.requests[count]?.cache, 'no-store')
  await f.receive(response)
}

test('Home expires a 50-minute-old response in ten minutes', async () => {
  const f = await homePage()
  await f.receive({ ageMs: 50 * 60_000 })
  assert.equal(f.delay, 10 * 60_000)
  assert.equal(f.requests[1]?.cache, 'no-store')
  await f.receive({ ageMs: 0 })
  await answerRetry(f, { ageMs: 0 })
  await answerRetry(f, { ageMs: 0 })
  await answerRetry(f, { ageMs: 0 })
  await f.advance(10 * 60_000 - 3 * 15_000 - 1)
  assert.equal(f.requests.length, 5)
  await f.advance(1)
  assert.equal(f.requests[5]?.cache, 'no-store')
})

test('Home counts a missing ageMs from first receipt across a JSON remount', async () => {
  const f = await homePage(2 * homeHour)
  await f.receive()
  assert.equal(f.delay, homeHour)
  await f.back(60_000)
  assert.equal(f.delay, homeHour - 60_000)
  assert.equal(f.requests.length, 1)
})

test('Home keeps the receipt of a response that arrived while unmounted', async () => {
  const f = await homePage()
  await f.leave()
  await f.receive()
  await f.back(2 * homeHour)
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests[1].cache, 'no-store')
  assert.equal(f.delay, homeCacheMs)
})

test('Home renders a refresh completed while away on the first render back', async () => {
  const f = await homePage()
  await f.receive()
  await f.back(homeCacheMs + 1)
  assert.equal(f.requests[1]?.cache, 'no-store')
  await f.leave()
  await f.receive({
    builtTime: f.builtTime + homeCacheMs,
    contracts: homeContracts(0.25, 2),
  })
  await f.back(1000)
  assert.match(f.renders[0], /0\.25/)
  assert.equal(f.requests.length, 2)
  assert.equal(f.delay, homeHour - 1000)
})

test('Home remount after a failed refresh issues just one no-store request', async () => {
  const f = await homePage()
  await f.receive()
  await f.back(homeCacheMs + 1)
  await f.fail()
  await f.leave()
  await f.back(1)
  assert.deepEqual(
    f.requests.map((request) => request.cache),
    [undefined, 'no-store', 'no-store']
  )
})

test('Home shows a refresh that finishes after a later one fails', async () => {
  const f = await homePage()
  await f.receive()
  await f.back(homeCacheMs + 1)
  assert.equal(f.requests[1]?.cache, 'no-store')
  await f.leave()
  await f.back(1)
  assert.equal(f.requests[2]?.cache, 'no-store')
  await f.fail()
  await f.receiveAt(1, {
    builtTime: f.builtTime + homeCacheMs,
    contracts: homeContracts(0.25, 2),
  })
  assert.match(document.body.textContent, /0\.25/)
})

test('Home takes a newer build over an earlier fetch when lastUpdatedTime is unchanged', async () => {
  const f = await homePage()
  await f.receive()
  await f.live.receive(homeContracts(0.1).a)
  const price = () => document.querySelector('output[data-id="a"]').textContent
  assert.equal(price(), '0.1')
  await f.expire()
  await f.receive({
    builtTime: f.builtTime + homeHour,
    contracts: homeContracts(0.3),
  })
  assert.equal(price(), '0.3')
})

test('Home refreshes the expired JSON copy on the first run after Back', async () => {
  const f = await homePage()
  await f.receive()
  await f.leave()
  await f.back(2 * homeHour)
  assert.match(f.renders[0], /Bet on the future/)
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests[1].cache, 'no-store')
  assert.equal(f.delay, homeCacheMs)
})

test('Home refreshes once per stale remount and never on a tab change', async () => {
  const f = await homePage()
  await f.receive({
    tabs: [
      { key: 'trending', contractIds: ['a'] },
      { key: 'ai', contractIds: ['a'] },
    ],
  })
  await f.advance(homeCacheMs + 1)
  await act(async () => f.tabs.onSelect('ai'))
  assert.equal(f.tabs.active, 'ai')
  assert.equal(f.requests.length, 1)

  await f.back(1)
  await f.rerender()
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests[1].cache, 'no-store')
  await f.receive()
  await f.back(1)
  assert.equal(f.requests[2]?.cache, 'no-store')
  await f.advance(15_000)
  assert.equal(f.requests.length, 3)
})

test('Home retries a stale mount 15 seconds after the same build returns in Strict Mode', async () => {
  const f = await homePage(0, true)
  await f.receive()
  await f.back(180_000)
  assert.equal(f.requests[1]?.cache, 'no-store')
  await f.advance(5_000)
  await f.receive()
  await answerRetry(f, { builtTime: f.builtTime + 200_000 })
  await f.advance(homeHour - 1)
  assert.equal(f.requests.length, 3)
  await f.advance(1)
  assert.equal(f.requests[3]?.cache, 'no-store')
})

test('Home retries different stale builds at most three times per mount', async () => {
  const f = await homePage()
  await f.receive()
  await f.back(180_000)
  const stale = (i) => ({ builtTime: f.builtTime + i, ageMs: 180_000 })
  await f.receive(stale(1))
  await answerRetry(f, stale(2))
  await answerRetry(f, stale(3))
  await answerRetry(f, stale(4))
  await f.advance(homeCacheMs)
  assert.equal(f.requests.length, 5)
  assert.equal(f.delay, homeHour - 180_000 - homeCacheMs)
  await f.expire()
  assert.equal(f.requests[5]?.cache, 'no-store')
  await f.receive(stale(5))
  await f.advance(15_000)
  assert.equal(f.requests.length, 6)
  await f.back(1)
  await f.receive()
  await f.advance(15_000)
  assert.equal(f.requests[7]?.cache, 'no-store')
})

test('Home retries a still-stale expiry refresh and stops on a fresh build', async () => {
  const f = await homePage()
  await f.receive()
  await f.expire()
  await f.receive({ builtTime: f.builtTime + 30 * 60_000, ageMs: 30 * 60_000 })
  await answerRetry(f, { builtTime: f.builtTime + homeHour })
  await f.advance(homeCacheMs)
  assert.equal(f.requests.length, 3)
  assert.equal(f.delay, homeHour - homeCacheMs)
})

test('Home rejects older builds without looping between API instances', async () => {
  const f = await homePage()
  await f.receive()
  await f.expire()
  const newer = {
    builtTime: f.builtTime + homeHour,
    contracts: homeContracts(0.25, 2),
  }
  await f.receive(newer)
  await f.expire()
  const current = document.querySelector('output')
  assert.equal(current.textContent, '0.25')
  await f.receive()
  assert.ok(document.querySelector('output') === current)
  assert.equal(f.requests.length, 3)

  await answerRetry(f, newer)
  await answerRetry(f)
  await answerRetry(f, newer)
  await f.advance(homeCacheMs - 3 * 15_000 - 1)
  assert.ok(document.querySelector('output') === current)
  assert.equal(current.textContent, '0.25')
  assert.equal(f.requests.length, 6)
  assert.ok(
    f.requests.slice(1).every((request) => request.cache === 'no-store')
  )
})

test('Home keeps the monotonic expiry deadline after three rebuild retries', async () => {
  const f = await homePage()
  await f.receive()
  await f.expire()
  assert.equal(f.requests[1]?.cache, 'no-store')
  await f.advance(500)
  await f.receive({ ageMs: homeHour - 1 })
  await answerRetry(f)
  await answerRetry(f)
  await answerRetry(f)

  // Neither a clock jump nor a visibility check should move the deadline.
  f.shiftWall(homeHour)
  await f.visibility('visible')
  await f.advance(homeCacheMs - 500 - 3 * 15_000 - 1)
  assert.equal(f.requests.length, 5)
  await f.advance(1)
  assert.equal(f.requests.length, 6)
  assert.equal(f.requests[5].cache, 'no-store')

  await f.receive({ builtTime: f.builtTime + homeHour })
  assert.equal(f.delay, homeHour)
  await f.advance(homeCacheMs)
  assert.equal(f.requests.length, 6)
})

test('Home keeps the page after a server error and retries at the next check', async () => {
  const f = await homePage()
  await f.receive()
  await f.back(180_000)
  const heading = document.querySelector('h1')
  assert.ok(heading)
  await f.fail()
  assert.ok(document.querySelector('h1') === heading)
  await f.advance(15_000)
  assert.equal(f.requests.length, 2)
  await f.expire()
  assert.equal(f.requests[2]?.cache, 'no-store')
  await f.fail()
  assert.ok(document.querySelector('h1') === heading)
  assert.ok(f.renders.every((view) => view.includes('Bet on the future')))
  await f.advance(homeCacheMs)
  assert.equal(f.requests[3]?.cache, 'no-store')
})

test('Home survives a network error after wake and retries when online within the expiry limit', async () => {
  const f = await homePage()
  await f.receive()
  f.renders.length = 0
  f.shiftWall(2 * homeHour)
  await f.visibility('visible')
  assert.equal(f.requests[1]?.cache, 'no-store')
  await f.fail(new TypeError('offline'))
  assert.match(document.body.textContent, /Bet on the future/)
  await f.online()
  assert.equal(f.requests.length, 2)
  // The online event can arrive before a suspended timer runs.
  f.elapse(homeCacheMs)
  await f.online()
  assert.equal(f.requests[2]?.cache, 'no-store')
  await f.receive({ builtTime: f.builtTime + 2 * homeHour })
  assert.equal(f.delay, homeHour)
  assert.ok(f.renders.every((view) => view.includes('Bet on the future')))
})

test('Home never renders an older persisted card or stale batch', async () => {
  const f = await homePage(0, false, homeContracts(0.45, 1).a)
  await f.receive({ contracts: homeContracts(0.25, 3) })
  await f.live.receive(homeContracts(0.35, 2).a)
  assert.ok(f.renders.every((view) => !/0\.(35|45)/.test(view)))
  assert.equal(document.querySelector('output').textContent, '0.25')
})

test('Home keeps a broadcast ahead of a late batch and merges the next update into it', async () => {
  const f = await homePage()
  await f.receive()
  const price = () => document.querySelector('output').textContent
  await f.live.broadcast('contract/a', {
    contract: { lastUpdatedTime: 3, probChanges: { day: 0.3 } },
  })
  assert.equal(price(), '0.3')
  await f.live.receive(homeContracts(0.2, 2).a)
  assert.equal(price(), '0.3')
  await f.live.broadcast('contract/a', { contract: { lastUpdatedTime: 4 } })
  assert.equal(price(), '0.3')
})

test('Home hides every copy on resolution even when the batch never loads', async () => {
  const f = await homePage()
  await f.receive()
  const copies = () => document.querySelectorAll('output[data-id="a"]').length
  assert.equal(copies(), 3)
  await f.live.broadcast('contract/a', { contract: { isResolved: true } })
  assert.equal(copies(), 0)
  assert.equal(document.querySelector('output').dataset.id, 'b')
})

test('Home updates cards without remounting or losing an open trade dialog and focus', async () => {
  const f = await homePage()
  const contracts = (day, time) => {
    const rows = homeContracts(day, time)
    rows.a.mechanism = 'perp'
    return rows
  }
  await f.receive({ contracts: contracts(0.1, 1) })
  const click = (selector) =>
    act(async () => document.querySelector(selector).click())
  const cards = () => Array.from(document.querySelectorAll('output'))
  await click('[aria-label^="Show featured market 2"]')
  await click('[aria-label="Pause featured markets"]')
  await click('[aria-controls="home-today"]')
  const trade = '#home-markets [aria-haspopup="dialog"]'
  const button = document.querySelector(trade)
  button.focus()
  await click(trade)
  const dialog = document.querySelector('dialog[open]')
  assert.ok(dialog)
  const first = cards()
  assert.deepEqual(
    first.map((card) => card.dataset.id),
    ['b', 'a', 'b', 'c', 'a']
  )
  await f.expire()
  first.forEach((card, i) => assert.equal(cards()[i], card))
  await f.receive({
    builtTime: f.builtTime + homeHour,
    contracts: contracts(0.25, 2),
  })
  assert.ok(document.querySelector('dialog[open]') === dialog)
  assert.ok(document.activeElement === button)
  assert.ok(document.querySelector('[aria-label="Play featured markets"]'))
  assert.ok(document.querySelector('[aria-expanded="true"]'))
  assert.equal(cards()[0].dataset.id, 'b')
  assert.equal(cards().length, first.length)
  cards().forEach((card, i) => {
    assert.ok(card === first[i])
    assert.equal(card.textContent, '0.25')
  })
})

test('Home keeps the paused third market when the first hides and falls back when the third hides', async () => {
  const f = await homePage()
  await f.receive({
    featured: ['a', 'b', 'c'].map((contractId) => ({ contractId })),
  })
  const click = (selector) =>
    act(async () => document.querySelector(selector).click())
  await click('[aria-label^="Show featured market 3"]')
  await click('[aria-label="Pause featured markets"]')
  const slide = () => document.querySelector('output')
  const third = slide()
  assert.equal(third.dataset.id, 'c')
  await f.live.broadcast('contract/a', { contract: { isResolved: true } })
  assert.equal(slide().dataset.id, 'c')
  assert.ok(slide() === third)
  assert.match(
    document.querySelector('[aria-pressed="true"]').getAttribute('aria-label'),
    /market 2: c/
  )
  assert.ok(document.querySelector('[aria-label="Play featured markets"]'))
  await f.live.broadcast('contract/c', { contract: { isResolved: true } })
  assert.equal(slide().dataset.id, 'b')
})

test('Home buttons pass the answer and distinguish grid and featured presses from Browse', async () => {
  let pressed
  const button = (props) =>
    React.createElement('button', {
      onClick: () => {
        pressed = props
      },
    })
  const { FeaturedAnswerBet, BinaryBetButtons, GridTradeButton } = load(
    'web/components/home-landing/home-bet-buttons.tsx',
    {
      'react/jsx-runtime': require('react/jsx-runtime'),
      clsx: { default: require('clsx') },
      'common/contract': { tradingAllowed: () => true },
      'web/components/answers/answer-components': {},
      'web/components/bet/feed-bet-button': { BetButton: button },
      'web/components/browse-v2/market-card': { TradeButton: button },
      'web/hooks/use-user': { useUser: () => null },
      'web/lib/service/analytics': { track() {} },
    },
    { Element: window.Element }
  )
  const answers = [
    { id: 'one', text: 'First' },
    { id: 'two', text: 'Second' },
  ]
  await mount(
    () =>
      React.createElement(FeaturedAnswerBet, {
        contract: { answers },
        answer: answers[1],
      }),
    true
  )
  document.querySelector('button').click()
  assert.equal(pressed.answerId, 'two')
  assert.equal(pressed.location, 'home featured')
  for (const Component of [GridTradeButton, BinaryBetButtons]) {
    await mount(() => React.createElement(Component, { contract: {} }), true)
    document.querySelector('body > div:last-child button').click()
    assert.equal(pressed.location, 'home card')
  }
})

test('Home carousel pauses and logs manual changes only', async () => {
  const events = []
  const timers = new Map()
  const { Featured } = load(
    'web/components/home-landing/featured.tsx',
    {
      react: React,
      'react/jsx-runtime': require('react/jsx-runtime'),
      clsx: { default: require('clsx') },
      dayjs: { default: require('dayjs') },
      'web/hooks/use-page-visible': { useIsPageVisible: () => true },
      './featured-market': {
        FeaturedMarket: ({ market }) => market.contract.id,
      },
      './home-tracking': {
        useTrackHome: () => (name, fields) => events.push(fields.action),
      },
    },
    {
      window: {
        setTimeout: (fn, ms) => {
          timers.set(ms, fn)
          return ms
        },
        clearTimeout: (id) => timers.delete(id),
      },
      document: { hidden: false },
      localStorage: window.localStorage,
    }
  )
  let markets = ['a', 'b', 'c'].map((id) => ({
    contract: { id, question: id },
  }))
  const probe = await mount(
    () => React.createElement(Featured, { markets }),
    true
  )
  const rotate = () =>
    act(async () =>
      document
        .querySelector('[style]')
        .dispatchEvent(new window.Event('animationend', { bubbles: true }))
    )
  await rotate()
  assert.match(document.body.textContent, /b$/)
  assert.deepEqual(events, [])
  const toggle = document.querySelector('[aria-label="Pause featured markets"]')
  await act(async () => toggle.click())
  assert.equal(toggle.getAttribute('aria-label'), 'Play featured markets')
  await rotate()
  assert.match(document.body.textContent, /b$/)
  markets = [markets[0], markets[2]]
  await probe.rerender()
  assert.match(document.body.textContent, /a$/)
  await act(async () => toggle.click())
  await act(async () =>
    document.querySelector('[aria-label^="Show featured market 2"]').click()
  )
  assert.deepEqual(events, ['pause', 'play', 'select'])

  await act(async () =>
    document
      .querySelector('section')
      .dispatchEvent(new window.Event('touchstart', { bubbles: true }))
  )
  markets = [markets[1], { contract: { id: 'd', question: 'd' } }]
  await probe.rerender()
  const animation = () =>
    document.querySelector('[style]').style.animationPlayState
  assert.equal(animation(), 'paused')
  await act(async () => timers.get(12000)?.())
  assert.equal(animation(), 'running')
})

test('Home category links use a hub or a slug both Browse views read', async () => {
  let href
  const { MarketGrid } = load('web/components/home-landing/market-grid.tsx', {
    'react/jsx-runtime': require('react/jsx-runtime'),
    'next/link': {
      default: (props) => {
        href = props.href
        return null
      },
    },
    'common/home/home-config': { HOME_CARDS_PER_TAB: 12 },
    './grid-card': {},
  })
  for (const [key, hubHref, expected] of [
    ['trending', undefined, '/browse'],
    ['sports', '/sports', '/sports'],
    ['ai', undefined, 'ai'],
    ['culture', undefined, 'culture-default'],
    ['business', undefined, 'business'],
    ['tech-science', undefined, 'technology-default'],
  ]) {
    await mount(
      () =>
        React.createElement(MarketGrid, {
          tab: { key, hubHref, contractIds: [] },
        }),
      true
    )
    assert.equal(typeof href === 'string' ? href : href.query.tf, expected)
  }
})

function loadLiveNow(games, useLiveContractFrom) {
  const shared = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    clsx: { default: require('clsx') },
    lodash: require('lodash'),
    './tracked-market': { TrackedMarket: ({ children }) => children },
    './use-home-contract': homeContract({ useLiveContractFrom }),
    'common/home/home-config': {
      HOME_MIN_MOVER_CHANGE: 0.05,
      HOME_MOVERS_COUNT: 4,
    },
  }
  const mover = load('web/components/home-landing/mover-row.tsx', {
    ...shared,
    'next/link': { default: ({ children }) => children },
    'common/calculate': { getDisplayProbability: () => 0.5 },
    'common/contract': {
      dayProbChange: (market) => Math.round(market.probChanges.day * 100),
      contractPath: () => '/test',
      clampChange: (_, change) => change,
    },
    'common/home/select-home': load('common/src/home/select-home.ts', {
      'common/util/math': load('common/src/util/math.ts', {
        lodash: require('lodash'),
      }),
      lodash: require('lodash'),
      './home-config': {
        ...shared['common/home/home-config'],
        HOME_PERSONAL_QUESTION_PATTERN: 'i',
      },
    }),
    'common/sports-price': { formatSportsPrice: () => '50%' },
    'web/components/browse-v2/market-card': { BoostedTag: () => 'Boosted' },
  })
  const { LiveNow } = load('web/components/home-landing/live-now.tsx', {
    ...shared,
    './mover-row': mover,
    'web/components/sports/game-row': { GameRow: ({ game }) => game.id },
    'web/hooks/use-sports-schedule': {
      useSportsSchedule: () => ({ schedule: { games } }),
    },
  })
  return LiveNow
}

test('Home keeps a fresh mover over a persisted flat copy and resets flat rows per build', async () => {
  let snapshot = {
    id: 'a',
    lastUpdatedTime: 2,
    visibility: 'public',
    outcomeType: 'BINARY',
    probChanges: { day: 0.15 },
  }
  const flat = { ...snapshot, lastUpdatedTime: 1, probChanges: { day: 0 } }
  const live = liveContracts(flat)
  let builtTime = 1
  const LiveNow = loadLiveNow([], live.hooks.useLiveContractFrom)
  const probe = await mount(
    () => React.createElement(LiveNow, { movers: [snapshot], builtTime }),
    true
  )
  assert.match(document.body.textContent, /15 pts/)
  await live.receive({
    ...snapshot,
    lastUpdatedTime: 3,
    probChanges: { day: 0.12 },
  })
  assert.match(document.body.textContent, /12 pts/)
  await live.broadcast('contract/a', { contract: { probChanges: { day: 0 } } })
  assert.equal(document.body.textContent, '')

  await probe.rerender()
  assert.equal(document.body.textContent, '')
  builtTime++
  snapshot = { ...snapshot, lastUpdatedTime: 4 }
  await probe.rerender()
  assert.match(document.body.textContent, /15 pts/)
})

test('Home never writes its cut-down copy into the cache the market page reads', async () => {
  const full = {
    id: 'a',
    lastUpdatedTime: 1,
    description: 'Full text',
    answers: [
      { id: 'x', index: 0, resolution: 'YES' },
      { id: 'y', index: 1, prob: 0.4 },
    ],
  }
  const snapshot = {
    id: 'a',
    lastUpdatedTime: 2,
    answers: [{ id: 'y', index: 1, prob: 0.6 }],
  }
  const live = liveContracts(full)
  const home = await mount(() => live.hooks.useLiveContractFrom(snapshot))
  assert.equal(home.value.contract, snapshot)
  await live.broadcast('contract/a', {
    contract: { lastUpdatedTime: 3, prob: 0.7 },
  })
  assert.equal(home.value.contract.prob, 0.7)
  assert.equal(home.value.contract.description, undefined)
  const page = await mount(() =>
    live.hooks.useLiveContractWithStatus({ ...full, description: 'Props' })
  )
  // The cached full copy is left as it was.
  assert.equal(page.value.contract.description, 'Full text')
  assert.deepEqual(
    Array.from(page.value.contract.answers, (a) => a.id),
    ['x', 'y']
  )
  assert.equal(page.value.contract.lastUpdatedTime, 1)

  // With nothing cached, a broadcast leaves the cache empty.
  const fresh = liveContracts(undefined)
  await mount(() => fresh.hooks.useLiveContractFrom(snapshot))
  await fresh.broadcast('contract/a', {
    contract: { lastUpdatedTime: 3, prob: 0.7 },
  })
  const props = { ...full, description: 'Props' }
  const empty = await mount(() => fresh.hooks.useLiveContractWithStatus(props))
  assert.equal(empty.value.contract, props)
})

test('Home applies each broadcast once, however many arrive', async () => {
  const live = liveContracts(undefined)
  const snapshot = { id: 'a', lastUpdatedTime: 1 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(snapshot))
  let reads = 0
  for (let i = 1; i <= 100; i++) {
    const contract = {}
    Object.defineProperty(contract, 'prob', {
      enumerable: true,
      get: () => (reads++, i / 100),
    })
    await live.broadcast('contract/a', { contract })
  }
  assert.equal(probe.value.contract.prob, 1)
  assert.ok(reads <= 300, `${reads} reads for 100 broadcasts`)
})

test("Home's live copy never reads the wall clock", async () => {
  const live = liveContracts(undefined, undefined, {
    Date: {
      now: () => {
        throw new Error('wall clock')
      },
    },
  })
  const snapshot = { id: 'a', lastUpdatedTime: 1 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(snapshot))
  await live.broadcast('contract/a', {
    contract: { isResolved: true, lastUpdatedTime: 2 },
  })
  await live.receive(snapshot)
  assert.equal(probe.value.contract.isResolved, true)
})

test('Home takes a later perp copy even when its lastUpdatedTime is lower', async () => {
  const live = liveContracts(undefined)
  const snapshot = { id: 'a', mechanism: 'perp', lastUpdatedTime: 5, price: 1 }
  const probe = await mount(() =>
    live.hooks.useLiveContractFrom(snapshot, performance.now() - 10_000)
  )
  await live.receive({ ...snapshot, lastUpdatedTime: 4, price: 2 })
  assert.equal(probe.value.contract.price, 2)
})

test('a live copy starts again when its caller passes another market', async () => {
  const live = liveContracts(undefined)
  let initial = { id: 'a', lastUpdatedTime: 5, prob: 0.2 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(initial))
  await live.broadcast('contract/a', {
    contract: { lastUpdatedTime: 6, prob: 0.3 },
  })
  initial = { id: 'b', lastUpdatedTime: 1, prob: 0.9 }
  await probe.rerender()
  assert.equal(probe.value.contract.id, 'b')
  assert.equal(probe.value.contract.prob, 0.9)
  await live.broadcast('contract/b', {
    contract: { lastUpdatedTime: 2, prob: 0.8 },
  })
  assert.equal(probe.value.contract.prob, 0.8)
})

test('a live copy keeps a broadcast that lands after its fetch but before React renders', async () => {
  const live = liveContracts(undefined)
  const snapshot = { id: 'a', lastUpdatedTime: 1, prob: 0.5 }
  const probe = await mount(() =>
    live.hooks.useLiveContractFrom(snapshot, performance.now() - 1000)
  )
  // Closing a market leaves lastUpdatedTime as it was.
  await live.receiveThenBroadcast(
    [{ ...snapshot, lastUpdatedTime: 2, prob: 0.6 }],
    [['contract/a', { contract: { closeTime: 5 } }]]
  )
  assert.equal(probe.value.contract.prob, 0.6)
  assert.equal(probe.value.contract.closeTime, 5)
  assert.equal(probe.value.hasLoaded, true)
})

test("a live copy ignores the old market's broadcasts after a switch", async () => {
  const live = liveContracts(undefined)
  let initial = { id: 'a', lastUpdatedTime: 5, prob: 0.2 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(initial))
  const [oldMarket] = live.subscribers('contract/a')
  initial = { id: 'b', lastUpdatedTime: 1, prob: 0.9 }
  await probe.rerender()
  await oldMarket({ contract: { lastUpdatedTime: 6, prob: 0.3 } })
  assert.equal(probe.value.contract.id, 'b')
  assert.equal(probe.value.contract.prob, 0.9)
})

test("a live copy ignores the old market's fetch after a switch", async () => {
  const live = liveContracts(undefined)
  let initial = { id: 'a', lastUpdatedTime: 5, prob: 0.2 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(initial))
  const [oldFetch] = live.waitingFor('a')
  initial = { id: 'b', lastUpdatedTime: 1, prob: 0.9 }
  await probe.rerender()
  await oldFetch({ id: 'a', lastUpdatedTime: 6, prob: 0.3 })
  // A row for another market never stands in for this one.
  const [newFetch] = live.waitingFor('b')
  await newFetch({ id: 'a', lastUpdatedTime: 6, prob: 0.3 })
  assert.equal(probe.value.contract.id, 'b')
  assert.equal(probe.value.contract.prob, 0.9)
  assert.equal(probe.value.hasLoaded, false)
})

test('the same build delivered again as a new object keeps live updates', async () => {
  const live = liveContracts(undefined)
  const builtAt = performance.now() - 1000
  let snapshot = { id: 'a', lastUpdatedTime: 5, prob: 0.2 }
  const probe = await mount(() =>
    live.hooks.useLiveContractFrom(snapshot, builtAt)
  )
  await live.broadcast('contract/a', { contract: { closeTime: 9 } })
  snapshot = { ...snapshot }
  await probe.rerender()
  assert.equal(probe.value.contract.closeTime, 9)
})

test("a batch subscription takes only its own request's answer", async () => {
  const batch = load('client-common/src/hooks/use-batched-getter.ts', {
    react: React,
    lodash: require('lodash'),
    'client-common/hooks/use-persistent-in-memory-state': {},
  })
  const requests = []
  const handlers = {
    markets: () => new Promise((resolve) => requests.push(resolve)),
  }
  const answers = []
  const stopFirst = batch.subscribeToBatch(handlers, 'markets', 'a', (row) =>
    answers.push(['first', row.v])
  )
  const first = batch.executeBatchQuery.flush()
  // The tab is hidden and shown again while the first request is in flight.
  stopFirst()
  batch.subscribeToBatch(handlers, 'markets', 'a', (row) =>
    answers.push(['second', row.v])
  )
  const second = batch.executeBatchQuery.flush()
  assert.equal(requests.length, 2)
  requests[0]([{ id: 'a', v: 1 }])
  await first
  assert.deepEqual(answers, [])
  requests[1]([{ id: 'a', v: 2 }])
  await second
  assert.deepEqual(answers, [['second', 2]])
})

test('stopping one batch subscription leaves the others, even with the same callback', async () => {
  const batch = load('client-common/src/hooks/use-batched-getter.ts', {
    react: React,
    lodash: require('lodash'),
    'client-common/hooks/use-persistent-in-memory-state': {},
  })
  let respond
  const handlers = {
    markets: () => new Promise((resolve) => (respond = resolve)),
  }
  const answers = []
  const onLoad = (row) => answers.push(row.v)
  batch.subscribeToBatch(handlers, 'markets', 'a', onLoad)
  const stop = batch.subscribeToBatch(handlers, 'markets', 'a', onLoad)
  stop()
  // One callback stops another while the answer is being handed out.
  let stopOther
  batch.subscribeToBatch(handlers, 'markets', 'b', () => stopOther())
  stopOther = batch.subscribeToBatch(handlers, 'markets', 'b', onLoad)
  const sent = batch.executeBatchQuery.flush()
  respond([
    { id: 'a', v: 1 },
    { id: 'b', v: 2 },
  ])
  await sent
  assert.deepEqual(answers, [1])
})

test("an earlier subscription-only batch doesn't answer a later useBatchedGetter", async () => {
  const batch = load('client-common/src/hooks/use-batched-getter.ts', {
    react: React,
    lodash: require('lodash'),
    'client-common/hooks/use-persistent-in-memory-state': {
      usePersistentInMemoryState: (initial) => React.useState(initial),
    },
  })
  const requests = []
  const handlers = {
    markets: () => new Promise((resolve) => requests.push(resolve)),
  }
  batch.subscribeToBatch(handlers, 'markets', 'a', () => {})
  const first = batch.executeBatchQuery.flush()
  const getter = await mount(() =>
    batch.useBatchedGetter(handlers, 'markets', 'a', undefined)
  )
  const second = batch.executeBatchQuery.flush()
  assert.equal(requests.length, 2)
  await act(async () => {
    requests[0]([{ id: 'a', v: 1 }])
    await first
  })
  assert.equal(getter.value[0], undefined)
  await act(async () => {
    requests[1]([{ id: 'a', v: 2 }])
    await second
  })
  assert.equal(getter.value[0].v, 2)
  assert.equal(getter.value[2], true)
})

test("Home's live cards ask for markets past the browser cache", async () => {
  const calls = []
  const { queryHandlers } = load('web/lib/supabase/batch-query-handlers.ts', {
    'common/supabase/utils': {},
    'web/lib/supabase/db': {},
    'web/lib/api/api': { api: async (...args) => (calls.push(args), []) },
    'common/supabase/contract-metrics': {},
    'web/lib/supabase/users': {},
    'client-common/hooks/use-batched-getter': {},
  })
  await queryHandlers['markets-fresh']({ ids: new Set(['a']) })
  await queryHandlers.markets({ ids: new Set(['a']) })
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['markets-by-ids', { ids: ['a'] }, { cache: 'no-store' }],
    ['markets-by-ids', { ids: ['a'] }],
  ])
  const live = liveContracts(undefined)
  await mount(() => live.hooks.useLiveContractFrom({ id: 'a' }))
  assert.deepEqual([...live.queryTypes], ['markets-fresh'])
})

test("the resumed ticket's market is read fresh, keeping only the current answer", async () => {
  const requests = []
  const live = liveContracts(
    undefined,
    undefined,
    {},
    {
      api: (...args) =>
        new Promise((resolve) => requests.push({ args, resolve })),
    }
  )
  const element = document.createElement('div')
  document.body.appendChild(element)
  const root = createRoot(element)
  mounted.push(root)
  let value
  function Probe() {
    value = live.hooks.useFreshContract('a')
    return null
  }
  // Strict Mode runs the effect twice; the first run is discarded.
  await act(async () =>
    root.render(
      React.createElement(React.StrictMode, null, React.createElement(Probe))
    )
  )
  assert.equal(requests.length, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(requests[1].args)), [
    'markets-by-ids',
    { ids: ['a'] },
    { cache: 'no-store' },
  ])
  assert.equal(value, undefined)
  await act(async () => requests[1].resolve([{ id: 'a', v: 2 }]))
  await act(async () => requests[0].resolve([{ id: 'a', v: 1 }]))
  assert.equal(value.v, 2)

  const missing = await mount(() => live.hooks.useFreshContract('gone'))
  await act(async () => requests.at(-1).resolve([]))
  assert.equal(missing.value, null)
})

test("the resumed ticket's market read gives up on failure and never shows another id's market or an earlier read", async () => {
  const requests = []
  const live = liveContracts(
    undefined,
    undefined,
    {},
    {
      api: () =>
        new Promise((resolve, reject) => requests.push({ resolve, reject })),
    }
  )
  const errors = console.error
  console.error = () => {}
  try {
    let id = 'a'
    const probe = await mount(() => live.hooks.useFreshContract(id))
    await act(async () => requests[0].resolve([{ id: 'a', v: 1 }]))
    assert.equal(probe.value.id, 'a')
    id = 'b'
    await probe.rerender()
    assert.equal(probe.value, undefined)
    // Back to a while b is still loading: a's earlier read doesn't return.
    id = 'a'
    await probe.rerender()
    assert.equal(probe.value, undefined)
    await act(async () => requests[1].reject(new Error('503')))
    assert.equal(probe.value, undefined)
    await act(async () => requests[2].resolve([{ id: 'a', v: 2 }]))
    assert.equal(probe.value.v, 2)
    id = 'b'
    await probe.rerender()
    await act(async () => requests[3].reject(new Error('503')))
    assert.equal(probe.value, null)
  } finally {
    console.error = errors
  }
})

test('a fetch older than the copy shown still counts as loaded', async () => {
  const live = liveContracts(undefined)
  const snapshot = { id: 'a', lastUpdatedTime: 5, prob: 0.2 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(snapshot))
  await live.receive({ ...snapshot, lastUpdatedTime: 4, prob: 0.1 })
  assert.equal(probe.value.contract.prob, 0.2)
  assert.equal(probe.value.hasLoaded, true)
})

test('a live copy fetches only while the page is visible', async () => {
  let visible = false
  const live = liveContracts(
    undefined,
    undefined,
    {},
    {
      isPageVisible: () => visible,
    }
  )
  const snapshot = { id: 'a', lastUpdatedTime: 5, prob: 0.2 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(snapshot))
  assert.equal(live.waitingFor('a').length, 0)
  visible = true
  await probe.rerender()
  await live.receive({ ...snapshot, lastUpdatedTime: 6, prob: 0.4 })
  assert.equal(probe.value.contract.prob, 0.4)
  assert.equal(probe.value.hasLoaded, true)
})

test('a live copy times the fetch of a market it switched to from the switch', async () => {
  let mono = 0
  const live = liveContracts(undefined, undefined, {
    performance: { now: () => mono },
  })
  let initial = { id: 'a', lastUpdatedTime: 5, prob: 0.2 }
  const probe = await mount(() => live.hooks.useLiveContractFrom(initial))
  mono = 100
  initial = { id: 'b', lastUpdatedTime: 1, prob: 0.9 }
  await probe.rerender()
  // Same lastUpdatedTime, fetched after the switch: the fetch wins the tie.
  await live.receive({ ...initial, prob: 0.7 })
  assert.equal(probe.value.contract.prob, 0.7)
  assert.equal(probe.value.hasLoaded, true)
})

test('Home filters live games and drops the movers section when a move reverses', async () => {
  const now = Date.now()
  const game = { id: 'live', status: 'live', closeTime: now + 60000 }
  const games = [
    game,
    { ...game, id: 'closed', closeTime: now - 1 },
    { ...game, id: 'hidden', groupSlugs: ['hidden'] },
    { ...game, id: 'canceled', isCanceled: true },
    { ...game, id: 'resolved', isResolved: true },
  ]
  const LiveNow = loadLiveNow(games, (contract) => ({
    contract,
    hasLoaded: true,
  }))
  const contract = {
    id: 'a',
    visibility: 'public',
    boosted: true,
    outcomeType: 'BINARY',
    probChanges: { day: 0.06 },
  }
  const probe = await mount(
    () => React.createElement(LiveNow, { movers: [contract] }),
    true
  )
  assert.match(
    document.body.textContent,
    /Live nowliveBiggest moves todayBoosted/
  )
  contract.probChanges.day = 0
  await probe.rerender()
  assert.equal(document.body.textContent, 'Live nowlive')
})
