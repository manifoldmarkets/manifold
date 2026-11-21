// node:test suite for "is this the app?" (getIsNative) and for what the page
// sends to the app shell (postMessageToNative), run against a stand-in page
// (see test-page.ts) with the real is-native.ts and post-message.ts. From web/:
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
]

// The flags as a visit to any address with ?nativePlatform=ios used to leave
// them, and as the app's WebView writes them on every page load.
const FLAGGED = { 'is-native': 'true', 'native-platform': 'ios' }

let closePage: (() => void) | undefined

const load = async (page: Parameters<typeof openPage>[0]) => {
  const opened = openPage(page)
  closePage = opened.close
  standIn({ 'web/lib/api/api': { api: async () => ({}) } })
  reload(...MODULES)
  const isNative = (await import('web/lib/native/is-native')) as {
    getIsNative: () => boolean
    getNativePlatform: () => { isNative: boolean; platform?: string | null }
  }
  const { postMessageToNative } = (await import(
    'web/lib/native/post-message'
  )) as { postMessageToNative: (type: string, data: unknown) => void }
  return { ...opened, ...isNative, postMessageToNative }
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

  it('is false in a browser left with the flags by a ?nativePlatform= link', async () => {
    const { getIsNative, getNativePlatform } = await load({
      localStorage: FLAGGED,
    })
    assert.equal(getIsNative(), false)
    assert.equal(getNativePlatform().isNative, false)
  })

  it('is false in a browser whose flags sit in sessionStorage only', async () => {
    const { getIsNative } = await load({ sessionStorage: FLAGGED })
    assert.equal(getIsNative(), false)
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
    postMessageToNative('versionRequested', {})
    postMessageToNative('share', { url: 'https://manifold.markets/a/b' })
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
      postMessageToNative(type, {})
    }
    assert.deepEqual(posts, [])
  })

  it('sends nothing without the stored flag', async () => {
    const { posts, bridge } = makeBridge()
    const { postMessageToNative } = await load({ bridge })
    postMessageToNative('versionRequested', {})
    assert.deepEqual(posts, [])
  })

  it('does not throw in a browser, flagged or not', async () => {
    for (const localStorage of [FLAGGED, {}]) {
      const { postMessageToNative } = await load({ localStorage })
      postMessageToNative('loginClicked', {})
      closePage?.()
    }
  })

  it('does not throw when the bridge object has no postMessage method', async () => {
    const { postMessageToNative } = await load({
      bridge: {},
      localStorage: FLAGGED,
    })
    postMessageToNative('versionRequested', {})
  })
})
