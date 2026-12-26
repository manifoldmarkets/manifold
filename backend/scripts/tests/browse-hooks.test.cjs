const assert = require('node:assert/strict')
const { test, afterEach } = require('node:test')
const { JSDOM } = require('./runtime/node_modules/jsdom')
const React = require('react')
const { createRoot } = require('react-dom/client')
const { load } = require('./load-ts.cjs')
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

// The hook that keeps search and filters in the URL, on a page at /browse.
async function urlStateFixture() {
  const urls = []
  const router = {
    isReady: true,
    pathname: '/browse',
    query: {},
    replace: async (url) => {
      urls.push(url)
      const { searchParams } = new URL(url, 'https://manifold.markets')
      router.query = Object.fromEntries(searchParams)
      return true
    },
  }
  const { usePersistentQueriesState } = load(
    'web/hooks/use-persistent-query-state.ts',
    {
      react: React,
      lodash: require('lodash'),
      'next/router': { useRouter: () => router },
      'client-common/hooks/use-persistent-in-memory-state': {
        usePersistentInMemoryState: React.useState,
      },
    }
  )
  const probe = await mount(() =>
    usePersistentQueriesState({ q: '', s: 'score', f: 'open' }, 'test')
  )
  return {
    urls,
    change: (update) => act(async () => probe.value[1](update)),
    wait: (ms) => act(() => new Promise((r) => setTimeout(r, ms))),
    get state() {
      return probe.value[0]
    },
  }
}

test('typing a search updates the URL once, after the last letter', async () => {
  const f = await urlStateFixture()
  for (const q of ['t', 'te', 'ten', 'tenn', 'tenni', 'tennis']) {
    await f.change({ q })
    assert.equal(f.state.q, q)
  }
  await f.wait(300)
  assert.deepEqual(f.urls, ['/browse?q=tennis&s=score&f=open'])

  await f.change({ q: '' })
  await f.wait(300)
  assert.deepEqual(f.urls.slice(1), ['/browse?s=score&f=open'])
})

test('a filter chosen right after a sort keeps the sort', async () => {
  const f = await urlStateFixture()
  await f.change({ q: 'tennis' })
  await f.wait(300)
  await f.change({ s: 'newest' })
  await f.change({ f: 'closed' })
  assert.deepEqual({ ...f.state }, { q: 'tennis', s: 'newest', f: 'closed' })
  await f.wait(300)
  assert.equal(f.urls.at(-1), '/browse?q=tennis&s=newest&f=closed')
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

// Classic Browse's own state and results code at a URL, on a device with these
// saved filters. The widgets and other hooks around it are stand-ins.
function classicSearch({ search = '', saved = {}, api = async () => [] } = {}) {
  const store = new Map([['browse-local-state', JSON.stringify(saved)]])
  const router = {
    isReady: true,
    pathname: '/browse',
    query: Object.fromEntries(new URLSearchParams(search)),
    replace: (url) => (router.url = url),
  }
  const memory = load(
    'client-common/src/hooks/use-persistent-in-memory-state.ts',
    {
      react: React,
      'common/util/json': json,
      'client-common/hooks/use-event': useEvent,
    }
  )
  const lodash = { ...require('lodash'), debounce: (update) => update }
  const block = ({ children }) => children ?? null
  const real = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    lodash,
    'client-common/hooks/use-event': useEvent,
    'client-common/hooks/use-safe-layout-effect': {
      useSafeLayoutEffect: React.useLayoutEffect,
    },
    'client-common/hooks/use-persistent-in-memory-state': memory,
    'common/search-request-coordination': load(
      'common/src/search-request-coordination.ts',
      {}
    ),
    'common/util/array': load('common/src/util/array.ts', { lodash }),
    'web/hooks/use-debounced-effect': {
      useDebouncedEffect: (effect, _ms, deps) => React.useEffect(effect, deps),
    },
    'web/hooks/use-persistent-local-state': load(
      'web/hooks/use-persistent-local-state.ts',
      {
        react: React,
        'common/util/json': json,
        'web/lib/util/local': {
          safeLocalStorage: {
            getItem: (key) => store.get(key) ?? null,
            setItem: (key, value) => store.set(key, value),
          },
        },
        'client-common/hooks/use-persistent-in-memory-state': memory,
        'client-common/hooks/use-event': useEvent,
        'web/hooks/use-is-client': { useIsClient: () => true },
      }
    ),
    'web/hooks/use-persistent-query-state': load(
      'web/hooks/use-persistent-query-state.ts',
      {
        react: React,
        lodash,
        'next/router': { useRouter: () => router },
        'client-common/hooks/use-persistent-in-memory-state': memory,
      }
    ),
    'web/lib/api/api': { api, searchGroups: async () => ({ lite: [] }) },
    'web/hooks/use-ab-test': {
      isABTestAssignmentCurrent: () => true,
      useABTestAssignment: () => ({ variant: 'control' }),
    },
    'web/hooks/use-api-getter': { useAPIGetter: () => ({}) },
    './sweepstakes-provider': { useSweepstakes: () => ({ prefersPlay: true }) },
    './layout/col': { Col: block },
    './layout/row': { Row: block },
  }
  const standIn = new Proxy({}, { get: () => () => null })
  const { Search, useSearchQueryState, useSearchResults } = load(
    'web/components/search.tsx',
    new Proxy(real, {
      get: (_, id) => real[id] ?? standIn,
      getOwnPropertyDescriptor: () => ({ configurable: true, value: standIn }),
    }),
    { ...globals, console, setTimeout, clearTimeout }
  )
  return {
    Search,
    useSearchResults,
    useParams: () =>
      useSearchQueryState({ persistPrefix: 'browse', useUrlParams: true }),
    urlParams: () =>
      Object.fromEntries(new URL(router.url, window.origin).searchParams),
  }
}

test('a search on classic Browse keeps the saved filters on Back and in its link', async () => {
  const saved = { f: 'open', s: 'newest', referrer: 'someone' }
  const page = classicSearch({ saved })
  const browse = await mount(page.useParams)
  await act(async () => browse.value[1]({ q: 'rain' }))
  const { q, f, s, referrer } = page.urlParams()
  assert.deepEqual([q, f, s], ['rain', 'open', 'newest'])
  assert.equal(referrer, undefined, 'only search settings go in the URL')

  const back = await mount(
    classicSearch({ search: new URLSearchParams({ q, f, s }), saved }).useParams
  )
  assert.equal(back.value[0].f, 'open')
  assert.equal(back.value[0].s, 'newest')

  // Choosing the defaults is a choice too.
  await act(async () => browse.value[1]({ f: 'all', s: 'score' }))
  assert.equal(page.urlParams().f, 'all')
  assert.equal(page.urlParams().s, 'score')
})

test('a link to classic Browse wins over the saved filters', async () => {
  const saved = { f: 'open', s: 'newest' }
  const page = classicSearch({ search: 'f=closed', saved })
  const browse = await mount(page.useParams)
  await act(async () => browse.value[1]({ q: 'rain' }))
  for (const { q, f, s } of [browse.value[0], page.urlParams()])
    assert.deepEqual([q, f, s], ['rain', 'closed', 'score'])
})

test('a new search of posts replaces the last one, a page at a time', async () => {
  const calls = []
  const post = (_, id) => ({ id: `post-${id}` })
  const { useSearchResults } = classicSearch({
    api: async (_name, { term, limit, offset }) => {
      calls.push([term, offset])
      return term ? [{ id: 'rain' }] : Array.from({ length: limit }, post)
    },
  })
  const searchParams = { q: '', s: 'score', f: 'all', ct: 'POSTS', tf: '' }
  const probe = await mount(() =>
    useSearchResults({
      persistPrefix: 'browse',
      searchParams: { ...searchParams, gids: '' },
      isReady: true,
    })
  )
  assert.equal(probe.value.posts.length, 20)
  searchParams.q = 'rain'
  await probe.rerender()
  assert.deepEqual(
    probe.value.posts.map((p) => p.id),
    ['rain']
  )
  assert.equal(probe.value.shouldLoadMore, false)
  assert.deepEqual(calls, [
    ['', 0],
    ['rain', 0],
  ])
})

test('a topic with no questions says so', async () => {
  const { Search } = classicSearch()
  await mount(
    () =>
      React.createElement(Search, { persistPrefix: 'topic', topicSlug: 'new' }),
    true
  )
  assert.match(document.body.textContent, /No questions yet/)
  assert.doesNotMatch(document.body.textContent, /No more results/)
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

// A page load at a URL: the hook starts with an empty in-memory store, and
// router.query is what Next's own parser makes of the search string.
function queryStatePage(search) {
  const {
    searchParamsToUrlQuery,
  } = require('next/dist/shared/lib/router/utils/querystring')
  const router = {
    isReady: true,
    pathname: '/browse',
    query: searchParamsToUrlQuery(new URLSearchParams(search)),
    replace: (url) => (router.url = url),
  }
  const { usePersistentQueriesState } = load(
    'web/hooks/use-persistent-query-state.ts',
    {
      react: React,
      lodash: { ...require('lodash'), debounce: (update) => update },
      'next/router': { useRouter: () => router },
      'client-common/hooks/use-persistent-in-memory-state': load(
        'client-common/src/hooks/use-persistent-in-memory-state.ts',
        {
          react: React,
          'common/util/json': json,
          'client-common/hooks/use-event': useEvent,
        }
      ),
    }
  )
  return { router, useQuery: () => usePersistentQueriesState({ q: '' }, 'b') }
}

for (const q of ['50%', '%41 & 100%25', 'a+b=c #1?']) {
  test(`a search for "${q}" survives a refresh`, async () => {
    const before = queryStatePage('')
    const typed = await mount(before.useQuery)
    await act(async () => typed.value[1]({ q }))
    const { search } = new URL(before.router.url, 'https://manifold.markets')

    const refreshed = await mount(queryStatePage(search).useQuery)
    assert.equal(refreshed.value[0].q, q)
    assert.equal(refreshed.value[2], true)
  })
}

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
        getPrivateUserIfExists: async () => ({ id: auth.currentUser.uid }),
      },
      'react-hot-toast': { default: { success: noop, dismiss: noop } },
      'web/lib/util/device-token': { ensureDeviceToken: () => 'device' },
      './buttons/button': { Button: noop },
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

test('a failed notifications request is reported, keeps a cached list and can be retried', async () => {
  const cached = { id: 'cached', createdTime: 10 }
  const loaded = { id: 'loaded', createdTime: 20 }
  const { useNotifications } = load(
    'client-common/src/hooks/use-notifications.ts',
    {
      react: React,
      lodash: require('lodash'),
      'client-common/hooks/use-api-subscription': {
        useApiSubscription: () => undefined,
      },
    },
    { console: { ...console, error: () => undefined } }
  )

  for (const cache of [undefined, [cached]]) {
    const requests = []
    const api = () => {
      requests.push(deferred())
      return requests.at(-1).promise
    }
    const useCachedState = (_, key) => {
      const [value, setValue] = React.useState(
        key === 'notifications-bob' ? cache : undefined
      )
      return [value, setValue, true]
    }
    const page = await mount(() => useNotifications('bob', api, useCachedState))
    assert.equal(page.value.error, false)
    assert.equal(page.value.loaded, false)

    await act(async () => requests[0].reject(new Error('offline')))
    assert.equal(page.value.error, true)
    assert.equal(page.value.loaded, false, 'even with a cached list')
    assert.deepEqual(page.value.notifications, cache)

    await act(async () => page.value.retry())
    assert.equal(requests.length, 2)
    assert.equal(page.value.error, false, 'loading again, so no error')

    await act(async () => requests[1].resolve([loaded]))
    assert.equal(page.value.error, false)
    assert.equal(page.value.loaded, true)
    assert.deepEqual(
      Array.from(page.value.notifications, (n) => n.id),
      ['loaded', ...(cache ?? []).map((n) => n.id)]
    )
  }
})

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

// The unread message badge, over a made-up API that has `chats` unread chats.
function messageBadgeFixture() {
  const f = { calls: [], waiting: 0, chats: 1, path: '/home', auth: {} }
  const newMessageAt = '2026-01-01T00:00:00Z'
  const answers = {
    'get-channel-memberships': () => ({
      channels: Array.from({ length: f.chats }, (_, i) => ({
        channel_id: i + 1,
        last_updated_time: newMessageAt,
      })),
    }),
    'get-channel-seen-time': () => [],
  }
  f.api = load('web/lib/api/api.ts', {
    'client-common/lib/api': {
      apiWithAuth: async (path) => {
        f.calls.push(path)
        f.waiting++
        await new Promise((resolve) => setTimeout(resolve, 5))
        f.waiting--
        return answers[path]()
      },
    },
    'common/api/utils': {},
    '../firebase/users': { auth: f.auth },
  })
  const inMemory = load(
    'client-common/src/hooks/use-persistent-in-memory-state.ts',
    {
      react: React,
      'common/util/json': json,
      'client-common/hooks/use-event': useEvent,
    }
  )
  const { useUnseenPrivateMessageChannels } = load(
    'web/hooks/use-private-messages.ts',
    {
      react: React,
      lodash: require('lodash'),
      'next/navigation': { usePathname: () => f.path },
      'common/supabase/utils': {
        millisToTs: (ms) => new Date(ms).toISOString(),
        tsToMillis: (ts) => new Date(ts).getTime(),
      },
      'client-common/hooks/use-api-getter': load(
        'client-common/src/hooks/use-api-getter.ts',
        {
          react: React,
          './use-persistent-in-memory-state': inMemory,
          './use-event': useEvent,
        }
      ),
      'client-common/hooks/use-api-subscription': {},
      'client-common/hooks/use-persistent-in-memory-state': inMemory,
      'web/hooks/use-persistent-local-state': {
        usePersistentLocalState: React.useState,
      },
      'web/hooks/use-page-visible': { useIsPageVisible: () => true },
      'web/lib/api/api': f.api,
      'web/lib/service/analytics': { track: () => {} },
      'web/lib/supabase/private-messages': {},
    }
  )
  // As on a real page: one badge in the sidebar and one in the bottom bar.
  f.badges = () =>
    [0, 1].map(() => useUnseenPrivateMessageChannels(false).unseenChannels)
  // Until every request is answered: an answer can lead to the next request.
  f.settle = async () => {
    do await act(() => new Promise((r) => setTimeout(r, 10)))
    while (f.waiting)
  }
  f.takeCalls = () => f.calls.splice(0).sort()
  return f
}

test('two message badges ask once between them, and again on each page', async () => {
  const f = messageBadgeFixture()
  const once = ['get-channel-memberships', 'get-channel-seen-time']
  const first = await mount(f.badges)
  await f.settle()
  assert.deepEqual(f.takeCalls(), once)
  assert.deepEqual(
    first.value.map((unseen) => unseen.length),
    [1, 1]
  )

  // A page of another kind: everything is mounted afresh.
  await act(async () => mounted.pop().unmount())
  f.path = '/browse'
  const second = await mount(f.badges)
  await f.settle()
  assert.deepEqual(f.takeCalls(), once)

  // A page of the same kind, after a new chat came in.
  f.path = '/browse/ai'
  f.chats = 2
  await second.rerender()
  await f.settle()
  assert.deepEqual(f.takeCalls(), once)
  assert.deepEqual(
    second.value.map((unseen) => unseen.length),
    [2, 2]
  )
})

test('a shared request is not shared with another account, or kept once answered', async () => {
  const f = messageBadgeFixture()
  const read = () => f.api.sharedApi('get-channel-memberships', {})
  f.auth.currentUser = { uid: 'alice' }
  const alice = [read(), read()]
  f.auth.currentUser = { uid: 'bob' }
  const bob = read()
  assert.equal(f.calls.length, 2)
  await Promise.all([...alice, bob])
  await read()
  assert.equal(f.calls.length, 3)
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
