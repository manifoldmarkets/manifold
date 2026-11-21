// node:test suite for NativeMessageProvider: when a page counts as the app, what
// it tells the app shell and when, and which of the shell's messages it acts
// on. The provider is mounted with the real React against a stand-in page
// (lib/native/test-page.ts), with the real hooks, flag, storage and post
// modules underneath it; only what reaches outside the page (router, user, API,
// Firebase, analytics) is replaced. In CI it runs through
// native-message-provider.test.cjs (root `yarn test:web-native`). By itself,
// from web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test components/native-message-provider.test.ts

import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createElement, FunctionComponent, ReactNode } from 'react'

import {
  makeBridge,
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const PROVIDER = 'web/components/native-message-provider'
const REVIEW_NUDGE = 'web/hooks/use-store-review-nudge'
// Real modules, loaded afresh for every page, as a page load does.
const REAL = [
  PROVIDER,
  REVIEW_NUDGE,
  'web/hooks/use-native-messages',
  'web/hooks/use-persistent-local-state',
  'web/hooks/use-is-client',
  'client-common/hooks/use-persistent-in-memory-state',
  'client-common/hooks/use-event',
  'client-common/hooks/use-safe-layout-effect',
  'web/lib/util/local',
  'web/lib/native/is-native',
  'web/lib/native/post-message',
  'web/lib/native/store-review-request',
]

// What the shell's WebView writes into the page on every load.
const SHELL_FLAGS = { 'is-native': 'true', 'native-platform': 'ios' }
// What the page itself stores once it has seen ?nativePlatform=ios.
const PAGE_FLAGS = { 'is-native-v2': 'true', 'native-platform-v2': '"ios"' }
// Everything a page in the app finds in storage after its first load. Also
// what a visit to any address with ?nativePlatform=ios used to leave in an
// ordinary browser.
const APP_FLAGS = { ...SHELL_FLAGS, ...PAGE_FLAGS }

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
  const questSyncs: unknown[][] = []
  // Who the web side has signed in.
  const auth: { currentUser: unknown } = { currentUser: null }
  // One router object for the life of the page, as Next gives.
  const router = { query, asPath: '/home', push: async () => true }

  standIn({
    'next/router': { useRouter: () => router },
    'common/firebase-auth': {
      setFirebaseUserViaJson: async (user: unknown) => void signedIn.push(user),
    },
    'common/notification': { getSourceUrl: () => '/home' },
    'web/hooks/use-native-quest-sync': {
      useNativeQuestSync: (...args: unknown[]) => void questSyncs.push(args),
    },
    'web/hooks/use-user': { usePrivateUser: () => privateUser },
    'web/lib/api/api': {
      api: async (...args: unknown[]) => void apiCalls.push(args),
    },
    'web/lib/firebase/init': { app: {} },
    'web/lib/firebase/users': { auth },
    'web/lib/service/analytics': {
      track: (...args: unknown[]) => void tracked.push(args),
    },
    'web/lib/supabase/notifications': {
      handlePushNotificationPermissionStatus: async () => undefined,
      setPushToken: async (token: string) => void pushTokens.push(token),
    },
  })
  reload(...REAL)

  const { NativeMessageProvider, useNativeInfo } = (await import(PROVIDER)) as {
    NativeMessageProvider: FunctionComponent<{ children: ReactNode }>
    useNativeInfo: () => ContextValue
  }
  const { useStoreReviewNudge } = (await import(REVIEW_NUDGE)) as {
    useStoreReviewNudge: (reason: string) => () => void
  }
  const { getIsNative } = (await import('web/lib/native/is-native')) as {
    getIsNative: () => boolean
  }

  // A component under the provider, like any on the site: it reads what the
  // provider reports and can ask for the store review prompt.
  let reported: ContextValue | undefined
  let askForReview: () => void = () => undefined
  const Consumer = () => {
    reported = useNativeInfo()
    askForReview = useStoreReviewNudge('win-bet')
    return null
  }
  const Page = () =>
    createElement(NativeMessageProvider, null, createElement(Consumer))
  const { rerender } = await mountComponent(Page)

  return {
    ...opened,
    rerender,
    // What the provider reports to the components under it, as of now.
    value: () => reported,
    askForReview: () => settled(() => askForReview()),
    // A message arriving the way the shell delivers one.
    fromShell: (target: EventTarget, type: string, data: unknown) =>
      settled(() => void target.dispatchEvent(shellMessage(type, data))),
    apiCalls,
    tracked,
    pushTokens,
    signedIn,
    questSyncs,
    getIsNative,
    auth,
    // What an embed inside the app dispatches on this page to have it get
    // the signed-in user from the shell (see firebaseLogin).
    signInRequested: () =>
      settled(
        () =>
          void opened.window.dispatchEvent(
            new Event('manifold-sign-in-requested')
          )
      ),
  }
}

afterEach(async () => {
  await unmountAll()
  restoreModules()
  reload(...REAL)
  closePage?.()
  closePage = undefined
})

const shellMessage = (type: string, data: unknown) =>
  new MessageEvent('message', { data: JSON.stringify({ type, data }) })

const types = (posts: { type: string }[]) => posts.map((p) => p.type)

describe('the page the app shell loaded', () => {
  it('on its very first load, records that it is the app', async () => {
    // Nothing is stored yet: the shell's own flags are written when the
    // document has finished loading, which can be after the page starts.
    const { posts, bridge } = makeBridge()
    const page = await mount(
      { bridge },
      { query: { nativePlatform: 'ios' }, privateUser: { id: 'user-1' } }
    )

    assert.deepEqual(page.localStorage.dump(), APP_FLAGS)
    assert.deepEqual(page.apiCalls, [
      ['me/private/update', { installedAppPlatforms: ['ios'] }],
    ])
    assert.equal(page.getIsNative(), true)
    assert.deepEqual(page.value(), {
      isNative: true,
      platform: 'ios',
      version: '',
      isIOS: true,
    })
    // The two start-up messages go out when the provider mounts, and on this
    // one load that is before anything says "app". They are not sent later
    // either: this is how it was before, and is not changed here.
    assert.deepEqual(posts, [])
    await page.rerender()
    assert.deepEqual(posts, [])
  })

  it('on every later load, tells the shell it is listening and asks its version, once', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount(
      { bridge, localStorage: APP_FLAGS, sessionStorage: SHELL_FLAGS },
      { query: { nativePlatform: 'ios' }, privateUser: { id: 'user-1' } }
    )
    assert.deepEqual(types(posts), ['startedListening', 'versionRequested'])
    assert.deepEqual(page.value(), {
      isNative: true,
      platform: 'ios',
      version: '',
      isIOS: true,
    })

    // Rendering again sends nothing more and adds no listener.
    await page.rerender()
    await page.rerender()
    assert.deepEqual(types(posts), ['startedListening', 'versionRequested'])
    assert.equal(page.window.listenerCount('message'), 2)
    assert.equal(page.document.listenerCount('message'), 2)
  })

  it('does the same on a first load where the shell’s flags are already written', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount(
      { bridge, localStorage: SHELL_FLAGS },
      { query: { nativePlatform: 'ios' } }
    )
    assert.deepEqual(types(posts), ['startedListening', 'versionRequested'])
    assert.deepEqual(page.localStorage.dump(), APP_FLAGS)
    assert.equal(page.value()?.isNative, true)
  })

  it('ignores a repeated ?nativePlatform=', async () => {
    const page = await mount(makeBridge(), {
      query: { nativePlatform: ['ios', 'android'] },
    })
    assert.deepEqual(page.localStorage.dump(), {})
    assert.deepEqual(page.apiCalls, [])
    assert.equal(page.value()?.isNative, false)
  })

  it('acts on the shell’s messages on window (iOS) and on document (Android)', async () => {
    const page = await mount(makeBridge(), { query: { nativePlatform: 'ios' } })
    await page.fromShell(page.window, 'version', { version: '2.1.0' })
    assert.equal(page.localStorage.getItem('native-version'), '"2.1.0"')
    assert.equal(page.value()?.version, '2.1.0')
    await page.fromShell(page.document, 'pushToken', { token: 'tok-1' })
    assert.deepEqual(page.pushTokens, ['tok-1'])
  })

  it('ignores the same messages when another window posts them', async () => {
    const page = await mount(makeBridge(), { query: { nativePlatform: 'ios' } })
    const posted = (type: string, data: unknown) => ({
      type: 'message',
      isTrusted: true,
      origin: 'https://frame.example',
      source: { name: 'frame' },
      data: JSON.stringify({ type, data }),
    })
    await settled(() => {
      page.window.deliver('message', posted('pushToken', { token: 'theirs' }))
      page.window.deliver('message', posted('nativeFbUser', { uid: 'theirs' }))
      page.window.deliver('message', posted('version', { version: '9.9.9' }))
    })
    assert.deepEqual(page.pushTokens, [])
    assert.deepEqual(page.signedIn, [])
    assert.equal(page.localStorage.getItem('native-version'), null)
  })
})

describe('an embed inside the app asking for sign-in', () => {
  it('has the page the shell loaded ask the shell for its user again, and never press sign-in', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount({ bridge, localStorage: APP_FLAGS })
    // What the page sent while starting up is not what is being looked at.
    posts.length = 0

    // Nobody signed in on the web side: the shell's hand-off has not landed.
    await page.signInRequested()
    // 'startedListening' has the shell send its user again. 'loginClicked',
    // which this page's own sign-in button sends, signs the shell's user out
    // first, and must not go out for a press inside an embed.
    assert.deepEqual(posts, [{ type: 'startedListening', data: {} }])

    // Once the user is here there is nothing to ask for.
    page.auth.currentUser = { uid: 'user-1' }
    await page.signInRequested()
    assert.deepEqual(posts, [{ type: 'startedListening', data: {} }])
  })

  it('is heard by no other page: not a browser, not a framed copy', async () => {
    const framed = makeBridge()
    const pages: Parameters<typeof openPage>[0][] = [
      { localStorage: APP_FLAGS },
      { bridge: framed.bridge, framed: true, localStorage: APP_FLAGS },
    ]
    for (const opened of pages) {
      const page = await mount(opened)
      assert.equal(page.window.listenerCount('manifold-sign-in-requested'), 0)
      await page.signInRequested()
      assert.deepEqual(framed.posts, [])
      await unmountAll()
      closePage?.()
    }
  })
})

describe('a normal browser', () => {
  it('does not become the app from ?nativePlatform=', async () => {
    const page = await mount({}, { query: { nativePlatform: 'ios' } })
    assert.deepEqual(page.localStorage.dump(), {})
    assert.deepEqual(page.sessionStorage.dump(), {})
    assert.deepEqual(page.apiCalls, [])
    assert.deepEqual(page.value(), {
      isNative: false,
      platform: '',
      version: '',
      isIOS: false,
    })
    assert.equal(page.getIsNative(), false)
  })

  it('recovers when it already carries the flags from an old link', async () => {
    const page = await mount({ localStorage: APP_FLAGS })
    // Nothing of the stored flags is reported, the platform included.
    assert.deepEqual(page.value(), {
      isNative: false,
      platform: '',
      version: '',
      isIOS: false,
    })
    assert.equal(page.getIsNative(), false)
    assert.equal(page.window.listenerCount('message'), 2)
    await page.fromShell(page.window, 'pushToken', { token: 'tok-1' })
    assert.deepEqual(page.pushTokens, [])
  })

  it('recovers even when the old link is opened again', async () => {
    const page = await mount(
      { localStorage: APP_FLAGS },
      { query: { nativePlatform: 'ios' } }
    )
    assert.equal(page.value()?.isNative, false)
    assert.equal(page.getIsNative(), false)
    assert.deepEqual(page.apiCalls, [])
  })

  // window.ReactNativeWebView is then whatever the browser finds under that
  // name in the page (an image in a post can carry it), not the app's bridge.
  const namedByPageContent: [
    string,
    (window: Record<string, unknown>) => void
  ][] = [
    [
      'an element',
      (window) => {
        class Node {}
        window.Node = Node
        window.ReactNativeWebView = Object.assign(new Node(), {
          nodeType: 1,
        })
      },
    ],
    [
      'several elements',
      (window) => {
        window.ReactNativeWebView = {
          length: 2,
          item: () => null,
          namedItem: () => null,
        }
      },
    ],
    [
      'a frame',
      (window) => {
        const frame: Record<string, unknown> = {
          postMessage: () => {
            throw new Error('posted to a frame')
          },
        }
        frame.window = frame
        window.ReactNativeWebView = frame
      },
    ],
  ]

  for (const [what, setUp] of namedByPageContent) {
    it(`does not become the app when ${what} in the page is named like the bridge`, async () => {
      const page = await mount(
        { setUp },
        { query: { nativePlatform: 'ios' }, privateUser: { id: 'user-1' } }
      )
      assert.ok(page.window.ReactNativeWebView)
      // No flags written, nobody recorded as having the iOS app installed.
      assert.deepEqual(page.localStorage.dump(), {})
      assert.deepEqual(page.sessionStorage.dump(), {})
      assert.deepEqual(page.apiCalls, [])
      assert.equal(page.value()?.isNative, false)
      assert.equal(page.getIsNative(), false)
      // And a message shaped like the shell's is not acted on.
      await page.fromShell(page.window, 'pushToken', { token: 'tok-1' })
      await page.fromShell(page.document, 'nativeFbUser', { uid: 'theirs' })
      assert.deepEqual(page.pushTokens, [])
      assert.deepEqual(page.signedIn, [])
    })

    it(`stays recovered from old flags when ${what} in the page is named like the bridge`, async () => {
      const page = await mount(
        { setUp, localStorage: APP_FLAGS, sessionStorage: SHELL_FLAGS },
        { query: { nativePlatform: 'ios' } }
      )
      assert.deepEqual(page.value(), {
        isNative: false,
        platform: '',
        version: '',
        isIOS: false,
      })
      assert.equal(page.getIsNative(), false)
      assert.deepEqual(page.apiCalls, [])
    })
  }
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
    assert.deepEqual(page.localStorage.dump(), {})
    assert.deepEqual(page.apiCalls, [])
    assert.equal(page.window.listenerCount('message'), 0)
    assert.equal(page.document.listenerCount('message'), 0)
    assert.deepEqual(posts, [])
  })

  it('is not the app even with the app’s flags in storage and the bridge in reach', async () => {
    const { posts, bridge } = makeBridge()
    const page = await mount({
      bridge,
      framed: true,
      localStorage: APP_FLAGS,
      sessionStorage: SHELL_FLAGS,
    })
    assert.deepEqual(page.value(), {
      isNative: false,
      platform: '',
      version: '',
      isIOS: false,
    })
    assert.equal(page.getIsNative(), false)
    // The widget sync that only the app runs is never told to start.
    assert.ok(page.questSyncs.length > 0)
    for (const [, isNative] of page.questSyncs) assert.equal(isNative, false)
    // A component asking for the review prompt gets nowhere, silently.
    await page.askForReview()
    await page.fromShell(page.document, 'pushToken', { token: 'tok-1' })
    await page.rerender()
    assert.deepEqual(posts, [])
    assert.deepEqual(page.pushTokens, [])
    assert.deepEqual(page.tracked, [])
  })
})

describe('the store review answer', () => {
  const inApp = (extra: Record<string, string> = {}) => {
    const { posts, bridge } = makeBridge()
    return {
      posts,
      page: { bridge, localStorage: { ...APP_FLAGS, ...extra } },
    }
  }
  const answer = (reason?: unknown) => ({
    hasAction: true,
    isAvailable: true,
    ...(reason === undefined ? {} : { reason }),
  })
  const questions = (posts: { type: string; data: unknown }[]) =>
    posts
      .filter((p) => p.type === 'hasReviewActionRequested')
      .map((p) => (p.data as { reason: string }).reason)
  const prompts = (posts: { type: string }[]) =>
    posts.filter((p) => p.type === 'storeReviewRequested').length
  const requested = (tracked: unknown[][]) =>
    tracked.filter(([event]) => event === 'review_prompt_requested')

  it('is ignored when this page did not ask', async () => {
    const { posts, page: opened } = inApp()
    const page = await mount(opened)
    await page.fromShell(page.window, 'hasReviewAction', answer('theirs'))
    await page.fromShell(page.window, 'hasReviewAction', answer())
    assert.equal(prompts(posts), 0)
    assert.deepEqual(page.apiCalls, [])
    assert.deepEqual(page.tracked, [])
  })

  it('is acted on once, with this page’s reason, and somebody else’s answer arriving first changes nothing', async () => {
    const { posts, page: opened } = inApp()
    const page = await mount(opened)
    await page.askForReview()
    const [question] = questions(posts)
    // The reason goes out with a value after it that only this question has.
    assert.match(question, /^win-bet#.{16}$/)

    // A frame asked the shell too, with a reason of its own; the shell
    // answers into this page, and that answer gets here first.
    await page.fromShell(page.window, 'hasReviewAction', answer('theirs'))
    await page.fromShell(page.window, 'hasReviewAction', answer('win-bet'))
    assert.equal(prompts(posts), 0)
    assert.deepEqual(page.apiCalls, [])
    assert.deepEqual(requested(page.tracked), [])

    // The answer to this page's own question.
    await page.fromShell(page.window, 'hasReviewAction', answer(question))
    assert.equal(prompts(posts), 1)
    assert.deepEqual(requested(page.tracked), [
      ['review_prompt_requested', { reason: 'win-bet' }],
    ])
    assert.equal(page.apiCalls.length, 1)
    assert.equal(page.apiCalls[0][0], 'me/private/update')

    // The same answer again, and anybody else's after it: nothing more.
    await page.fromShell(page.window, 'hasReviewAction', answer(question))
    await page.fromShell(page.window, 'hasReviewAction', answer('theirs'))
    assert.equal(prompts(posts), 1)
    assert.equal(page.apiCalls.length, 1)
  })

  // A shell from before any sent the reason back; its answers name nothing.
  const OLD_SHELL = { 'native-version': '"2.0.70"' }

  it('is taken without its question named from a shell known to be too old to name it', async () => {
    const { posts, page: opened } = inApp(OLD_SHELL)
    const page = await mount(opened)
    await page.askForReview()
    // A reason that is there but is no string is not how an old shell
    // answers: somebody asked with it. Left alone, on this shell too.
    await page.fromShell(page.window, 'hasReviewAction', answer(null))
    assert.equal(prompts(posts), 0)
    await page.fromShell(page.window, 'hasReviewAction', answer())
    assert.equal(prompts(posts), 1)
    assert.deepEqual(requested(page.tracked), [
      ['review_prompt_requested', { reason: 'win-bet' }],
    ])
  })

  it('is left alone without its question named on any other shell', async () => {
    // A shell that always names it, one that may or may not, and one whose
    // version this page has not been told (the first load after install).
    const stored: Record<string, string>[] = [
      { 'native-version': '"2.1.0"' },
      { 'native-version': '"2.0.71"' },
      {},
    ]
    for (const extra of stored) {
      const { posts, page: opened } = inApp(extra)
      const page = await mount(opened)
      await page.askForReview()
      const [question] = questions(posts)
      await page.fromShell(page.window, 'hasReviewAction', answer())
      await page.fromShell(page.window, 'hasReviewAction', answer(null))
      assert.equal(prompts(posts), 0)
      assert.deepEqual(page.apiCalls, [])
      // This page's own answer still gets through afterwards.
      await page.fromShell(page.window, 'hasReviewAction', answer(question))
      assert.equal(prompts(posts), 1)
      await unmountAll()
      closePage?.()
    }
  })

  it('is not waited for when the question could not be sent', async () => {
    // The bridge object without its postMessage, as after Android has killed
    // the renderer: the question never leaves, so no answer is this page's,
    // not even an old shell's.
    const page = await mount({
      bridge: {},
      localStorage: { ...APP_FLAGS, ...OLD_SHELL },
    })
    assert.equal(page.value()?.isNative, true)
    await page.askForReview()
    await page.fromShell(page.document, 'hasReviewAction', answer())
    assert.deepEqual(page.apiCalls, [])
    assert.deepEqual(requested(page.tracked), [])
  })
})
