// Signing in goes back to the page that asked for it. Run from web/:
//   node -r ./test-register.cjs --test hooks/use-return-after-sign-in.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { PENDING_BET_KEY } from 'common/signed-out-bet'
import { HOUR_MS, MINUTE_MS } from 'common/util/time'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Person = { id: string; shouldShowWelcome?: boolean } | null | undefined

// Node 22 has mock.timers; the installed types predate it.
const { timers } = mock as any

let page: ReturnType<typeof openPage>
let user: Person
let went: string[]
let native: boolean

beforeEach(() => {
  page = openPage()
  user = undefined
  went = []
  native = false
  timers.enable({ apis: ['Date'], now: 1000 * HOUR_MS })
  const useRouter = () => ({ replace: (path: string) => went.push(path) })
  standIn({
    'next/navigation': { useRouter },
    'next/router': { useRouter },
    'web/hooks/use-user': { useUser: () => user },
    'web/lib/native/is-native': { getIsNative: () => native },
    'web/lib/util/local': {
      get safeSessionStorage() {
        return page.sessionStorage
      },
    },
  })
})

afterEach(async () => {
  await unmountAll()
  timers.reset()
  page.close()
  restoreModules()
})

// Leaves the page that was open for one that runs `useHook`. Returns a function
// that changes who is signed in.
const open = async (useHook: () => void) => {
  await unmountAll()
  const { rerender } = await mountComponent(() => {
    useHook()
    return null
  })
  return (person: Person) => {
    user = person
    return rerender()
  }
}
const openPrivatePage = async (path: string) => {
  const { pathname, search, hash } = new URL(path, 'https://site')
  page.window.location = { pathname, search, hash }
  const { useRedirectIfSignedOut } = await import(
    './use-redirect-if-signed-out'
  )
  return open(useRedirectIfSignedOut)
}
const openLandingPage = async () => {
  const { useReturnAfterSignIn } = await import('./use-return-after-sign-in')
  return open(useReturnAfterSignIn)
}
// The browser's own reload: nothing is left but what the browser stores.
const reloadPage = () => {
  user = undefined
  reload(
    'web/hooks/use-redirect-if-signed-out',
    'web/hooks/use-return-after-sign-in'
  )
}
const comeFrom = async (path: string) => {
  const visitor = await openPrivatePage(path)
  assert.deepEqual(went, [])
  await visitor(null)
  assert.deepEqual(went.splice(0), ['/'])
}
const member = { id: 'ada' }

test('a visitor is taken back to the page they came for, once', async () => {
  await comeFrom('/create?q=up%2050%#top')
  const landing = await openLandingPage()
  assert.deepEqual(went, [])
  // Unknown for a moment while the account loads.
  await landing(undefined)
  await landing(member)
  assert.deepEqual(went, ['/create?q=up%2050%#top'])

  // Sent back here by that page, or signing in once more: they stay.
  await landing(null)
  await landing(member)
  await openLandingPage()
  assert.equal(went.length, 1)
})

test('a new account does its welcome steps first', async () => {
  await comeFrom('/notifications?tab=settings')
  const landing = await openLandingPage()
  await landing({ ...member, shouldShowWelcome: true })
  assert.deepEqual(went, [])
  await landing({ ...member, shouldShowWelcome: false })
  assert.deepEqual(went, ['/notifications?tab=settings'])
})

// The menu reloads the page after signing out, which can come before or after
// the landing page opens.
for (const reloaded of [false, true]) {
  const how = reloaded ? 'and reloading' : 'without reloading'
  test(`the next person stays after signing out ${how}`, async () => {
    const visitor = await openPrivatePage('/notifications')
    await visitor(member)
    await visitor(null)
    assert.deepEqual(went.splice(0), ['/'])
    if (reloaded) {
      reloadPage()
      await comeFrom('/notifications')
    }
    await (
      await openLandingPage()
    )({ id: 'grace' })
    assert.deepEqual(went, [])

    // Later on it is a visit like any other.
    timers.tick(MINUTE_MS)
    reloadPage()
    await comeFrom('/notifications')
    await (
      await openLandingPage()
    )({ id: 'grace' })
    assert.deepEqual(went, ['/notifications'])
  })
}

test('the app still waits on its own page', async () => {
  native = true
  const visitor = await openPrivatePage('/notifications')
  await visitor(null)
  assert.deepEqual(went, ['/sign-in-waiting'])
})

test('an hour later, or on another visit to the landing page, they stay', async () => {
  await comeFrom('/create')
  const landing = await openLandingPage()
  timers.tick(HOUR_MS)
  await landing(member)

  user = undefined
  await comeFrom('/create')
  await openLandingPage()
  await (
    await openLandingPage()
  )(member)
  assert.deepEqual(went, [])
})

// The menus with "Sign in" are outside of <main>, the page itself is inside.
const press = (inMain: boolean) => {
  const target = { closest: () => (inMain ? {} : null) }
  page.window.dispatchEvent(
    Object.defineProperty(new Event('click'), 'target', { value: target })
  )
}

test('who pressed a bet or a vote on the landing page stays', async () => {
  await comeFrom('/create')
  const landing = await openLandingPage()
  press(true)
  press(false)
  await landing(member)
  assert.deepEqual(went, [])
})

test('the menus on the landing page change nothing', async () => {
  await comeFrom('/create')
  const landing = await openLandingPage()
  press(false)
  await landing(member)
  assert.deepEqual(went, ['/create'])
})

test('a bet from another page reopens on the landing page', async () => {
  page.sessionStorage.setItem(
    PENDING_BET_KEY,
    JSON.stringify({
      contractId: 'rain',
      location: 'market',
      createdTime: Date.now(),
    })
  )
  await comeFrom('/create')
  await (
    await openLandingPage()
  )(member)
  assert.deepEqual(went, [])
})
