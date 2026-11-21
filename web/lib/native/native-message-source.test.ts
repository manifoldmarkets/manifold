// node:test suite for telling the app shell's messages from another window's. From web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/native/native-message-source.test.ts

import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'

import {
  hasNativeBridge,
  isFramedDocument,
  isMessageFromNativeShell,
  isShellPage,
  readNativeMessage,
} from './native-message-source'

// window.ReactNativeWebView as the shell's WebView defines it.
const bridge = { postMessage: () => undefined }

const pushToken = JSON.stringify({
  type: 'pushToken',
  data: { token: 'ExponentPushToken[abc]' },
})

// What react-native-webview's postMessage injects into the page, on the target
// each platform uses, as seen by a listener on that target.
const deliveredByShell = (target: EventTarget, data: string) => {
  let received: MessageEvent | undefined
  target.addEventListener('message', (e) => (received = e as MessageEvent))
  target.dispatchEvent(new MessageEvent('message', { data }))
  assert.ok(received)
  return received
}

// What the browser hands a 'message' listener when another window calls
// postMessage on this one. The browser, not the sender, fills these in.
const postedBy = (sender: { origin: string; window: unknown }, data: string) => ({
  isTrusted: true,
  origin: sender.origin,
  source: sender.window,
  data,
})

const frame = { origin: 'https://frame.example', window: { name: 'frame' } }
const sandboxedFrame = { origin: 'null', window: { name: 'sandboxed' } }
const sameSiteWindow = {
  origin: 'https://manifold.markets',
  window: { name: 'self' },
}
// Chrome reports a null source once the sending frame has been removed.
const removedFrame = { origin: 'https://frame.example', window: null }

describe('messages the shell delivers', () => {
  it('accepts the event iOS dispatches on window', () => {
    const event = deliveredByShell(new EventTarget(), pushToken)
    assert.equal(isMessageFromNativeShell(event, bridge), true)
    assert.deepEqual(readNativeMessage(event, bridge), {
      type: 'pushToken',
      data: { token: 'ExponentPushToken[abc]' },
    })
  })

  it('accepts the event Android and the sign-in hand-off dispatch on document', () => {
    const event = deliveredByShell(
      new EventTarget(),
      JSON.stringify({ type: 'nativeFbUser', data: { uid: 'u1' } })
    )
    assert.deepEqual(readNativeMessage(event, bridge), {
      type: 'nativeFbUser',
      data: { uid: 'u1' },
    })
  })

  it('accepts the fallback event for WebViews without the MessageEvent constructor', () => {
    // initMessageEvent(..., data.origin, data.lastEventId, data.source) with
    // none of the three set: empty origin, no source, still not trusted.
    const event = { isTrusted: false, origin: '', source: null, data: pushToken }
    assert.equal(isMessageFromNativeShell(event, bridge), true)
  })

  it('still accepts when the bridge object has lost its postMessage method', () => {
    const event = deliveredByShell(new EventTarget(), pushToken)
    assert.equal(isMessageFromNativeShell(event, {}), true)
  })

  it('passes a payload without data through with data undefined', () => {
    const event = deliveredByShell(
      new EventTarget(),
      JSON.stringify({ type: 'refreshQuests' })
    )
    assert.deepEqual(readNativeMessage(event, bridge), {
      type: 'refreshQuests',
      data: undefined,
    })
  })
})

describe('messages another window posts', () => {
  for (const [name, sender] of Object.entries({
    'an embedded frame': frame,
    'a sandboxed frame': sandboxedFrame,
    'a window on the same site': sameSiteWindow,
    'a frame that was removed after posting': removedFrame,
  })) {
    it(`ignores ${name} inside the app`, () => {
      const event = postedBy(sender, pushToken)
      assert.equal(isMessageFromNativeShell(event, bridge), false)
      assert.equal(readNativeMessage(event, bridge), null)
    })

    it(`ignores ${name} in a browser`, () => {
      const event = postedBy(sender, pushToken)
      assert.equal(isMessageFromNativeShell(event, undefined), false)
      assert.equal(readNativeMessage(event, undefined), null)
    })
  }

  it('ignores every message type, whatever the payload', () => {
    const types = [
      'iapReceipt',
      'iapError',
      'nativeFbUser',
      'pushNotificationPermissionStatus',
      'pushToken',
      'notification',
      'link',
      'location',
      'locationPermissionStatus',
      'hasReviewAction',
      'version',
      'refreshQuests',
    ]
    for (const type of types) {
      const data = JSON.stringify({ type, data: { url: '/home' } })
      assert.equal(readNativeMessage(postedBy(frame, data), bridge), null)
    }
  })

  it('is decided by each field on its own', () => {
    const shell = { isTrusted: false, origin: '', source: null }
    assert.equal(isMessageFromNativeShell(shell, bridge), true)
    assert.equal(
      isMessageFromNativeShell({ ...shell, isTrusted: true }, bridge),
      false
    )
    assert.equal(
      isMessageFromNativeShell({ ...shell, origin: 'null' }, bridge),
      false
    )
    assert.equal(
      isMessageFromNativeShell({ ...shell, source: frame.window }, bridge),
      false
    )
  })
})

describe('outside the app', () => {
  it('accepts nothing when the page has no bridge object', () => {
    const event = deliveredByShell(new EventTarget(), pushToken)
    for (const noBridge of [undefined, null, false, 0, '']) {
      assert.equal(isMessageFromNativeShell(event, noBridge), false)
      assert.equal(readNativeMessage(event, noBridge), null)
    }
  })
})

describe('payloads that are not a shell message', () => {
  const shell = { isTrusted: false, origin: '', source: null }

  it('returns null instead of throwing', () => {
    for (const data of ['', 'not json', 'null', '42', '"text"', '{']) {
      assert.equal(readNativeMessage({ ...shell, data }, bridge), null)
    }
    for (const data of [undefined, null, 42, { type: 'pushToken' }]) {
      assert.equal(readNativeMessage({ ...shell, data }, bridge), null)
    }
  })
})

describe('which page this is', () => {
  // A window is its own top unless it sits in a frame.
  const topLevel = (extra: Record<string, unknown> = {}) => {
    const win: Record<string, unknown> = { ...extra }
    win.self = win
    win.top = win
    return win as { self: unknown; top: unknown; ReactNativeWebView?: unknown }
  }
  const framed = (extra: Record<string, unknown> = {}) => {
    const win = topLevel(extra)
    win.top = { name: 'the page around the frame' }
    return win
  }

  it('knows a framed document from a top-level one', () => {
    assert.equal(isFramedDocument(topLevel()), false)
    assert.equal(isFramedDocument(framed()), true)
  })

  it('treats a window whose top cannot be read as framed', () => {
    const win = {
      self: {},
      get top(): unknown {
        throw new Error('blocked')
      },
    }
    assert.equal(isFramedDocument(win), true)
  })

  it('sees the bridge object, with or without its postMessage method', () => {
    assert.equal(hasNativeBridge(topLevel()), false)
    assert.equal(hasNativeBridge(topLevel({ ReactNativeWebView: bridge })), true)
    assert.equal(hasNativeBridge(topLevel({ ReactNativeWebView: {} })), true)
    assert.equal(hasNativeBridge(topLevel({ ReactNativeWebView: null })), false)
  })

  it('counts only the top-level page with the bridge as the page the shell loaded', () => {
    assert.equal(isShellPage(topLevel({ ReactNativeWebView: bridge })), true)
    // A normal browser.
    assert.equal(isShellPage(topLevel()), false)
    // An embed viewed in the Android app, where frames get the bridge too.
    assert.equal(isShellPage(framed({ ReactNativeWebView: bridge })), false)
    // An embed anywhere else.
    assert.equal(isShellPage(framed()), false)
  })
})
