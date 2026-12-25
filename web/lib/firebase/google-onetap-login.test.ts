// node:test suite for when Google's sign-in script is loaded and set up. In CI
// it runs through server-auth.test.cjs (root `yarn test:web-auth`).

import { afterEach, beforeEach, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { FunctionComponent } from 'react'

import { AUTH_COOKIE_NAME } from 'common/envs/constants'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const ONE_TAP = 'web/lib/firebase/google-onetap-login'
const SIGNED_IN = { id: 'user-1' }
const AUTH_COOKIE = `${AUTH_COOKIE_NAME}=%7B%22uid%22%3A%22user-1%22%7D`
// Google is set up half a second after its script is asked for.
const SET_UP_MS = 600

let page: ReturnType<typeof openPage>
let user: typeof SIGNED_IN | null | undefined
let timesAskedFor: number
let askedAt: number
let setUpAt: number[]

const mount = async (cookie?: string) => {
  if (cookie !== undefined) Object.assign(page.document, { cookie })
  const { GoogleOneTapSetup } = (await import(ONE_TAP)) as {
    GoogleOneTapSetup: FunctionComponent
  }
  const { rerender } = await mountComponent(GoogleOneTapSetup)
  return async (next: typeof user) => {
    user = next
    await rerender()
  }
}

beforeEach(() => {
  user = undefined
  timesAskedFor = 0
  setUpAt = []
  const initialize = () => void setUpAt.push(performance.now())
  page = openPage({
    setUp: (window) => {
      window.google = { accounts: { id: { initialize } } }
    },
  })
  standIn({
    'firebase/auth': {},
    'next/script': {
      handleClientScriptLoad: () => {
        timesAskedFor++
        askedAt = performance.now()
      },
    },
    'web/hooks/use-user': { useUser: () => user },
    'web/lib/firebase/users': { auth: {} },
  })
  reload(ONE_TAP)
})

afterEach(async () => {
  await unmountAll()
  restoreModules()
  page.close()
})

it('is not loaded for someone signed in, nor while the cookie says they may be', async () => {
  const become = await mount(`theme=dark; ${AUTH_COOKIE}`)
  assert.equal(timesAskedFor, 0)
  await become(SIGNED_IN)
  await wait(SET_UP_MS)
  assert.equal(timesAskedFor, 0)
  assert.equal(setUpAt.length, 0)
})

it('does not wait for Firebase when there is no auth cookie', async () => {
  const become = await mount('theme=dark')
  assert.equal(timesAskedFor, 1)
  await wait(SET_UP_MS)
  assert.equal(setUpAt.length, 1)
  // The script gets the whole half second to arrive. Timers may be 1 ms early.
  assert.ok(setUpAt[0] - askedAt >= 499)
  // Firebase answers seconds later on a phone.
  await become(null)
  await wait(SET_UP_MS)
  assert.equal(timesAskedFor, 1)
  assert.equal(setUpAt.length, 1)
})

it('is loaded when the cookie was left by a session that has ended', async () => {
  const become = await mount(AUTH_COOKIE)
  await become(null)
  assert.equal(timesAskedFor, 1)
  await wait(SET_UP_MS)
  assert.equal(setUpAt.length, 1)
})

it('is loaded on signing out, and set up only once per page load', async () => {
  const become = await mount(AUTH_COOKIE)
  await become(SIGNED_IN)
  await become(null)
  assert.equal(timesAskedFor, 1)
  await wait(SET_UP_MS)
  await become(SIGNED_IN)
  await become(null)
  await wait(SET_UP_MS)
  assert.equal(timesAskedFor, 1)
  assert.equal(setUpAt.length, 1)
})

// A market embedded in <iframe sandbox="allow-scripts">.
it('leaves the page alone where cookies cannot be used', async () => {
  const refuse = () => {
    throw new Error('The document is sandboxed')
  }
  Object.defineProperty(page.document, 'cookie', { get: refuse, set: refuse })
  await mount()
  await wait(SET_UP_MS)
  assert.equal(setUpAt.length, 1)
})
