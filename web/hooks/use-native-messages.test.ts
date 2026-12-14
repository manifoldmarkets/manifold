// node:test suite for the listeners useNativeMessages really installs: which
// targets it listens on, and which events get through to the caller. The hook
// runs in a component mounted with the real React, against a stand-in window
// and document (see lib/native/test-page.ts). In CI it runs through
// use-native-messages.test.cjs (root `yarn test:web-native`). By itself, from web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test hooks/use-native-messages.test.ts

import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'

import {
  makeBridge,
  mountComponent,
  openPage,
  reload,
  unmountAll,
} from 'web/lib/native/test-page'

const HOOK = 'web/hooks/use-native-messages'

type Received = [type: string, data: unknown]
let closePage: (() => void) | undefined

// Opens a page, mounts a component that uses the hook, and returns what the
// hook installed and saw.
const mount = async (
  page: Parameters<typeof openPage>[0],
  types = ['version', 'pushToken', 'nativeFbUser']
) => {
  const opened = openPage(page)
  closePage = opened.close
  reload(HOOK)
  const { useNativeMessages } = (await import(HOOK)) as {
    useNativeMessages: (
      types: string[],
      onMessage: (type: string, data: unknown) => void
    ) => void
  }
  const received: Received[] = []
  const Listener = () => {
    useNativeMessages(types, (type, data) => received.push([type, data]))
    return null
  }
  const { rerender } = await mountComponent(Listener)
  return { ...opened, received, rerender }
}

afterEach(async () => {
  await unmountAll()
  reload(HOOK)
  closePage?.()
  closePage = undefined
})

const json = (type: string, data: unknown = {}) =>
  JSON.stringify({ type, data })
const version = json('version', { version: '2.1.0' })

// What the browser hands a listener when another window calls postMessage on
// this one. The browser, not the sender, fills in these fields.
const posted = (origin: string, source: unknown, data: string) => ({
  type: 'message',
  isTrusted: true,
  origin,
  source,
  data,
})

describe('in the app', () => {
  it('listens on window and on document, once each', async () => {
    const { window, document } = await mount(makeBridge())
    assert.equal(window.listenerCount('message'), 1)
    assert.equal(document.listenerCount('message'), 1)
  })

  it('keeps to one listener on each, however often the page renders again', async () => {
    const { window, document, received, rerender } = await mount(makeBridge())
    await rerender()
    await rerender()
    assert.equal(window.listenerCount('message'), 1)
    assert.equal(document.listenerCount('message'), 1)
    window.dispatchEvent(new MessageEvent('message', { data: version }))
    assert.deepEqual(received, [['version', { version: '2.1.0' }]])
  })

  it('acts on the event iOS dispatches on window', async () => {
    const { window, received } = await mount(makeBridge())
    window.dispatchEvent(new MessageEvent('message', { data: version }))
    assert.deepEqual(received, [['version', { version: '2.1.0' }]])
  })

  it('acts on the event Android and the sign-in hand-off dispatch on document', async () => {
    const { document, received } = await mount(makeBridge())
    document.dispatchEvent(
      new MessageEvent('message', { data: json('nativeFbUser', { uid: 'u1' }) })
    )
    assert.deepEqual(received, [['nativeFbUser', { uid: 'u1' }]])
  })

  it('ignores what a frame on another site posts', async () => {
    const { window, received } = await mount(makeBridge())
    const frame = { name: 'frame' }
    window.deliver(
      'message',
      posted('https://frame.example', frame, json('pushToken', { token: 't' }))
    )
    window.deliver('message', posted('https://frame.example', frame, version))
    assert.deepEqual(received, [])
  })

  it('ignores what a sandboxed frame, a same-site window or a removed frame posts', async () => {
    const { window, received } = await mount(makeBridge())
    window.deliver('message', posted('null', { name: 'sandboxed' }, version))
    window.deliver(
      'message',
      posted('https://manifold.markets', { name: 'popup' }, version)
    )
    window.deliver('message', posted('https://frame.example', null, version))
    assert.deepEqual(received, [])
  })

  it('ignores a message this page posted to itself', async () => {
    const { window, received } = await mount(makeBridge())
    window.deliver(
      'message',
      posted('https://manifold.markets', window, version)
    )
    assert.deepEqual(received, [])
  })

  it('cannot tell the shell from same-origin script that dispatches the same event', async () => {
    // Recorded as a known limit, not a guarantee: a same-origin frame or popup
    // that can reach this window does exactly what the shell's injected script
    // does, and nothing on the event differs. See native-message-source.ts.
    const { window, received } = await mount(makeBridge())
    const sameOriginFrameScript = () =>
      window.dispatchEvent(new MessageEvent('message', { data: version }))
    sameOriginFrameScript()
    assert.deepEqual(received, [['version', { version: '2.1.0' }]])
  })

  it('passes on only the message types the caller asked for', async () => {
    const { window, received } = await mount(makeBridge(), ['pushToken'])
    window.dispatchEvent(new MessageEvent('message', { data: version }))
    window.dispatchEvent(
      new MessageEvent('message', { data: json('pushToken', { token: 't' }) })
    )
    assert.deepEqual(received, [['pushToken', { token: 't' }]])
  })

  it('drops payloads that are not a shell message without throwing', async () => {
    const { window, document, received } = await mount(makeBridge())
    for (const data of ['', 'not json', 'null', '42', '{']) {
      window.dispatchEvent(new MessageEvent('message', { data }))
      document.dispatchEvent(new MessageEvent('message', { data }))
    }
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'version' } })
    )
    assert.deepEqual(received, [])
  })

  it('takes both listeners off again when it is unmounted', async () => {
    const { window, document, received } = await mount(makeBridge())
    await unmountAll()
    assert.equal(window.listenerCount('message'), 0)
    assert.equal(document.listenerCount('message'), 0)
    window.dispatchEvent(new MessageEvent('message', { data: version }))
    document.dispatchEvent(new MessageEvent('message', { data: version }))
    assert.deepEqual(received, [])
  })

  it('still acts when the bridge object has lost its postMessage method', async () => {
    const { document, received } = await mount({ bridge: {} })
    document.dispatchEvent(new MessageEvent('message', { data: version }))
    assert.deepEqual(received, [['version', { version: '2.1.0' }]])
  })
})

describe('in a normal browser (no bridge object)', () => {
  it('acts on nothing, whatever arrives and however it is built', async () => {
    const { window, document, received } = await mount({})
    window.dispatchEvent(new MessageEvent('message', { data: version }))
    document.dispatchEvent(new MessageEvent('message', { data: version }))
    window.deliver(
      'message',
      posted('https://frame.example', { name: 'frame' }, version)
    )
    assert.deepEqual(received, [])
  })
})

describe('in a normal browser whose page content carries the bridge’s name', () => {
  // window.ReactNativeWebView is then whatever the browser finds under that
  // name in the page: an element, several, or a frame's window.
  const element = (window: Record<string, unknown>) => {
    class Node {}
    window.Node = Node
    window.ReactNativeWebView = new Node()
  }
  const collection = (window: Record<string, unknown>) => {
    window.ReactNativeWebView = {
      length: 2,
      item: () => null,
      namedItem: () => null,
    }
  }
  const frameWindow = (window: Record<string, unknown>) => {
    const frame: Record<string, unknown> = { postMessage: () => undefined }
    frame.window = frame
    window.ReactNativeWebView = frame
  }

  for (const [what, setUp] of [
    ['an element', element],
    ['several elements', collection],
    ['a frame', frameWindow],
  ] as const) {
    it(`acts on nothing when the name belongs to ${what}`, async () => {
      const { window, document, received } = await mount({ setUp })
      assert.ok(window.ReactNativeWebView)
      window.dispatchEvent(new MessageEvent('message', { data: version }))
      document.dispatchEvent(new MessageEvent('message', { data: version }))
      assert.deepEqual(received, [])
    })
  }
})

describe('in a copy of the site inside a frame', () => {
  it('installs no listener, even where the frame has the bridge object', async () => {
    // Android gives the bridge object to every frame inside the app.
    const { window, document, received } = await mount({
      ...makeBridge(),
      framed: true,
    })
    assert.equal(window.listenerCount('message'), 0)
    assert.equal(document.listenerCount('message'), 0)
    window.dispatchEvent(new MessageEvent('message', { data: version }))
    document.dispatchEvent(new MessageEvent('message', { data: version }))
    assert.deepEqual(received, [])
  })
})
