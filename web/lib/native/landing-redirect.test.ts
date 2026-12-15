// node:test suite for where a signed-in visitor to the landing page is sent
// when the address says "app" (?nativePlatform=): what the server passes on,
// and what the waiting page then does in the app and in a browser. The page is
// mounted with the real React against a stand-in page (see test-page.ts). In
// CI it runs through landing-redirect.test.cjs (root `yarn test:web-native`).
// By itself, from web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/native/landing-redirect.test.ts

import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { FunctionComponent } from 'react'

import {
  makeBridge,
  mountComponent,
  openPage,
  reload,
  restoreModules,
  standIn,
  unmountAll,
} from './test-page'

const SERVER_AUTH = 'web/lib/firebase/server-auth'
const WAITING_PAGE = 'web/pages/sign-in-waiting'

const APP_FLAGS = {
  'is-native': 'true',
  'native-platform': 'ios',
  'is-native-v2': 'true',
  'native-platform-v2': '"ios"',
}

let closePage: (() => void) | undefined

afterEach(async () => {
  await unmountAll()
  restoreModules()
  reload(SERVER_AUTH, WAITING_PAGE)
  closePage?.()
  closePage = undefined
})

describe('where the server sends a signed-in visitor to the landing page', () => {
  const load = async () => {
    // The Firebase client the module also imports is not needed for this.
    standIn({
      'web/lib/firebase/init': { app: {} },
      'common/firebase-auth': { setFirebaseUserViaJson: async () => null },
    })
    reload(SERVER_AUTH)
    const { getSignedInRedirect } = (await import(SERVER_AUTH)) as {
      getSignedInRedirect: (
        dest: string,
        query: Record<string, string | string[] | undefined>
      ) => string
    }
    return getSignedInRedirect
  }

  it('is the destination, with the query they arrived with', async () => {
    const redirect = await load()
    assert.equal(redirect('/home', {}), '/home')
    assert.equal(
      redirect('/home', { previewFrozen: 'true' }),
      '/home?previewFrozen=true'
    )
    assert.equal(
      redirect('/home', { a: ['1', '2'], 'b c': 'd&e', empty: undefined }),
      '/home?a=1&a=2&b%20c=d%26e&empty='
    )
  })

  it('is the waiting page when the address says "app", still with the rest of the query', async () => {
    const redirect = await load()
    assert.equal(
      redirect('/home', { nativePlatform: 'ios' }),
      '/sign-in-waiting'
    )
    // The reviewer's case: before, previewFrozen was dropped here.
    assert.equal(
      redirect('/home', { nativePlatform: 'ios', previewFrozen: 'true' }),
      '/sign-in-waiting?previewFrozen=true'
    )
    assert.equal(
      redirect('/home', { rand: '0.5', nativePlatform: ['ios', 'android'] }),
      '/sign-in-waiting?rand=0.5'
    )
  })

  it('never passes nativePlatform itself on', async () => {
    const redirect = await load()
    for (const nativePlatform of ['ios', 'android', '', 'x&y=z']) {
      const sent = redirect('/home', { nativePlatform, keep: '1' })
      assert.equal(sent.includes('nativePlatform'), false, sent)
      assert.equal(sent.endsWith('?keep=1'), true, sent)
    }
  })

  it('logs the path it sends them to, never the query', async () => {
    const redirect = await load()
    const logged: string[] = []
    const original = console.debug
    console.debug = (...args: unknown[]) => void logged.push(args.join(' '))
    try {
      // A preview link opened in the app: its token stays in the redirect...
      assert.equal(
        redirect('/home', {
          token: 'preview-value',
          nativePlatform: 'android',
        }),
        '/sign-in-waiting?token=preview-value'
      )
      assert.equal(redirect('/home', { approved: '1' }), '/home?approved=1')
    } finally {
      console.debug = original
    }
    // ...and out of the server's log.
    assert.deepEqual(logged, [
      'Redirecting to /sign-in-waiting.',
      'Redirecting to /home.',
    ])
  })
})

describe('the waiting page', () => {
  type Onward = { pathname: string; query: Record<string, unknown> }

  const open = async (
    page: Parameters<typeof openPage>[0],
    start: {
      user?: unknown
      isReady?: boolean
      query?: Record<string, unknown>
    }
  ) => {
    const opened = openPage(page)
    closePage = opened.close
    const pushes: Onward[] = []
    const replaces: Onward[] = []
    // The test changes these, then renders again, as the site would.
    const state = { user: start.user }
    const router = {
      isReady: start.isReady ?? true,
      query: start.query ?? {},
      push: async (to: Onward) => {
        pushes.push(to)
        return true
      },
      replace: async (to: Onward) => {
        replaces.push(to)
        return true
      },
    }
    standIn({
      'next/router': { useRouter: () => router },
      'next/image': { __esModule: true, default: () => null },
      'web/hooks/use-user': { useUser: () => state.user },
      'web/hooks/use-window-size': {
        useWindowSize: () => ({ width: 400, height: 800 }),
      },
      // Renders nothing: there is no DOM here to draw the waiting bird into.
      'web/components/layout/col': { Col: () => null },
    })
    reload(WAITING_PAGE)
    const { default: SignInWaiting } = (await import(WAITING_PAGE)) as {
      default: FunctionComponent
    }
    const { rerender } = await mountComponent(SignInWaiting)
    return { ...opened, pushes, replaces, state, router, rerender }
  }

  const signedIn = { id: 'user-1' }
  const home = (query: Record<string, unknown> = {}) => ({
    pathname: '/home',
    query,
  })

  it('sends a browser straight on, with the query it was given', async () => {
    const page = await open(
      {},
      { user: signedIn, query: { previewFrozen: 'true' } }
    )
    assert.deepEqual(page.replaces, [home({ previewFrozen: 'true' })])
    assert.deepEqual(page.pushes, [])
    // Not again on a later render.
    await page.rerender()
    assert.deepEqual(page.replaces, [home({ previewFrozen: 'true' })])
  })

  it('does not hold a browser while its sign-in is still loading, or when it is signed out', async () => {
    for (const user of [undefined, null]) {
      const page = await open({}, { user })
      assert.deepEqual(page.replaces, [home()])
      assert.deepEqual(page.pushes, [])
      await unmountAll()
      closePage?.()
    }
  })

  it('sends a browser on even when it carries the app’s flags from an old link', async () => {
    const page = await open({ localStorage: APP_FLAGS }, { user: undefined })
    assert.deepEqual(page.replaces, [home()])
  })

  it('sends a framed copy on, even inside the app', async () => {
    const page = await open(
      { ...makeBridge(), framed: true, localStorage: APP_FLAGS },
      { user: undefined }
    )
    assert.deepEqual(page.replaces, [home()])
  })

  it('sends a browser on when an element in the page is named like the bridge', async () => {
    const page = await open(
      {
        setUp: (window) => {
          class Node {}
          window.Node = Node
          window.ReactNativeWebView = Object.assign(new Node(), {
            nodeType: 1,
          })
        },
      },
      { user: undefined }
    )
    assert.deepEqual(page.replaces, [home()])
  })

  it('waits in the app until the shell has handed over the user, then goes on with the query', async () => {
    const page = await open(
      { ...makeBridge(), localStorage: APP_FLAGS },
      { user: undefined, query: { previewFrozen: 'true' } }
    )
    assert.deepEqual(page.replaces, [])
    await page.rerender()
    assert.deepEqual(page.replaces, [])

    // Signed out is still waiting: the shell shows its own sign-in.
    page.state.user = null
    await page.rerender()
    assert.deepEqual(page.replaces, [])

    // It takes this page's place in the history rather than going on top of
    // it, so Back from /home does not land here and go on once more.
    page.state.user = signedIn
    await page.rerender()
    assert.deepEqual(page.replaces, [home({ previewFrozen: 'true' })])
    assert.deepEqual(page.pushes, [])
    await page.rerender()
    assert.deepEqual(page.replaces, [home({ previewFrozen: 'true' })])
  })

  it('goes on at once in the app when the user is already there', async () => {
    const page = await open(makeBridge(), { user: signedIn })
    assert.deepEqual(page.replaces, [home()])
    assert.deepEqual(page.pushes, [])
  })

  it('does nothing until the router knows the address', async () => {
    const page = await open({}, { user: signedIn, isReady: false, query: {} })
    assert.deepEqual(page.replaces, [])
    page.router.isReady = true
    page.router.query = { previewFrozen: 'true' }
    await page.rerender()
    assert.deepEqual(page.replaces, [home({ previewFrozen: 'true' })])
  })
})
