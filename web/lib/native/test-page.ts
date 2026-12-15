// Scaffolding for the node:test suites around the native app bridge. There is
// no browser in those suites, so this stands up the few page globals the
// bridge code touches (window, document, localStorage, sessionStorage), lets a
// test swap a module's imports for small stand-ins, and mounts components and
// hooks with the real React, so effects, state and context run when and as
// often as they do on the site.

import * as React from 'react'

type Listener = (event: unknown) => unknown

// An event target that also remembers what was installed on it, so a test can
// see the listeners and hand an event straight to them.
export class FakeTarget extends EventTarget {
  private installed = new Map<string, Set<EventListenerOrEventListenerObject>>()

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean
  ) {
    if (listener) {
      if (!this.installed.has(type)) this.installed.set(type, new Set())
      this.installed.get(type)?.add(listener)
    }
    super.addEventListener(type, listener, options)
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean
  ) {
    if (listener) this.installed.get(type)?.delete(listener)
    super.removeEventListener(type, listener, options)
  }

  listenerCount(type: string) {
    return this.installed.get(type)?.size ?? 0
  }

  // Calls the installed listeners with `event` as given. This is how a message
  // posted by another window arrives: the browser builds the event (trusted,
  // with the sender's origin and window) and calls the listeners; script
  // cannot build such an event, so a test cannot dispatch one.
  deliver(type: string, event: unknown) {
    for (const listener of this.installed.get(type) ?? []) {
      if (typeof listener === 'function') (listener as Listener)(event)
      else (listener.handleEvent as Listener)(event)
    }
  }
}

export type FakeStorage = Storage & { dump: () => Record<string, string> }

export const makeStorage = (initial: Record<string, string> = {}) => {
  const items = new Map(Object.entries(initial))
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, String(value)),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
    key: (index: number) => [...items.keys()][index] ?? null,
    get length() {
      return items.size
    },
    dump: () => Object.fromEntries(items),
  }
  return storage as FakeStorage
}

// What the app's WebView defines as window.ReactNativeWebView. `posts` is
// everything the page sent to the shell through it.
export const makeBridge = () => {
  const posts: { type: string; data: unknown }[] = []
  return {
    posts,
    bridge: {
      postMessage: (json: string) => void posts.push(JSON.parse(json)),
    },
  }
}

const PAGE_GLOBALS = [
  'window',
  'document',
  'localStorage',
  'sessionStorage',
] as const

const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  })

/**
 * Installs a page as the globals. `bridge` is window.ReactNativeWebView (leave
 * it out for a normal browser). `framed` makes the page a document inside
 * another page's frame. Returns the targets and a function that puts the
 * globals back.
 */
export const openPage = (
  opts: {
    bridge?: unknown
    framed?: boolean
    localStorage?: Record<string, string>
    sessionStorage?: Record<string, string>
    // Anything else the page has before the site's code runs.
    setUp?: (window: FakeTarget & Record<string, unknown>) => void
  } = {}
) => {
  const before = PAGE_GLOBALS.map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  )
  const window = new FakeTarget() as FakeTarget & Record<string, unknown>
  const document = new FakeTarget()
  const local = makeStorage(opts.localStorage)
  const session = makeStorage(opts.sessionStorage)
  window.self = window
  // In a frame, top is the outer page's window: a different object.
  window.top = opts.framed ? new FakeTarget() : window
  window.document = document
  window.localStorage = local
  window.sessionStorage = session
  if (opts.bridge !== undefined) window.ReactNativeWebView = opts.bridge
  // What react-dom reads from a page when it mounts a component that renders
  // no elements (see mountComponent).
  Object.assign(document, {
    nodeType: 9,
    defaultView: window,
    activeElement: null,
    body: null,
  })
  window.HTMLIFrameElement = class {}
  opts.setUp?.(window)

  setGlobal('window', window)
  setGlobal('document', document)
  setGlobal('localStorage', local)
  setGlobal('sessionStorage', session)

  const close = () => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete (globalThis as Record<string, unknown>)[name]
    }
  }
  return {
    window,
    document,
    localStorage: local,
    sessionStorage: session,
    close,
  }
}

const replaced = new Map<string, NodeModule | undefined>()

/** Makes `require(id)` return `exports` until restoreModules() is called. */
export const standIn = (modules: Record<string, Record<string, unknown>>) => {
  for (const [id, exports] of Object.entries(modules)) {
    const filename = require.resolve(id)
    if (!replaced.has(filename)) replaced.set(filename, require.cache[filename])
    require.cache[filename] = {
      id: filename,
      filename,
      loaded: true,
      exports,
    } as NodeModule
  }
}

/** Forgets loaded copies of `ids`, so the next import runs them afresh. */
export const reload = (...ids: string[]) => {
  for (const id of ids) delete require.cache[require.resolve(id)]
}

export const restoreModules = () => {
  for (const [filename, original] of replaced) {
    if (original) require.cache[filename] = original
    else delete require.cache[filename]
  }
  replaced.clear()
}

// React 19 keeps act on 'react'; the installed type package predates that.
const { act } = React as unknown as {
  act: (run: () => Promise<void>) => Promise<void>
}
;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

type Root = { render: (node: React.ReactNode) => void; unmount: () => void }
const mounted: Root[] = []

/**
 * Mounts `Component` on the open page with the real React and waits for its
 * effects, and for whatever they set off, to settle. `rerender` renders it
 * again, as a parent re-rendering would.
 *
 * The component must render no elements (null, context providers, components
 * that do the same). There is no DOM here, and for such a tree react-dom asks
 * nothing of its container beyond the few fields given below. If a React
 * upgrade starts asking for more, mounting throws and says what.
 */
export const mountComponent = async (Component: React.FunctionComponent) => {
  // Loaded here, once a page is open.
  const { createRoot } = (await import('react-dom/client')) as unknown as {
    createRoot: (container: unknown) => Root
  }
  const container = Object.assign(new FakeTarget(), {
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: document,
  })
  const root = createRoot(container)
  mounted.push(root)
  const render = () =>
    act(async () => root.render(React.createElement(Component)))
  await render()
  return { rerender: render }
}

/**
 * Runs something that changes a mounted component's state from outside it (a
 * message arriving, say) and waits for React to settle.
 */
export const settled = (run: () => void) => act(async () => run())

/** Unmounts everything mountComponent mounted, running the effects' cleanups. */
export const unmountAll = async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount())
}
