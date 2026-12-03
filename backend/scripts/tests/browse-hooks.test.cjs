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
const persistentWith = (safeLocalStorage) =>
  load('web/hooks/use-persistent-local-state.ts', {
    react: React,
    'common/util/json': json,
    'web/lib/util/local': { safeLocalStorage },
    'client-common/hooks/use-persistent-in-memory-state': {
      isFunction: (v) => typeof v === 'function',
    },
    'client-common/hooks/use-event': useEvent,
    'web/hooks/use-is-client': { useIsClient: () => true },
  })
// Storage blocked, unless a test brings a device's own.
const persistent = persistentWith(undefined)
const hubFold = load('web/components/browse-v2/hub-fold.ts', {})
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
    element,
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
// surrounding widgets and network boundary. `local` is the device's
// localStorage; without it storage is blocked. `memory` is the in-memory
// state that outlives a remount within one visit; without it every mount
// starts fresh, as a page load does.
function browsePageFixture(
  query = {},
  results = [],
  local,
  memory,
  options = {}
) {
  const empty = () => null
  const tracked = []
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
  // The real lens bar. Its menus are stood in for by ones that are always
  // open, so the filter chips and "Reset filters" are there to be pressed.
  const icons = new Proxy({}, { get: () => empty })
  const lenses = load(
    'web/components/browse-v2/lens-bar.tsx',
    {
      ...shared,
      '@heroicons/react/outline': icons,
      '@heroicons/react/solid': icons,
      '@headlessui/react': {
        Popover: ({ children }) =>
          React.createElement('div', null, children({ close() {} })),
        PopoverButton: ({ children }) =>
          React.createElement('button', { type: 'button' }, children),
        PopoverPanel: ({ children }) =>
          React.createElement('div', null, children),
      },
      'common/topics': { SEARCH_TOPICS_TO_SUBTOPICS: {} },
      'common/util/string': { removeEmojis: (value) => value },
    },
    {
      ...globals,
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    }
  )
  const calls = []
  let controls
  window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })
  const marketIn =
    (layout) =>
    ({ contract }) =>
      React.createElement('div', {
        'data-market-id': contract.id,
        'data-layout': layout,
      })
  const { BrowseV2 } = load(
    'web/components/browse-v2/browse-v2.tsx',
    {
      ...shared,
      'client-common/hooks/use-persistent-in-memory-state': memory ?? {
        usePersistentInMemoryState: React.useState,
      },
      'next/router': { useRouter: () => ({ isReady: true, query }) },
      'web/components/widgets/visibility-observer': {
        LoadMoreUntilNotVisible: empty,
      },
      'web/hooks/use-persistent-local-state':
        options.persistent ?? (local ? persistentWith(local) : persistent),
      'web/hooks/use-is-mobile': { useIsMobile: () => !!options.mobile },
      'web/hooks/use-user': { useUser: () => null },
      'web/lib/firebase/users': { firebaseLogin: empty },
      'web/lib/service/analytics': {
        track: (name, properties) => tracked.push({ name, ...properties }),
      },
      'web/lib/supabase/groups': { listGroupsBySlug: async () => [] },
      'web/lib/util/local': { safeLocalStorage: local },
      './browse-topics': {
        BrowseTopicsProvider: ({ children }) => children,
        useBrowseTopics: () => ({
          version: 0,
          followed: [],
          isExcluded: () => false,
        }),
      },
      './hub-cards': { HubCards: empty },
      './hub-fold': hubFold,
      './lens-bar': {
        ...lenses,
        LensBar: (props) => {
          controls = props
          return React.createElement(lenses.LensBar, props)
        },
      },
      './market-card': {
        MarketCard: marketIn('cards'),
        MarketListRow: marketIn('list'),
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
    tracked,
    defaults: lenses.DEFAULT_FILTERS,
    get controls() {
      return controls
    },
    mount: () => mount(() => React.createElement(BrowseV2), true),
  }
}

function deviceStorage() {
  const values = new Map()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  }
}
// One small house market that belongs in a hub, and one that does not.
const hubMarket = {
  id: 'hub',
  outcomeType: 'BINARY',
  creatorUsername: 'ManifoldSports',
  uniqueBettorCount: 3,
}
const plainMarket = {
  id: 'plain',
  outcomeType: 'BINARY',
  creatorUsername: 'someone',
  uniqueBettorCount: 3,
}
// A perp. Perps were folded at first; they stay in the feed now.
const perpMarket = {
  id: 'perp',
  outcomeType: 'PERP',
  creatorUsername: 'MNX',
  uniqueBettorCount: 2,
}
const layoutsShown = () =>
  [...document.querySelectorAll('[data-layout]')].map((element) =>
    element.getAttribute('data-layout')
  )
const marketsShown = (scope = document) =>
  [...scope.querySelectorAll('[data-market-id]')].map((element) =>
    element.getAttribute('data-market-id')
  )
// Press a real button by its label, on the whole page or in one tab of it.
const press = (label, scope = document) =>
  act(async () =>
    [...scope.querySelectorAll('button')]
      .find((button) => button.textContent.trim() === label)
      .click()
  )
const SHOW = 'Show in this list'
const FOLD = 'In their hubs'
// A page load ends: what was in memory is gone, what is on the device stays.
const leavePage = async () => {
  await act(async () => mounted.splice(0).forEach((root) => root.unmount()))
  document.body.innerHTML = ''
}
// The in-memory state itself, which outlives leaving Browse and coming back.
const visitMemory = () =>
  load('client-common/src/hooks/use-persistent-in-memory-state.ts', {
    react: React,
    'common/util/json': json,
    'client-common/hooks/use-event': useEvent,
  })

test('the hub-markets choice is remembered on the device, and nothing else is', async () => {
  const local = deviceStorage()
  const remembered = () => local.getItem(hubFold.SHOW_HUB_MARKETS_KEY)
  const first = browsePageFixture({}, [hubMarket, plainMarket], local)
  await first.mount()
  assert.deepEqual(marketsShown(), ['plain'])
  assert.equal(first.controls.filters.showHubMarkets, false)

  await press('Show them here')
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
  assert.equal(first.controls.filters.showHubMarkets, true)
  assert.equal(remembered(), 'true')
  // A filter for this visit only.
  await act(async () =>
    first.controls.onFilters({ ...first.controls.filters, status: 'closed' })
  )
  assert.equal(first.calls.at(-1).filter, 'closed')
  assert.equal(first.controls.filters.showHubMarkets, true)
  await leavePage()

  const second = browsePageFixture({}, [hubMarket, plainMarket], local)
  await second.mount()
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
  assert.equal(second.controls.filters.showHubMarkets, true)
  assert.equal(second.controls.filters.status, 'open')
  assert.equal(second.calls.at(-1).filter, 'open')

  // Turning it off in the filter panel is remembered too.
  await press(FOLD)
  assert.deepEqual(marketsShown(), ['plain'])
  assert.equal(remembered(), 'false')
  await leavePage()
  const third = browsePageFixture({}, [hubMarket, plainMarket], local)
  await third.mount()
  assert.deepEqual(marketsShown(), ['plain'])
  // And on again there.
  await press(SHOW)
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
  assert.equal(remembered(), 'true')
})

test('every reset of the filters also forgets the hub-markets choice', async () => {
  const local = deviceStorage()
  const remember = () => local.setItem(hubFold.SHOW_HUB_MARKETS_KEY, 'true')
  const remembered = () => local.getItem(hubFold.SHOW_HUB_MARKETS_KEY)

  // "Reset filters" in the filter panel.
  remember()
  let page = browsePageFixture({}, [hubMarket, plainMarket], local)
  await page.mount()
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
  await press('Reset filters')
  assert.deepEqual(marketsShown(), ['plain'])
  assert.equal(remembered(), 'false')
  await leavePage()

  // "Clear search and filters" on an empty result.
  remember()
  page = browsePageFixture({ f: 'closed' }, [], local)
  await page.mount()
  assert.equal(page.controls.filters.status, 'closed')
  assert.equal(page.controls.filters.showHubMarkets, true)
  await press('Clear search and filters')
  assert.equal(page.controls.filters.status, 'open')
  assert.equal(page.controls.filters.showHubMarkets, false)
  assert.equal(remembered(), 'false')
  await leavePage()
  page = browsePageFixture({}, [hubMarket, plainMarket], local)
  await page.mount()
  assert.deepEqual(marketsShown(), ['plain'])
})

test('filters set by a link or by widening a search leave the hub-markets choice alone', async () => {
  const local = deviceStorage()
  local.setItem(hubFold.SHOW_HUB_MARKETS_KEY, 'true')

  // A link that sets a filter.
  let page = browsePageFixture(
    { ct: 'BINARY' },
    [hubMarket, plainMarket],
    local
  )
  await page.mount()
  assert.equal(page.controls.filters.contractType, 'BINARY')
  assert.equal(page.controls.filters.showHubMarkets, true)
  assert.equal(local.getItem(hubFold.SHOW_HUB_MARKETS_KEY), 'true')
  await leavePage()

  // "Search all markets" on a search with no results.
  page = browsePageFixture({ q: 'nothing like this', f: 'closed' }, [], local)
  await page.mount()
  assert.equal(page.calls.at(-1).filter, 'closed')
  await press('Search all markets')
  assert.equal(page.calls.at(-1).filter, 'all')
  assert.equal(local.getItem(hubFold.SHOW_HUB_MARKETS_KEY), 'true')
  await leavePage()
  page = browsePageFixture({}, [hubMarket, plainMarket], local)
  await page.mount()
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
})

test('a tab that never touched the hub-markets choice cannot undo another tab, except by a reset', async () => {
  const local = deviceStorage()
  const remembered = () => local.getItem(hubFold.SHOW_HUB_MARKETS_KEY)
  // Two tabs open on the same device, both folded.
  const tabA = browsePageFixture({}, [hubMarket, plainMarket], local)
  const a = (await tabA.mount()).element
  const tabB = browsePageFixture({}, [hubMarket, plainMarket], local)
  const b = (await tabB.mount()).element
  await press(SHOW, b)
  assert.equal(remembered(), 'true')
  assert.deepEqual(marketsShown(a), ['plain'])

  // The first tab still thinks the choice is off. Changing another filter
  // there, putting it back, and changing a different one are not choices
  // about hub markets, even when every filter ends up at its default.
  await act(async () =>
    tabA.controls.onFilters({ ...tabA.controls.filters, status: 'closed' })
  )
  assert.equal(tabA.calls.at(-1).filter, 'closed')
  assert.equal(remembered(), 'true')
  await act(async () =>
    tabA.controls.onFilters({ ...tabA.controls.filters, status: 'open' })
  )
  assert.equal(remembered(), 'true')
  await press('Polls', a)
  assert.equal(tabA.calls.at(-1).contractType, 'POLL')
  assert.equal(remembered(), 'true')

  // "Reset filters" there is the person saying so, and is written.
  await press('Reset filters', a)
  assert.equal(tabA.controls.filters.contractType, 'ALL')
  assert.equal(remembered(), 'false')

  // So is choosing it there, either way.
  await press(SHOW, a)
  assert.equal(remembered(), 'true')
  await press(FOLD, a)
  assert.equal(remembered(), 'false')
})

test('a tab that still shows hub markets cannot turn them back on for another tab', async () => {
  const local = deviceStorage()
  local.setItem(hubFold.SHOW_HUB_MARKETS_KEY, 'true')
  const tabA = browsePageFixture({}, [hubMarket, plainMarket], local)
  await tabA.mount()
  const tabB = browsePageFixture({}, [hubMarket, plainMarket], local)
  const b = (await tabB.mount()).element
  await press(FOLD, b)
  assert.equal(local.getItem(hubFold.SHOW_HUB_MARKETS_KEY), 'false')

  // The first tab still shows them. Changing its other filters, and putting
  // them back, is not a choice about hub markets.
  assert.equal(tabA.controls.filters.showHubMarkets, true)
  await act(async () =>
    tabA.controls.onFilters({ ...tabA.controls.filters, status: 'closed' })
  )
  await act(async () =>
    tabA.controls.onFilters({ ...tabA.controls.filters, status: 'open' })
  )
  assert.equal(local.getItem(hubFold.SHOW_HUB_MARKETS_KEY), 'false')
})

test('"Clear search and filters" in a tab that never touched the choice still clears it', async () => {
  const local = deviceStorage()
  // An empty result in the first tab, folded. The second tab turns hub
  // markets on.
  const tabA = browsePageFixture({ f: 'closed' }, [], local)
  const a = (await tabA.mount()).element
  const tabB = browsePageFixture({}, [hubMarket, plainMarket], local)
  const b = (await tabB.mount()).element
  await press(SHOW, b)
  assert.equal(local.getItem(hubFold.SHOW_HUB_MARKETS_KEY), 'true')
  assert.equal(tabA.controls.filters.showHubMarkets, false)

  await press('Clear search and filters', a)
  assert.equal(tabA.controls.filters.status, 'open')
  assert.equal(local.getItem(hubFold.SHOW_HUB_MARKETS_KEY), 'false')
})

test('with storage blocked the hub-markets choice lasts for the visit, like the other filters', async () => {
  const memory = visitMemory()
  const page = browsePageFixture(
    {},
    [hubMarket, plainMarket],
    undefined,
    memory
  )
  await page.mount()
  assert.deepEqual(marketsShown(), ['plain'])
  await press('Show them here')
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
  await leavePage()

  // Back on Browse in the same visit: still shown.
  const again = browsePageFixture(
    {},
    [hubMarket, plainMarket],
    undefined,
    memory
  )
  await again.mount()
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
  assert.equal(again.controls.filters.showHubMarkets, true)
  await press('Reset filters')
  assert.deepEqual(marketsShown(), ['plain'])
  await leavePage()

  // A new page load has nothing to remember it by.
  const reloaded = browsePageFixture({}, [hubMarket, plainMarket])
  await reloaded.mount()
  assert.deepEqual(marketsShown(), ['plain'])
  await press(SHOW)
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
})

test('with storage blocked, filters set by a link or a wider search still leave the choice alone', async () => {
  const memory = visitMemory()
  // Turned on during a search that finds nothing, then the search is widened.
  const search = browsePageFixture(
    { q: 'nothing like this', f: 'closed' },
    [],
    undefined,
    memory
  )
  await search.mount()
  await press(SHOW)
  assert.equal(search.controls.filters.showHubMarkets, true)
  await press('Search all markets')
  assert.equal(search.calls.at(-1).filter, 'all')
  assert.equal(search.controls.filters.showHubMarkets, true)
  await leavePage()

  // Back on Browse in the same visit, through a link that sets a filter.
  const linked = browsePageFixture(
    { ct: 'BINARY' },
    [hubMarket, plainMarket],
    undefined,
    memory
  )
  await linked.mount()
  assert.equal(linked.controls.filters.contractType, 'BINARY')
  assert.equal(linked.controls.filters.showHubMarkets, true)
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
})

test('perps stay in the general list; small house sports and race markets fold', async () => {
  const page = browsePageFixture({}, [perpMarket, hubMarket, plainMarket])
  await page.mount()
  assert.deepEqual(marketsShown(), ['perp', 'plain'])
  assert.ok(document.body.textContent.includes('1 market in hubs'))
  await press('Show them here')
  assert.deepEqual(marketsShown(), ['perp', 'hub', 'plain'])
  // Popular house markets were never folded.
  assert.equal(
    hubFold.isHubMarket({ ...hubMarket, uniqueBettorCount: 20 }),
    false
  )
  assert.equal(hubFold.isHubMarket(perpMarket), false)
  assert.equal(
    hubFold.isHubMarket({ ...hubMarket, creatorUsername: 'ManifoldPolitics' }),
    true
  )
})

test('every screen opens on the list, and a chosen layout is kept', async () => {
  const local = deviceStorage()
  // Desktop and phone, with no choice made: the list.
  for (const mobile of [false, true]) {
    const page = browsePageFixture({}, [plainMarket], local, undefined, {
      mobile,
    })
    await page.mount()
    assert.deepEqual(layoutsShown(), ['list'], `mobile ${mobile}`)
    await leavePage()
  }
  // Choosing cards is remembered, on both.
  const page = browsePageFixture({}, [plainMarket], local)
  await page.mount()
  await act(async () => page.controls.onLayout('cards'))
  assert.deepEqual(layoutsShown(), ['cards'])
  await leavePage()
  for (const mobile of [false, true]) {
    const again = browsePageFixture({}, [plainMarket], local, undefined, {
      mobile,
    })
    await again.mount()
    assert.deepEqual(layoutsShown(), ['cards'], `mobile ${mobile}`)
    await leavePage()
  }
})

test('pressing the hub chip a stale tab already shows as chosen still chooses it', async () => {
  const local = deviceStorage()
  const remembered = () => local.getItem(hubFold.SHOW_HUB_MARKETS_KEY)
  // Both tabs folded; the second turns hub markets on.
  const tabA = browsePageFixture({}, [hubMarket, plainMarket], local)
  const a = (await tabA.mount()).element
  const tabB = browsePageFixture({}, [hubMarket, plainMarket], local)
  const b = (await tabB.mount()).element
  await press(SHOW, b)
  assert.equal(remembered(), 'true')

  // The first tab still shows "In their hubs" as chosen. Pressing it is the
  // person choosing it, and is written.
  assert.equal(tabA.controls.filters.showHubMarkets, false)
  await press(FOLD, a)
  assert.equal(remembered(), 'false')

  // The same the other way round: the second tab still shows "Show in this
  // list" as chosen, and pressing it is written.
  assert.equal(tabB.controls.filters.showHubMarkets, true)
  await press(SHOW, b)
  assert.equal(remembered(), 'true')
  await press(FOLD, b)
  await press(SHOW, a)
  assert.equal(remembered(), 'true')
  await press(FOLD, b)
  assert.equal(remembered(), 'false')
  // "Show them here" in a tab that already shows them is not offered, and a
  // tab that is folded offers it and writes it.
  await press('Show them here', b)
  assert.equal(remembered(), 'true')
})

test('on a full page load the remembered hub choice comes back after the first render, and loading writes nothing', async () => {
  const local = deviceStorage()
  local.setItem(hubFold.SHOW_HUB_MARKETS_KEY, 'true')
  const writes = []
  const watched = {
    getItem: local.getItem,
    setItem: (key, value) => {
      writes.push([key, value])
      local.setItem(key, value)
    },
    removeItem: local.removeItem,
  }
  // The real hook with the real client check: the first render is the
  // server's, which knows nothing of the device.
  const firstRenders = []
  const isClient = load('web/hooks/use-is-client.ts', {
    react: React,
    'client-common/hooks/use-persistent-in-memory-state': {
      usePersistentInMemoryState: React.useState,
    },
  })
  const hook = load('web/hooks/use-persistent-local-state.ts', {
    react: React,
    'common/util/json': json,
    'web/lib/util/local': { safeLocalStorage: watched },
    'client-common/hooks/use-persistent-in-memory-state': {
      isFunction: (v) => typeof v === 'function',
    },
    'client-common/hooks/use-event': useEvent,
    'web/hooks/use-is-client': {
      useIsClient: () => {
        const client = isClient.useIsClient()
        firstRenders.push(client)
        return client
      },
    },
  })
  const page = browsePageFixture(
    {},
    [hubMarket, plainMarket],
    watched,
    undefined,
    {
      persistent: hook,
    }
  )
  await page.mount()
  assert.equal(firstRenders[0], false)
  assert.deepEqual(marketsShown(), ['hub', 'plain'])
  assert.equal(page.controls.filters.showHubMarkets, true)
  assert.deepEqual(
    writes.filter(([key]) => key === hubFold.SHOW_HUB_MARKETS_KEY),
    []
  )
})

test('the new search box sends the Classic search event once for each query typed, not for a restored or linked one', async () => {
  // React DOM is loaded here before the test window exists, so it sees
  // neither typing nor focus events: call the box's own handlers instead,
  // as React would.
  const box = () => {
    const input = document.querySelector('input[type="search"]')
    const key = Object.keys(input).find((k) => k.startsWith('__reactProps'))
    return { input, props: input[key] }
  }
  const type = (value) =>
    act(async () => box().props.onChange({ target: { value } }))
  const blur = () => act(async () => box().props.onBlur())
  const searches = (page) =>
    page.tracked.filter((event) => event.name === 'search')
  const sent = (query) => ({ name: 'search', query, location: 'browse-v2' })

  // A linked query fills the box but was not typed: nothing is sent.
  const linked = browsePageFixture({ q: 'climate' }, [plainMarket])
  await linked.mount()
  assert.equal(box().input.value, 'climate')
  await blur()
  assert.deepEqual(searches(linked), [])
  await leavePage()

  const memory = visitMemory()
  const page = browsePageFixture({}, [plainMarket], undefined, memory)
  await page.mount()
  await blur()
  await type('   ')
  await blur()
  assert.deepEqual(searches(page), [])
  await type('climate')
  await blur()
  // Leaving the box again without typing sends nothing more.
  await blur()
  assert.deepEqual(searches(page), [sent('climate')])
  await leavePage()

  // Back on Browse in the same visit: the query is restored, not resent.
  const back = browsePageFixture({}, [plainMarket], undefined, memory)
  await back.mount()
  assert.equal(box().input.value, 'climate')
  await blur()
  assert.deepEqual(searches(back), [])
  await type('climate change')
  await blur()
  assert.deepEqual(searches(back), [sent('climate change')])
})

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
    'web/hooks/use-theme': {
      useTheme: () => ({ theme: 'auto', setTheme: Stub }),
    },
    'web/hooks/use-user': { useUser: () => user },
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
          'data-event': item.trackingEventName ?? '',
        }),
    },
  }).default
  await mount(() => React.createElement(Sidebar, { isMobile }), true)
  const links = [...document.querySelectorAll('[data-nav]')].map((a) => ({
    name: a.getAttribute('data-nav'),
    href: a.getAttribute('data-href'),
    event: a.getAttribute('data-event'),
  }))
  // The list the links sit in: on desktop it scrolls on its own, so the
  // controls below it stay on a short screen.
  const listScrolls = document
    .querySelector('[data-nav]')
    .closest('ul')
    .className.split(' ')
    .includes('overflow-y-auto')
  await leavePage()
  return Object.assign(links, { listScrolls })
}

test('the sidebar links Sports and Perps right after Browse, signed in or out, and first in the phone menu; not Elections', async () => {
  const hubs = [
    { name: 'Sports', href: '/sports', event: '' },
    { name: 'Perps', href: '/perps', event: '' },
  ]
  const signedOut = await sidebarLinks()
  assert.deepEqual(signedOut.slice(0, 3), [
    { name: 'Browse', href: '/', event: '' },
    ...hubs,
  ])
  const user = { id: 'u1', createdTime: 0 }
  const signedIn = await sidebarLinks({ user })
  assert.deepEqual(signedIn.slice(0, 3), [
    { name: 'Browse', href: '/home', event: '' },
    ...hubs,
  ])
  const phone = await sidebarLinks({ user, isMobile: true })
  assert.deepEqual(phone.slice(0, 2), hubs)
  // Each hub once in each list, including the lower links on the phone, and
  // no election link in any of them.
  for (const links of [signedOut, signedIn, phone]) {
    for (const hub of hubs)
      assert.equal(links.filter((link) => link.href === hub.href).length, 1)
    assert.deepEqual(
      links.filter((link) => /^\/election/.test(link.href)),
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
  let listener
  let tokenRequest = async () => ({ jwt: `jwt-${auth.currentUser.uid}` })
  const { AuthProvider } = load(
    'web/components/auth-context.tsx',
    {
      react: React,
      'react/jsx-runtime': require('react/jsx-runtime'),
      lodash: require('lodash'),
      'firebase/auth': {
        onIdTokenChanged: (_, callback) => {
          listener = callback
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
    await act(async () => {
      old.resolve({ jwt: 'stale-alice' })
      await pending
    })
    assert.equal(f.db.rest.headers.Authorization, expected)
    assert.equal(f.probe.value.props.value?.user.id ?? null, nextUser)
  })
}
