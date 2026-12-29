// Back and Forward return to where the reader was, and nothing else scrolls.
// A made-up page that can grow, and a router that does what Next's does. From web/:
//   node -r ./test-register.cjs --test hooks/use-back-keeps-place.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

// Missing from the installed Node types.
const { timers } = mock as any

const VIEW = 800
const makeScroller = () => {
  let top = 0
  return {
    scrollHeight: 5000,
    get scrollTop() {
      return top
    },
    set scrollTop(to: number) {
      top = Math.max(0, Math.min(to, this.scrollHeight - VIEW))
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }
}

let page: ReturnType<typeof openPage>
let listeners: Record<string, ((...args: any[]) => void)[]>
let router: any
// Where the browser is in its history. Back moves it before the page changes.
let entry: { key: string; url: string }
// What scrolls.
let scroller: ReturnType<typeof makeScroller>
// On iPhones, the box the page scrolls in.
let box: ReturnType<typeof makeScroller> | null
let frames: Map<number, () => void>

const emit = (type: string, ...args: any[]) =>
  [...(listeners[type] ?? [])].forEach((listener) => listener(...args))

const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true })
const { navigator } = globalThis as any

beforeEach(() => {
  timers.enable({ apis: ['Date', 'setTimeout'] })
  frames = new Map()
  scroller = makeScroller()
  box = null
  entry = list
  page = openPage({
    setUp: (window) => {
      window.scrollY = 0
      Object.defineProperties(window, {
        history: { get: () => ({ state: { key: entry.key } }) },
        location: { get: () => new URL(entry.url, 'https://manifold.markets') },
      })
      Object.defineProperties(window.document, {
        scrollingElement: { get: () => scroller },
        querySelector: { value: () => box },
      })
    },
  })
  let id = 0
  setGlobal('requestAnimationFrame', (run: () => void) => {
    frames.set(++id, run)
    return id
  })
  setGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  listeners = {}
  router = {
    asPath: entry.url,
    events: {
      on: (type: string, run: () => void) =>
        (listeners[type] = [...(listeners[type] ?? []), run]),
      off: (type: string, run: () => void) =>
        (listeners[type] = listeners[type].filter((other) => other !== run)),
    },
  }
  standIn({
    'next/router': {
      __esModule: true,
      default: router,
      useRouter: () => ({ events: router.events, asPath: router.asPath }),
    },
    'web/hooks/use-is-mobile': { useIsMobile: () => true },
  })
  reload('web/lib/util/local', 'web/hooks/use-back-keeps-place')
  reload('web/hooks/use-mobile-scroll-restoration')
})

afterEach(async () => {
  await unmountAll()
  assert.equal(frames.size, 0)
  page.close()
  restoreModules()
  timers.reset()
  setGlobal('navigator', navigator)
})

const mount = async () => {
  const { useBackKeepsPlace } = await import('./use-back-keeps-place')
  const { useMobileScrollRestoration } = await import(
    './use-mobile-scroll-restoration'
  )
  const { rerender } = await mountComponent(() => {
    useBackKeepsPlace()
    useMobileScrollRestoration()
    return null
  })
  // Next renders the page before it says the change is complete.
  render = rerender
}
let render: () => Promise<void>

const save = (key: string, value: unknown) =>
  page.sessionStorage.setItem(`__next_scroll_${key}`, JSON.stringify(value))

const screen = () => box ?? scroller

// Opens a page of the given height, scrolled as Next leaves it.
const open = async (
  to: typeof entry,
  { height = 5000, shallow = false, nextGoesTo = 0 } = {}
) => {
  emit('routeChangeStart', to.url, { shallow })
  entry = to
  router.asPath = to.url
  if (!shallow) {
    screen().scrollHeight = height
    if (!box) screen().scrollTop = nextGoesTo
  }
  await render()
  emit('routeChangeComplete', to.url, { shallow })
}
const list = { key: 'list', url: '/browse?q=what now' }
const market = { key: 'market', url: '/someone/market' }

// Back to the list, which starts as a loading screen one and a bit screens high.
const goBack = async (to = list, height = 900) => {
  entry = to
  await open(to, { height, nextGoesTo: 1200 })
}

const frame = (ms = 16) => {
  timers.tick(ms)
  const due = [...frames.values()]
  frames.clear()
  due.forEach((run) => run())
}
const grow = (height: number) => {
  screen().scrollHeight = height
  frame()
}
const does = (type: string, fields = {}) =>
  page.window.dispatchEvent(Object.assign(new Event(type), fields))

test('Back waits until the page is tall enough, then leaves it alone', async () => {
  await mount()
  await open(market)
  save('list', { x: 0, y: 1200 })
  await goBack()
  frame()
  assert.equal(scroller.scrollTop, 100)
  grow(1500)
  assert.equal(scroller.scrollTop, 700)
  grow(5000)
  assert.equal(scroller.scrollTop, 1200)
  assert.equal(frames.size, 0)
})

test('it stops as soon as the reader does something', async () => {
  await mount()
  save('list', { x: 0, y: 1200 })
  for (const action of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    await open(market)
    await goBack()
    does(action, action === 'wheel' ? { deltaX: 0, deltaY: 40 } : {})
    grow(5000)
    assert.equal(scroller.scrollTop, 100, action)
  }
  // Not for the end of the sideways swipe that went back.
  await open(market)
  await goBack()
  does('wheel', { deltaX: -30, deltaY: 2 })
  grow(5000)
  assert.equal(scroller.scrollTop, 1200)
})

test('it stops when something else scrolls the page, and after a few seconds', async () => {
  await mount()
  await open(market)
  save('list', { x: 0, y: 1200 })
  await goBack()
  frame()
  scroller.scrollTop = 40
  frame()
  grow(5000)
  assert.equal(scroller.scrollTop, 40)

  await open(market)
  await goBack()
  frame(6000)
  grow(5000)
  assert.equal(scroller.scrollTop, 100)
})

test('a link, a redirect and a change of address leave the page alone', async () => {
  await mount()
  // Places are saved for every one of them.
  for (const key of ['list', 'market', 'other']) save(key, { x: 0, y: 1200 })
  await open(market)
  assert.equal(scroller.scrollTop, 0)
  await open({ key: 'market', url: '/redirected' })
  await open(
    { key: 'market', url: '/redirected?tab=trades' },
    { shallow: true }
  )
  assert.equal(scroller.scrollTop, 0)

  // The page asks for its own data again, or takes the reader to its top.
  await open({ key: 'market', url: '/redirected?tab=trades' })
  assert.equal(scroller.scrollTop, 0)

  // Back to the same page without its #hash, then a new filter, then a link.
  entry = { key: 'list', url: '/redirected' }
  emit('hashChangeStart', '/redirected', { shallow: false })
  await open({ key: 'list', url: '/redirected?tab=bets' }, { shallow: true })
  await open({ key: 'other', url: '/other' })
  assert.equal(scroller.scrollTop, 0)
  assert.equal(frames.size, 0)
})

test('only a new page ends the wait, not the page changing its own address', async () => {
  await mount()
  save('list', { x: 0, y: 1200 })
  await open(market)
  await goBack()
  await open({ key: 'list', url: '/browse?fy=1' }, { shallow: true })
  grow(5000)
  assert.equal(scroller.scrollTop, 1200)

  for (const leave of [
    () => open({ key: 'list', url: '/redirected' }, { height: 900 }),
    () => open({ key: 'next', url: '/linked' }, { height: 900 }),
  ]) {
    await open(market)
    await goBack()
    await leave()
    grow(5000)
    assert.equal(scroller.scrollTop, 0)
  }
})

test('nothing happens if no place is saved, or in a form we do not know', async () => {
  await mount()
  await open(market)
  await goBack()
  assert.equal(frames.size, 0)
  for (const saved of [null, {}, 1200, { y: '1200' }, { y: null }, { y: 0 }]) {
    save('list', saved)
    await open(market)
    await goBack()
    assert.equal(frames.size, 0, JSON.stringify(saved))
  }
  page.sessionStorage.setItem('__next_scroll_list', '{')
  await open(market)
  await goBack()
  assert.equal(frames.size, 0)
})

test('Back to a comment link still goes to the comment', async () => {
  await mount()
  const comment = { key: 'comment', url: '/someone/market#c1' }
  save('comment', { x: 0, y: 1200 })
  await open(list)
  await goBack(comment)
  assert.equal(frames.size, 0)
})

test('Back within one page, while it still waits', async () => {
  await mount()
  const tab = { key: 'tab', url: '/browse?tab=new' }
  save('list', { x: 0, y: 1200 })
  save('tab', { x: 0, y: 300 })
  await open(market)
  await goBack()
  entry = tab
  await open(tab, { shallow: true })
  grow(5000)
  assert.equal(scroller.scrollTop, 300)
})

test('on an iPhone the box scrolls, and only Back waits', async () => {
  setGlobal('navigator', { userAgent: 'iPhone' })
  box = makeScroller()
  await mount()
  box.scrollTop = 1200
  // As after turning the phone: a place saved for the window too.
  save('list', { x: 0, y: 700 })
  await open(market)
  assert.equal(box.scrollTop, 0)
  box.scrollTop = 1600

  await goBack()
  await open({ key: 'list', url: '/browse?fy=1' }, { shallow: true })
  assert.equal(box.scrollTop, 100)
  grow(5000)
  assert.equal(box.scrollTop, 1200)

  // A link and a tab go to the last place too, but wait only a moment.
  await open({ ...market, key: 'again' }, { height: 900 })
  assert.equal(box.scrollTop, 100)
  frame(200)
  grow(5000)
  assert.equal(box.scrollTop, 100)
  box.scrollTop = 1600
  await open(list)
  await open({ ...market, key: 'again' }, { height: 900 })
  assert.equal(box.scrollTop, 100)
  grow(5000)
  assert.equal(box.scrollTop, 1600)
  await open({ key: 'again', url: '/someone/market?play=1' }, { shallow: true })
  assert.equal(box.scrollTop, 0)
  // A refresh leaves the reader where they are.
  box.scrollTop = 500
  await open({ key: 'again', url: '/someone/market?play=1' })
  assert.equal(box.scrollTop, 500)
  assert.equal(scroller.scrollTop, 0)
})
