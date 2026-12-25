// node:test suite for when Google's sign-in script is loaded and set up. In CI
// it runs through server-auth.test.cjs (root `yarn test:web-auth`).

import { afterEach, beforeEach, it, mock } from 'node:test'
import * as assert from 'node:assert/strict'
import { FunctionComponent } from 'react'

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

let closePage: () => void
let user: typeof SIGNED_IN | null | undefined
let scriptOnPage: boolean
let timesSetUp: number

const mount = async () => {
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
  scriptOnPage = false
  timesSetUp = 0
  const initialize = () => void timesSetUp++
  closePage = openPage({
    setUp: (window) => {
      window.google = { accounts: { id: { initialize } } }
    },
  }).close
  standIn({
    'firebase/auth': {},
    'next/script': {
      default: () => {
        scriptOnPage = true
        return null
      },
      __esModule: true,
    },
    'web/hooks/use-user': { useUser: () => user },
    'web/lib/firebase/users': { auth: {} },
  })
  reload(ONE_TAP)
  mock.timers.enable({ apis: ['setTimeout'] })
})

afterEach(async () => {
  mock.timers.reset()
  await unmountAll()
  restoreModules()
  closePage()
})

it('is not loaded for someone signed in, nor before we know', async () => {
  const become = await mount()
  await become(SIGNED_IN)
  mock.timers.tick(5000)
  assert.equal(scriptOnPage, false)
  assert.equal(timesSetUp, 0)
})

it('is loaded once we know they are signed out, and set up half a second later', async () => {
  const become = await mount()
  mock.timers.tick(5000)
  await become(null)
  assert.equal(scriptOnPage, true)
  mock.timers.tick(499)
  assert.equal(timesSetUp, 0)
  mock.timers.tick(1)
  assert.equal(timesSetUp, 1)
})

it('is loaded on signing out, and set up only once per page load', async () => {
  const become = await mount()
  await become(SIGNED_IN)
  await become(null)
  assert.equal(scriptOnPage, true)
  mock.timers.tick(500)
  await become(SIGNED_IN)
  await become(null)
  mock.timers.tick(5000)
  assert.equal(timesSetUp, 1)
})
