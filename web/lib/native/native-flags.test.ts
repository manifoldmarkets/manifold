// node:test suite for "is this the app?" (getIsNative, getNativePlatform), for
// what the page sends to the app shell (postMessageToNative), and for a caller
// that chooses between the app's way and the web's by them (firebaseLogin). Run
// against a stand-in page (see test-page.ts) with the real is-native.ts,
// post-message.ts and firebase/users.ts. In CI it runs through
// native-flags.test.cjs (root `yarn test:web-native`). By itself, from web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/native/native-flags.test.ts

import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'

import {
  makeBridge,
  openPage,
  reload,
  restoreModules,
  standIn,
} from './test-page'

// Reloaded for every page: local.ts picks up localStorage when it loads.
const MODULES = [
  'web/lib/util/local',
  'web/lib/native/is-native',
  'web/lib/native/post-message',
  'web/lib/firebase/users',
]

// The flags as a visit to any address with ?nativePlatform=ios used to leave
// them, and as the app's WebView writes them on every page load.
const FLAGGED = { 'is-native': 'true', 'native-platform': 'ios' }

let closePage: (() => void) | undefined

const load = async (page: Parameters<typeof openPage>[0]) => {
  const opened = openPage(page)
  closePage = opened.close
  // Every sign-in window the page opened.
  const popups: unknown[][] = []
  standIn({
    'web/lib/api/api': { api: async () => ({}) },
    // What firebase/users.ts reaches outside the page for.
    'firebase/auth': {
      GoogleAuthProvider: class {},
      OAuthProvider: class {
        addScope() {}
      },
      signInWithPopup: async (...args: unknown[]) => {
        popups.push(args)
        return { user: { uid: 'signed-in-on-the-web' } }
      },
    },
    'web/lib/firebase/auth': {
      getFirebaseAuth: () => ({ currentUser: null }),
    },
    'web/lib/native/native-messages': { nativeSignOut: () => undefined },
    'web/lib/supabase/notifications': { clearPushToken: async () => undefined },
  })
  reload(...MODULES)
  const isNative = (await import('web/lib/native/is-native')) as {
    getIsNative: () => boolean
    getNativePlatform: () => { isNative: boolean; platform?: string | null }
  }
  const { postMessageToNative } = (await import(
    'web/lib/native/post-message'
  )) as { postMessageToNative: (type: string, data: unknown) => boolean }
  const { firebaseLogin, loginWithApple } = await import(
    'web/lib/firebase/users'
  )
  return {
    ...opened,
    ...isNative,
    postMessageToNative,
    firebaseLogin,
    loginWithApple,
    popups,
  }
}

// window.ReactNativeWebView in a browser whose page has an element with that
// name (an image in a post, say): the element, not anything the app defined.
const elementWithTheBridgesName = (window: Record<string, unknown>) => {
  class Node {}
  window.Node = Node
  window.ReactNativeWebView = Object.assign(new Node(), { nodeType: 1 })
}

afterEach(() => {
  restoreModules()
  reload(...MODULES)
  closePage?.()
  closePage = undefined
})

describe('getIsNative', () => {
  it('is true in the app: flags stored and the bridge object present', async () => {
    const { getIsNative, getNativePlatform } = await load({
      ...makeBridge(),
      localStorage: FLAGGED,
    })
    assert.equal(getIsNative(), true)
    assert.deepEqual(getNativePlatform(), { isNative: true, platform: 'ios' })
  })

  it('is false, with no platform, in a browser left with the flags by a ?nativePlatform= link', async () => {
    const { getIsNative, getNativePlatform } = await load({
      localStorage: FLAGGED,
    })
    assert.equal(getIsNative(), false)
    // Nothing of the stale flags gets out: callers that ask only for the
    // platform (the messages page does) must not see 'ios' here either.
    assert.deepEqual(getNativePlatform(), { isNative: false, platform: '' })
  })

  it('is false, with no platform, in a browser whose flags sit in sessionStorage only', async () => {
    const { getIsNative, getNativePlatform } = await load({
      sessionStorage: FLAGGED,
    })
    assert.equal(getIsNative(), false)
    assert.deepEqual(getNativePlatform(), { isNative: false, platform: '' })
  })

  it('is false, with no platform, in an embed inside the app', async () => {
    // A frame in the Android app: it shares the top page's stored flags and is
    // given the bridge object, but the shell does not hear it.
    const { getIsNative, getNativePlatform } = await load({
      ...makeBridge(),
      framed: true,
      localStorage: FLAGGED,
      sessionStorage: FLAGGED,
    })
    assert.equal(getIsNative(), false)
    assert.deepEqual(getNativePlatform(), { isNative: false, platform: '' })
  })

  it('is false, with no platform, in a browser whose page has an element named like the bridge', async () => {
    const { window, getIsNative, getNativePlatform } = await load({
      setUp: elementWithTheBridgesName,
      localStorage: FLAGGED,
    })
    assert.ok(window.ReactNativeWebView)
    assert.equal(getIsNative(), false)
    assert.deepEqual(getNativePlatform(), { isNative: false, platform: '' })
  })

  it('is false in an ordinary browser', async () => {
    const { getIsNative } = await load({})
    assert.equal(getIsNative(), false)
  })

  it('is false where the bridge object exists but no flag was stored', async () => {
    const { getIsNative } = await load(makeBridge())
    assert.equal(getIsNative(), false)
  })

  it('stays true when the bridge object has lost its postMessage method', async () => {
    const { getIsNative } = await load({ bridge: {}, localStorage: FLAGGED })
    assert.equal(getIsNative(), true)
  })
})

describe('postMessageToNative', () => {
  it('reaches the shell from the page the shell loaded', async () => {
    const { posts, bridge } = makeBridge()
    const { postMessageToNative } = await load({
      bridge,
      localStorage: FLAGGED,
    })
    assert.equal(postMessageToNative('versionRequested', {}), true)
    assert.equal(
      postMessageToNative('share', { url: 'https://manifold.markets/a/b' }),
      true
    )
    assert.deepEqual(posts, [
      { type: 'versionRequested', data: {} },
      { type: 'share', data: { url: 'https://manifold.markets/a/b' } },
    ])
  })

  it('sends nothing from a copy of the site inside a frame', async () => {
    // An embed viewed in the Android app: same stored flags, and the frame is
    // given the bridge object too.
    const { posts, bridge } = makeBridge()
    const { postMessageToNative } = await load({
      bridge,
      framed: true,
      localStorage: FLAGGED,
    })
    for (const type of [
      'startedListening',
      'versionRequested',
      'loginClicked',
      'signOut',
      'tryToGetPushTokenWithoutPrompt',
      'promptEnablePushNotifications',
      'hasReviewActionRequested',
      'locationRequested',
      'theme',
      'log',
    ]) {
      assert.equal(postMessageToNative(type, {}), false, type)
    }
    assert.deepEqual(posts, [])
  })

  it('sends nothing without the stored flag', async () => {
    const { posts, bridge } = makeBridge()
    const { postMessageToNative } = await load({ bridge })
    assert.equal(postMessageToNative('versionRequested', {}), false)
    assert.deepEqual(posts, [])
  })

  it('does not call postMessage on page content named like the bridge', async () => {
    // A frame called ReactNativeWebView: window.ReactNativeWebView is then
    // that frame's window, which has a postMessage of its own.
    const calls: unknown[][] = []
    const { postMessageToNative } = await load({
      setUp: (window) => {
        const frame: Record<string, unknown> = {
          postMessage: (...args: unknown[]) => void calls.push(args),
        }
        frame.window = frame
        window.ReactNativeWebView = frame
      },
      localStorage: FLAGGED,
    })
    assert.equal(postMessageToNative('loginClicked', {}), false)
    assert.deepEqual(calls, [])
  })

  it('does not throw in a browser, flagged or not, and says nothing was sent', async () => {
    for (const localStorage of [FLAGGED, {}]) {
      const { postMessageToNative } = await load({ localStorage })
      assert.equal(postMessageToNative('loginClicked', {}), false)
      closePage?.()
    }
  })

  it('does not throw when the bridge object has no postMessage method, and says nothing was sent', async () => {
    const { postMessageToNative } = await load({
      bridge: {},
      localStorage: FLAGGED,
    })
    assert.equal(postMessageToNative('versionRequested', {}), false)
  })
})

describe('the sign-in buttons', () => {
  it('hands sign-in to the shell on the page the shell loaded', async () => {
    const { posts, bridge } = makeBridge()
    const { firebaseLogin, popups } = await load({
      bridge,
      localStorage: FLAGGED,
    })
    await firebaseLogin()
    assert.deepEqual(posts, [{ type: 'loginClicked', data: {} }])
    assert.deepEqual(popups, [])
  })

  it('opens the web sign-in in a browser left with the app’s flags', async () => {
    const { firebaseLogin, popups } = await load({ localStorage: FLAGGED })
    await firebaseLogin()
    assert.equal(popups.length, 1)
  })

  it('ignores both buttons in a same-origin app frame', async () => {
    // With no user the app shows its own sign-in screen, not the page, so
    // this press comes only while the shell's hand-off is on its way, and
    // that signs the user in. No window is opened (it would leave the app
    // and could not come back), nothing is asked of the page around the
    // frame, and the shell receives nothing.
    const top = makeBridge()
    const { window, firebaseLogin, loginWithApple, popups } = await load({
      framed: true,
      localStorage: FLAGGED,
      // The page around the frame is the page the app's shell loaded.
      setUp: (window) => {
        const around = window.top as Record<string, unknown>
        around.self = around
        around.top = around
        around.ReactNativeWebView = top.bridge
      },
    })
    // Every event the frame dispatches on the page around it, of any kind.
    const dispatched: string[] = []
    const around = window.top as EventTarget
    around.dispatchEvent = (event) => {
      dispatched.push(event.type)
      return true
    }
    await firebaseLogin()
    await loginWithApple()
    assert.deepEqual(popups, [])
    assert.deepEqual(dispatched, [])
    assert.deepEqual(top.posts, [])
  })

  const inaccessibleTop = (window: Record<string, unknown>) => {
    window.top = new Proxy(
      {},
      {
        get: () => {
          throw new Error('blocked')
        },
      }
    )
  }

  it('ignores both buttons in a cross-origin Android app frame', async () => {
    const { posts, bridge } = makeBridge()
    const { firebaseLogin, loginWithApple, popups } = await load({
      bridge,
      framed: true,
      setUp: inaccessibleTop,
    })
    await firebaseLogin()
    await loginWithApple()
    assert.deepEqual(popups, [])
    assert.deepEqual(posts, [])
  })

  it('opens both popups in a browser frame', async () => {
    for (const setUp of [undefined, inaccessibleTop]) {
      const { firebaseLogin, loginWithApple, popups } = await load({
        framed: true,
        localStorage: FLAGGED,
        setUp: (window) => {
          elementWithTheBridgesName(window)
          setUp?.(window)
        },
      })
      await firebaseLogin()
      assert.equal(popups.length, 1)
      await loginWithApple()
      assert.equal(popups.length, 2)
      closePage?.()
    }
  })

  it('opens the web sign-in in a browser whose page has an element named like the bridge', async () => {
    const { firebaseLogin, popups } = await load({
      setUp: elementWithTheBridgesName,
      localStorage: FLAGGED,
    })
    await firebaseLogin()
    assert.equal(popups.length, 1)
  })
})
