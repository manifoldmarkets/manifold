// node:test suite for NativeMessageProvider: when a page counts as the app, what
// it tells the app shell, and which of the shell's messages it acts on. The
// provider is called directly against a stand-in page (lib/native/test-page.ts)
// with the real hook, flag and post modules underneath it; only what reaches
// outside (router, user, API, Firebase, analytics) is replaced. From web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test components/native-message-provider.test.ts

import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'

import {
  makeBridge,
  makeReact,
  openPage,
  reload,
  restoreModules,
  standIn,
} from 'web/lib/native/test-page'

const PROVIDER = 'web/components/native-message-provider'
// Real modules, loaded afresh for every page.
const REAL = [
  PROVIDER,
  'web/hooks/use-native-messages',
  'web/lib/util/local',
  'web/lib/native/is-native',
  'web/lib/native/post-message',
  'web/lib/native/store-review-request',
]

// As a visit to any address with ?nativePlatform=ios used to leave a browser.
const STALE_FLAGS = {
  'is-native': 'true',
  'native-platform': 'ios',
  'is-native-v2': 'true',
  'native-platform-v2': '"ios"',
}

type ContextValue = {
  isNative: boolean
  platform: string
  version: string
  isIOS: boolean
}

let closePage: (() => void) | undefined

const mount = async (
  page: Parameters<typeof openPage>[0],
  opts: {
    query?: Record<string, unknown>
    privateUser?: Record<string, unknown> | null
  } = {}
) => {
  const opened = openPage(page)
  closePage = opened.close
  const { query = {}, privateUser = { id: 'user-1' } } = opts
  const apiCalls: unknown[][] = []
  const tracked: unknown[][] = []
  const pushTokens: string[] = []
  const signedIn: unknown[] = []
  const { react } = makeReact()

  standIn({
    react,
    'next/router': {
      useRouter: () => ({ query, asPath: '/home', push: async () => true }),
    },
    'client-common/hooks/use-event': { useEvent: (fn: unknown) => fn },
    'common/firebase-auth': {
      setFirebaseUserViaJson: async (user: unknown) => void signedIn.push(user),
    },
    'common/notification': { getSourceUrl: () => '/home' },
    'web/hooks/use-native-quest-sync': { useNativeQuestSync: () => undefined },
    // Reads and writes the page's localStorage as JSON, like the real hook.
    'web/hooks/use-persistent-local-state': {
      usePersistentLocalState: (initial: unknown, key: string) => {
        const raw = opened.localStorage.getItem(key)
        return [
          raw === null ? initial : JSON.parse(raw),
          (next: unknown) =>
            opened.localStorage.setItem(key, JSON.stringify(next)),
        ]
      },
    },
    'web/hooks/use-user': { usePrivateUser: () => privateUser },
    'web/lib/api/api': {
      api: async (...args: unknown[]) => void apiCalls.push(args),
    },
    'web/lib/firebase/init': { app: {} },
    'web/lib/firebase/users': { auth: { currentUser: null } },
    'web/lib/service/analytics': {
      track: (...args: unknown[]) => void tracked.push(args),
    },
    'web/lib/supabase/notifications': {
      handlePushNotificationPermissionStatus: async () => undefined,
      setPushToken: async (token: string) => void pushTokens.push(token),
    },
  })
  reload(...REAL)

  const { NativeMessageProvider } = (await import(PROVIDER)) as {
    NativeMessageProvider: (props: { children: null }) => {
      props: { value: ContextValue }
    }
  }
  // One call is one render; call again to see what a later render reports.
  const render = () => NativeMessageProvider({ children: null }).props.value
  const reviewRequests = (await import(
    'web/lib/native/store-review-request'
  )) as { noteReviewRequested: (reason: string) => void }
  const { getIsNative } = (await import('web/lib/native/is-native')) as {
    getIsNative: () => boolean
  }
  return {
    ...opened,
    render,
    apiCalls,
    tracked,
    pushTokens,
    signedIn,
    getIsNative,
    ...reviewRequests,
  }
}

afterEach(() => {
  restoreModules()
  reload(...REAL)
  closePage?.()
  closePage = undefined
})

const shellMessage = (type: string, data: unknown) =>
  new MessageEvent('message', { data: JSON.stringify({ type, data }) })

describe('the page the app shell loaded', () => {
  it('becomes the app from ?nativePlatform= and says so to the shell', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount(
      { bridge },
      { query: { nativePlatform: 'ios' }, privateUser: { id: 'user-1' } }
    )
    page.render()

    assert.deepEqual(page.localStorage.dump(), {
      'is-native': 'true',
      'native-platform': 'ios',
      'is-native-v2': 'true',
      'native-platform-v2': '"ios"',
    })
    assert.deepEqual(page.apiCalls, [
      ['me/private/update', { installedAppPlatforms: ['ios'] }],
    ])
    assert.equal(page.getIsNative(), true)
    assert.deepEqual(page.render(), {
      isNative: true,
      platform: 'ios',
      version: '',
      isIOS: true,
    })
    assert.deepEqual(
      posts.map((p) => p.type),
      // From the second render. On the very first one the start-up effects
      // run before the flags are stored, so those two are not sent (unchanged
      // from before).
      ['startedListening', 'versionRequested']
    )
  })

  it('ignores a repeated ?nativePlatform=', async () => {
    const page = await mount(makeBridge(), {
      query: { nativePlatform: ['ios', 'android'] },
    })
    page.render()
    assert.deepEqual(page.localStorage.dump(), {})
    assert.deepEqual(page.apiCalls, [])
  })

  it('acts on the shell’s messages on window (iOS) and on document (Android)', async () => {
    const page = await mount(makeBridge(), { query: { nativePlatform: 'ios' } })
    page.render()
    page.window.dispatchEvent(shellMessage('version', { version: '2.1.0' }))
    assert.equal(page.localStorage.getItem('native-version'), '"2.1.0"')
    page.document.dispatchEvent(shellMessage('pushToken', { token: 'tok-1' }))
    assert.deepEqual(page.pushTokens, ['tok-1'])
  })

  it('ignores the same messages when another window posts them', async () => {
    const page = await mount(makeBridge(), { query: { nativePlatform: 'ios' } })
    page.render()
    const posted = (type: string, data: unknown) => ({
      type: 'message',
      isTrusted: true,
      origin: 'https://frame.example',
      source: { name: 'frame' },
      data: JSON.stringify({ type, data }),
    })
    page.window.deliver('message', posted('pushToken', { token: 'theirs' }))
    page.window.deliver('message', posted('nativeFbUser', { uid: 'theirs' }))
    page.window.deliver('message', posted('version', { version: '9.9.9' }))
    assert.deepEqual(page.pushTokens, [])
    assert.deepEqual(page.signedIn, [])
    assert.equal(page.localStorage.getItem('native-version'), null)
  })
})

describe('a normal browser', () => {
  it('does not become the app from ?nativePlatform=', async () => {
    const page = await mount({}, { query: { nativePlatform: 'ios' } })
    const value = page.render()
    assert.deepEqual(page.localStorage.dump(), {})
    assert.deepEqual(page.sessionStorage.dump(), {})
    assert.deepEqual(page.apiCalls, [])
    assert.equal(value.isNative, false)
    assert.equal(value.isIOS, false)
    assert.equal(page.getIsNative(), false)
  })

  it('recovers when it already carries the flags from an old link', async () => {
    const page = await mount({ localStorage: STALE_FLAGS })
    const value = page.render()
    assert.equal(value.isNative, false)
    assert.equal(value.isIOS, false)
    assert.equal(page.getIsNative(), false)
    assert.equal(page.window.listenerCount('message'), 2)
    page.window.dispatchEvent(shellMessage('pushToken', { token: 'tok-1' }))
    assert.deepEqual(page.pushTokens, [])
  })

  it('recovers even when the old link is opened again', async () => {
    const page = await mount(
      { localStorage: STALE_FLAGS },
      { query: { nativePlatform: 'ios' } }
    )
    assert.equal(page.render().isNative, false)
    assert.equal(page.getIsNative(), false)
    assert.deepEqual(page.apiCalls, [])
  })
})

describe('a copy of the site inside a frame', () => {
  it('stays out of it: no flags, no listeners, nothing sent to the shell', async () => {
    // An embed viewed in the Android app: the frame shares the top page's
    // storage and is given the bridge object too.
    const { posts, bridge } = makeBridge()
    const page = await mount(
      { bridge, framed: true },
      { query: { nativePlatform: 'ios' } }
    )
    page.render()
    assert.deepEqual(page.localStorage.dump(), {})
    assert.deepEqual(page.apiCalls, [])
    assert.equal(page.window.listenerCount('message'), 0)
    assert.equal(page.document.listenerCount('message'), 0)
    assert.deepEqual(posts, [])
  })

  it('sends nothing to the shell even when the app’s flags are in storage', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount({
      bridge,
      framed: true,
      localStorage: STALE_FLAGS,
    })
    page.render()
    page.document.dispatchEvent(shellMessage('pushToken', { token: 'tok-1' }))
    assert.deepEqual(posts, [])
    assert.deepEqual(page.pushTokens, [])
  })
})

describe('the store review answer', () => {
  const answer = (reason: string) =>
    shellMessage('hasReviewAction', {
      hasAction: true,
      isAvailable: true,
      reason,
    })

  it('is ignored when this page did not ask', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount({ bridge, localStorage: STALE_FLAGS })
    page.render()
    posts.length = 0
    page.window.dispatchEvent(answer('chosen-by-someone-else'))
    assert.deepEqual(posts, [])
    assert.deepEqual(page.apiCalls, [])
    assert.deepEqual(page.tracked, [])
  })

  it('is acted on once when this page asked, with the reason it gave', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount({ bridge, localStorage: STALE_FLAGS })
    page.render()
    posts.length = 0
    page.noteReviewRequested('win-bet')
    page.window.dispatchEvent(answer('chosen-by-someone-else'))
    assert.deepEqual(posts, [{ type: 'storeReviewRequested', data: {} }])
    assert.deepEqual(page.tracked, [
      ['review_prompt_requested', { reason: 'win-bet' }],
    ])
    assert.equal(page.apiCalls.length, 1)
    assert.equal(page.apiCalls[0][0], 'me/private/update')

    page.window.dispatchEvent(answer('win-bet'))
    assert.equal(posts.length, 1)
    assert.equal(page.apiCalls.length, 1)
  })
})
