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
// Autofocus would dispatch a native event before React DOM has a usable input event plugin.
window.HTMLInputElement.prototype.focus = () => {}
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
const sports = load('common/src/sports.ts', {
  'common/economy': {},
  'common/envs/constants': {},
  'common/group': {},
  lodash: require('lodash'),
})
const house = load('web/components/browse-v2/house-markets.ts', {
  'common/sports': sports,
})
const strings = load('common/src/util/string.ts', {})
const topics = load('common/src/topics.ts', {
  'common/envs/constants': { HIDE_FROM_NEW_USER_SLUGS: [] },
  './util/string': strings,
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
      'common/api/market-search-types': marketSearchTypes,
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
  const analytics = {
    track: (name, properties) => tracked.push({ name, ...properties }),
  }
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
      'common/topics': topics,
      'common/util/string': strings,
      'next/link': { default: 'a' },
      'web/lib/service/analytics': analytics,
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
        LoadMoreUntilNotVisible: ({ loadMore }) =>
          React.createElement('button', { onClick: loadMore }, 'Load more'),
      },
      'web/hooks/use-persistent-local-state':
        options.persistent ?? (local ? persistentWith(local) : persistent),
      'web/hooks/use-is-mobile': { useIsMobile: () => !!options.mobile },
      'web/hooks/use-user': { useUser: () => options.user ?? null },
      'web/lib/firebase/users': { firebaseLogin: empty },
      'web/lib/service/analytics': analytics,
      'web/lib/supabase/groups': { listGroupsBySlug: async () => [] },
      'web/lib/util/local': { safeLocalStorage: local },
      './browse-topics': {
        BrowseTopicsProvider: ({ children }) => children,
        useBrowseTopics: () => ({
          version: 0,
          followed: [],
          isExcluded: options.isExcluded ?? (() => false),
        }),
      },
      './house-markets': house,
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
      './use-browse-markets': {
        useBrowseMarkets: markets(async (endpoint, params) => {
          assert.equal(endpoint, 'search-markets-full')
          calls.push(params)
          return typeof results === 'function' ? results(params) : results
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
const sportsMarket = {
  id: 'sports',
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
// React DOM loads before jsdom's window, so call the rendered element's handlers.
const reactProps = (element) =>
  element[Object.keys(element).find((key) => key.startsWith('__reactProps$'))]
const click = (element) => {
  assert.ok(element, 'expected a rendered control')
  return act(async () => {
    reactProps(element).onClick()
  })
}
const press = (label, scope = document) =>
  click(
    [...scope.querySelectorAll('button')].find(
      (b) => b.textContent.trim() === label
    )
  )
const settings = ['sports', 'politics']
const storageKey = (account) => `browse-v2-hide-manifold-${account}`
const fieldset = (account, scope = document) =>
  [...scope.querySelectorAll('fieldset')].find(
    (field) =>
      field.querySelector('legend').textContent ===
      `Manifold ${account} markets`
  )
const choose = (account, label, scope) => press(label, fieldset(account, scope))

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

const politicsMarket = {
  ...plainMarket,
  id: 'politics',
  creatorUsername: 'ManifoldPolitics',
}
const houseExamples = [
  sportsMarket,
  {
    ...sportsMarket,
    id: 'mid',
    creatorId: sports.MANIFOLD_SPORTS_USER_IDS[0],
    creatorUsername: 'renamed',
    uniqueBettorCount: 20,
  },
  {
    ...sportsMarket,
    id: 'popular',
    creatorId: sports.MANIFOLD_SPORTS_USER_IDS[1],
    uniqueBettorCount: 200,
  },
  politicsMarket,
  { ...politicsMarket, id: 'large-race', uniqueBettorCount: 500 },
  { ...sportsMarket, id: 'different-creator', creatorId: 'someone-else' },
  perpMarket,
  plainMarket,
]
const ordinaryIds = ['different-creator', 'perp', 'plain']
const ids = (rows) => Array.from(rows, (c) => c.id)

test('house settings start on Show, hide all sizes independently and survive reload', async () => {
  const local = deviceStorage()
  const open = async () => {
    const page = browsePageFixture({}, houseExamples, local)
    await page.mount()
    return page
  }
  await open()
  assert.deepEqual(marketsShown(), ids(houseExamples))
  for (const account of settings) {
    assert.equal(
      fieldset(account).querySelector('[aria-pressed=true]').textContent,
      'Show'
    )
    assert.equal(local.getItem(storageKey(account)), null)
  }
  await choose('sports', 'Hide')
  assert.deepEqual(marketsShown(), ['politics', 'large-race', ...ordinaryIds])
  assert.match(document.body.textContent, /Filters · 1/)
  await choose('politics', 'Hide')
  assert.deepEqual(marketsShown(), ordinaryIds)
  assert.match(document.body.textContent, /Filters · 2/)
  await press('Closed')
  await leavePage()
  const again = await open()
  assert.deepEqual(marketsShown(), ordinaryIds)
  assert.equal(again.calls.at(-1).filter, 'open')
  for (const account of settings)
    assert.equal(local.getItem(storageKey(account)), 'true')
  await choose('sports', 'Show')
  assert.deepEqual(marketsShown(), ['sports', 'mid', 'popular', ...ordinaryIds])
  await choose('politics', 'Show')
  await leavePage()
  await open()
  assert.deepEqual(marketsShown(), ids(houseExamples))
})

for (const reset of ['Reset filters', 'Clear search and filters']) {
  test(`${reset} writes Show for both choices even from a stale tab`, async () => {
    const local = deviceStorage()
    const first = browsePageFixture({ f: 'closed' }, [], local)
    const a = (await first.mount()).element
    const b = (await browsePageFixture({}, houseExamples, local).mount())
      .element
    for (const account of settings) await choose(account, 'Hide', b)
    await press(reset, a)
    assert.equal(first.calls.at(-1).filter, 'open')
    for (const account of settings)
      assert.equal(local.getItem(storageKey(account)), 'false')
    await leavePage()
    await browsePageFixture({}, houseExamples, local).mount()
    assert.deepEqual(marketsShown(), ids(houseExamples))
  })
}

test('a stale tab writes only the setting pressed, even if it is already selected', async () => {
  const local = deviceStorage()
  const a = (await browsePageFixture({}, [], local).mount()).element
  const b = (await browsePageFixture({}, [], local).mount()).element
  for (const account of settings) await choose(account, 'Hide', b)
  for (const label of ['Closed', 'Open', 'Polls']) {
    await press(label, a)
    for (const account of settings)
      assert.equal(local.getItem(storageKey(account)), 'true')
  }
  for (const account of settings) {
    await choose(account, 'Show', a)
    assert.equal(local.getItem(storageKey(account)), 'false')
    const other = settings.find((key) => key !== account)
    assert.equal(local.getItem(storageKey(other)), 'true')
    await choose(account, 'Hide', b)
    assert.equal(local.getItem(storageKey(account)), 'true')
  }
  for (const account of settings) await choose(account, 'Show', a)
  await press('Closed', b)
  for (const account of settings)
    assert.equal(local.getItem(storageKey(account)), 'false')
})

for (const blocked of [false, true]) {
  test(`links and wider searches preserve house choices with storage ${
    blocked ? 'blocked' : 'available'
  }`, async () => {
    const memory = visitMemory()
    const local = blocked ? undefined : deviceStorage()
    const search = browsePageFixture(
      { q: 'missing', f: 'closed' },
      [],
      local,
      memory
    )
    await search.mount()
    for (const account of settings) await choose(account, 'Hide')
    await press('Search all markets')
    assert.equal(search.calls.at(-1).filter, 'all')
    await leavePage()
    for (const query of [
      { q: 'match' },
      { q: '', tf: 'sport' },
      { ct: 'BINARY' },
    ]) {
      await browsePageFixture(query, houseExamples, local, memory).mount()
      assert.deepEqual(marketsShown(), ids(houseExamples))
      for (const account of settings)
        assert.equal(
          fieldset(account).querySelector('[aria-pressed=true]').textContent,
          'Hide'
        )
      if (query.tf) {
        await press('All topics')
        assert.deepEqual(marketsShown(), ordinaryIds)
      }
      await leavePage()
    }
    await browsePageFixture({ ct: 'ALL' }, houseExamples, local, memory).mount()
    assert.deepEqual(marketsShown(), ordinaryIds)
    await leavePage()
    await browsePageFixture({}, houseExamples, local).mount()
    assert.deepEqual(marketsShown(), blocked ? ids(houseExamples) : ordinaryIds)
    for (const account of settings) await choose(account, 'Hide')
    await press('Reset filters')
    assert.deepEqual(marketsShown(), ids(houseExamples))
  })
}

const numberedMarkets = (base, count) =>
  Array.from({ length: count }, (_, i) => ({ ...base, id: `${base.id}-${i}` }))
const user = { id: 'reader' }

test('the pill row links to the four hubs, then toggles categories, and hides on search', async () => {
  const page = browsePageFixture()
  await page.mount()
  const pillRow = () =>
    document.querySelector('[aria-label="Browse hubs and topics"]')
  const elements = [...pillRow().children]
  const categories = Object.keys(topics.SEARCH_TOPICS_TO_SUBTOPICS)
  assert.deepEqual(
    elements.map((el) => el.textContent),
    [
      'Sports',
      'Elections',
      'Perps',
      'Explore',
      // The Sports category reads "Sports topics", so it isn't confused
      // with the Sports hub link in the same row.
      ...categories.map((name) => {
        const label = strings.removeEmojis(name).trim()
        return label === 'Sports' ? 'Sports topics' : label
      }),
    ]
  )
  for (const [i, destination] of [
    'sports',
    'election',
    'perps',
    'explore',
  ].entries()) {
    assert.equal(elements[i].tagName, 'A')
    assert.equal(elements[i].getAttribute('href'), `/${destination}`)
    await click(elements[i])
    assert.deepEqual(page.tracked.at(-1), {
      name: 'click browse hub card',
      destination,
      placement: 'pill',
    })
  }
  const category = elements[4]
  await click(category)
  assert.equal(category.getAttribute('aria-pressed'), 'true')
  assert.equal(
    page.calls.at(-1).gids,
    topics.SEARCH_TOPICS_TO_SUBTOPICS[categories[0]]
      .flatMap((t) => t.groupIds)
      .join(',')
  )
  assert.deepEqual(page.tracked.at(-1), {
    name: 'browse v2 topic',
    topic: `cat:${category.textContent}`,
  })
  await click(category)
  assert.equal(category.getAttribute('aria-pressed'), 'false')
  assert.equal(page.calls.at(-1).gids, undefined)
  assert.deepEqual(page.tracked.at(-1), {
    name: 'browse v2 topic',
    topic: 'all',
  })
  await act(async () =>
    reactProps(document.querySelector('input[type=search]')).onChange({
      target: { value: 'weather' },
    })
  )
  assert.equal(pillRow(), null)
})

test('sort chips and More follow the specified order, with For you only when signed in', async () => {
  for (const signedIn of [true, false]) {
    const page = browsePageFixture({}, [], undefined, undefined, {
      user: signedIn ? user : null,
    })
    await page.mount()
    const bar = document.querySelector('[aria-label="Sort markets"]')
    assert.deepEqual(
      [...bar.querySelectorAll(':scope > button')].map((b) => b.textContent),
      [...(signedIn ? ['For you'] : []), 'Best', 'Hot', 'New', 'Closing soon']
    )
    const more = bar.lastElementChild
    assert.deepEqual(
      [...more.querySelectorAll('button')].map((b) => b.textContent),
      [
        'More',
        'Random',
        'Least active',
        'Liquidity',
        'Most traders',
        '24h volume',
        'Moving today',
      ]
    )
    await press('Least active', more)
    assert.equal(page.calls.at(-1).sort, 'least-active')
    await leavePage()
  }
})

test('sort links select their chip or More option and reach the search API', async () => {
  for (const [sort, label] of [
    ['score', 'Best'],
    ['freshness-score', 'Hot'],
    ['newest', 'New'],
    ['close-date', 'Closing soon'],
    ['random', 'Random'],
    ['least-active', 'Least active'],
    ['liquidity', 'Liquidity'],
    ['most-popular', 'Most traders'],
    ['24-hour-vol', '24h volume'],
    ['daily-score', 'Moving today'],
  ]) {
    const page = browsePageFixture({ s: sort })
    await page.mount()
    assert.equal(marketSearchTypes.searchProps.parse({ sort }).sort, sort)
    assert.equal(page.calls.at(-1).sort, sort)
    assert.equal(
      document.querySelector(
        '[aria-label="Sort markets"] [aria-pressed="true"]'
      ).textContent,
      label
    )
    await leavePage()
  }
})

test('For you, Best and Hot have one feed with no shelves on desktop or phone', async () => {
  const rows = numberedMarkets(plainMarket, 12)
  for (const mobile of [false, true]) {
    const page = browsePageFixture({}, rows, undefined, undefined, {
      user,
      mobile,
    })
    await page.mount()
    for (const lens of ['For you', 'Best', 'Hot']) {
      const before = page.calls.length
      await press(lens, document.querySelector('[aria-label="Sort markets"]'))
      assert.equal(page.calls.length, before + 1)
      assert.deepEqual(marketsShown(), ids(rows))
      assert.equal(document.querySelector('aside'), null)
      assert.deepEqual(
        [...document.querySelectorAll('h2, h3')].map((h) => h.textContent),
        [lens]
      )
    }
    await leavePage()
  }
})

test('the cap fills the earliest available rows in order and exempts markets with 200 traders', () => {
  const sports = numberedMarkets(
    { ...sportsMarket, uniqueBettorCount: 199 },
    12
  )
  const exempt = { ...sportsMarket, id: 'exempt', uniqueBettorCount: 200 }
  const ordinary = numberedMarkets(plainMarket, 65)
  const input = [...sports.slice(0, 5), exempt, ...sports.slice(5), ...ordinary]
  const rows = Array.from(house.capSportsMarkets(input, false))
  const capped = new Set(sports)
  assert.equal(rows.length, input.length)
  assert.deepEqual(
    rows.filter((c) => capped.has(c)),
    sports
  )
  assert.deepEqual(
    rows.filter((c) => !capped.has(c)),
    [exempt, ...ordinary]
  )
  assert.deepEqual(rows.slice(0, 4), [...sports.slice(0, 3), exempt])
  assert.deepEqual(
    rows.flatMap((c, i) => (capped.has(c) ? [i] : [])),
    [0, 1, 2, 20, 21, 22, 40, 41, 42, 60, 61, 62]
  )
  for (let i = 0; i < rows.length; i++)
    assert.ok(rows.slice(i, i + 20).filter((c) => capped.has(c)).length <= 3)
})

test('only the exhausted tail may exceed the cap, and every held market returns in order', () => {
  const sports = numberedMarkets(sportsMarket, 8)
  const ordinary = numberedMarkets(plainMarket, 5)
  const input = [...sports, ...ordinary]
  const prefix = [...sports.slice(0, 3), ...ordinary]
  assert.deepEqual(ids(house.capSportsMarkets(input, false)), ids(prefix))
  assert.deepEqual(
    ids(house.capSportsMarkets(input, true)),
    ids([...prefix, ...sports.slice(3)])
  )
})

test('only the general For you, Best and Hot feeds cap sports, after exclusions and house settings', async () => {
  const sports = numberedMarkets(sportsMarket, 6)
  const ordinary = numberedMarkets(plainMarket, 33)
  const input = [...sports, politicsMarket, ...ordinary]
  const page = browsePageFixture({}, input, undefined, undefined, {
    user,
    isExcluded: (c) => c.id === ordinary[0].id,
  })
  await page.mount()
  await choose('politics', 'Hide')
  const eligible = [...sports, ...ordinary.slice(1)]
  for (const lens of ['For you', 'Best', 'Hot']) {
    await press(lens, document.querySelector('[aria-label="Sort markets"]'))
    assert.deepEqual(
      marketsShown(),
      ids([
        ...sports.slice(0, 3),
        ...ordinary.slice(1, 18),
        ...sports.slice(3),
        ...ordinary.slice(18),
      ])
    )
  }
  await choose('sports', 'Hide')
  assert.deepEqual(marketsShown(), ids(ordinary.slice(1)))
  await choose('sports', 'Show')
  for (const label of [
    'New',
    'Closing soon',
    'Random',
    'Least active',
    'Liquidity',
    'Most traders',
    '24h volume',
    'Moving today',
  ]) {
    await press(label, document.querySelector('[aria-label="Sort markets"]'))
    assert.deepEqual(marketsShown(), ids(eligible), label)
  }
  await leavePage()
  for (const query of [{ q: 'weather' }, { tf: 'sports' }, { ct: 'BINARY' }]) {
    await browsePageFixture(query, input).mount()
    assert.deepEqual(marketsShown(), ids(input))
    await leavePage()
  }
})

test('a failed page and its pending retry hold the queue until a successful final page', async () => {
  const sports = numberedMarkets(sportsMarket, 40)
  const ordinary = numberedMarkets(plainMarket, 18)
  const retry = deferred()
  let attempts = 0
  const page = browsePageFixture({}, ({ offset }) => {
    if (offset === 0) return sports
    if (++attempts === 1) throw Error('offline')
    return retry.promise
  })
  await page.mount()
  const first = ids(sports.slice(0, 3))
  assert.deepEqual(marketsShown(), first)
  await press('Load more')
  assert.match(
    document.querySelector('[role=alert]').textContent,
    /More markets failed/
  )
  assert.deepEqual(marketsShown(), first)
  await press('Try again')
  assert.equal(attempts, 2)
  assert.deepEqual(marketsShown(), first)
  await act(async () => retry.resolve(ordinary))
  assert.deepEqual(
    page.calls.map((p) => p.offset),
    [0, 40, 40]
  )
  assert.deepEqual(
    marketsShown(),
    ids([
      ...sports.slice(0, 3),
      ...ordinary.slice(0, 17),
      ...sports.slice(3, 6),
      ordinary[17],
      ...sports.slice(6),
    ])
  )
})

test('the feed ends at the API offset limit instead of failing, so held sports markets are placed', async () => {
  // The API refuses offsets past 1,000. Every row here is a capped sports
  // market, so only three show until the feed is known to have ended.
  const page = browsePageFixture({}, ({ offset }) => {
    if (offset > 1000) throw Error('offset must be <= 1000')
    return numberedMarkets({ ...sportsMarket, id: `sports-${offset}` }, 40)
  })
  await page.mount()
  assert.equal(marketsShown().length, 3)
  const loadMore = () =>
    [...document.querySelectorAll('button')].find(
      (b) => b.textContent.trim() === 'Load more'
    )
  for (let i = 0; i < 40 && loadMore(); i++) await press('Load more')
  assert.equal(Math.max(...page.calls.map((p) => p.offset)), 1000)
  assert.equal(loadMore(), undefined)
  assert.equal(document.querySelector('[role=alert]'), null)
  assert.equal(marketsShown().length, 1040)
})

test('with sports hidden, nothing-matches only shows once the feed has ended', async () => {
  const local = deviceStorage()
  local.setItem(storageKey('sports'), 'true')
  const sports = numberedMarkets(sportsMarket, 40)
  const ordinary = numberedMarkets(plainMarket, 5)
  const page = browsePageFixture(
    {},
    ({ offset }) => (offset === 0 ? sports : ordinary),
    local
  )
  await page.mount()
  // The first page is all hidden markets, but more are coming.
  assert.deepEqual(marketsShown(), [])
  assert.ok(!document.body.textContent.includes('No markets match'))
  assert.ok(!document.body.textContent.includes('Clear search and filters'))
  await press('Load more')
  assert.deepEqual(marketsShown(), ids(ordinary))
  await leavePage()

  // A feed that ends with nothing to show does say so.
  const empty = browsePageFixture({}, () => sports.slice(0, 10), local)
  await empty.mount()
  assert.deepEqual(marketsShown(), [])
  assert.ok(document.body.textContent.includes('No markets match'))
})

test('with sports hidden, a retry in flight does not offer to clear the filters', async () => {
  const local = deviceStorage()
  local.setItem(storageKey('sports'), 'true')
  const sports = numberedMarkets(sportsMarket, 40)
  const ordinary = numberedMarkets(plainMarket, 5)
  const retry = deferred()
  let attempts = 0
  const page = browsePageFixture(
    {},
    ({ offset }) => {
      if (offset === 0) return sports
      if (++attempts === 1) throw Error('offline')
      return retry.promise
    },
    local
  )
  await page.mount()
  await press('Load more')
  // Nothing is shown and the next page failed: say so, and offer a retry.
  assert.ok(document.body.textContent.includes('Markets failed to load'))
  await press('Try again')
  // While the retry is loading, don't claim nothing matches, and don't offer
  // a reset that would undo Hide.
  assert.ok(!document.body.textContent.includes('No markets match'))
  assert.ok(!document.body.textContent.includes('Clear search and filters'))
  await act(async () => retry.resolve(ordinary))
  assert.deepEqual(marketsShown(), ids(ordinary))
  assert.equal(local.getItem(storageKey('sports')), 'true')
})

test('every screen opens on the list, and a chosen layout is kept', async () => {
  const local = deviceStorage()
  local.setItem('browse-v2-layout', JSON.stringify('cards'))
  // A choice from the previous layout key is ignored on every screen.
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
  await click(document.querySelector('[aria-label="Card view"]'))
  assert.equal(local.getItem('browse-v2-layout-v3'), JSON.stringify('cards'))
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

test('hydration restores both house settings without writing either', async () => {
  const local = deviceStorage()
  for (const account of settings) local.setItem(storageKey(account), 'true')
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
  const page = browsePageFixture({}, houseExamples, watched, undefined, {
    persistent: hook,
  })
  await page.mount()
  assert.equal(firstRenders[0], false)
  assert.deepEqual(marketsShown(), ordinaryIds)
  assert.deepEqual(writes, [])
})

test('the new search box sends the Classic search event once for each query typed, not for a restored or linked one', async () => {
  // React DOM is loaded here before the test window exists, so it sees
  // neither typing nor focus events: call the box's own handlers instead,
  // as React would.
  const box = () => {
    const input = document.querySelector('input[type="search"]')
    return { input, props: reactProps(input) }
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

test('Closing soon preserves closing-week and substitutes open for all', async () => {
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
        getIsNative: () => false,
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
      './reset-on-account-change': { forgetAccountData: noop },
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
