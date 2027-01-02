// What the next account in the same tab sees of the last one's. From web/:
//   node -r ./test-register.cjs --test components/reset-on-account-change.test.tsx
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { useContext, useEffect } from 'react'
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

type FirebaseUser = {
  uid: string
  toJSON: () => object
  getIdToken: () => Promise<string>
} | null
const nothing = () => undefined

const auth: { currentUser: FirebaseUser } = { currentUser: null }
let tokenListeners: ((user: FirebaseUser) => unknown)[] = []
// Answers for whoever is signed in when asked, once `answers` lets it.
let calls: string[] = []
let answers: Promise<unknown> = Promise.resolve()

standIn({
  'firebase/auth': {
    onIdTokenChanged: (_auth: unknown, listener: () => unknown) => {
      tokenListeners.push(listener)
      return nothing
    },
  },
  'web/lib/firebase/users': { auth, firebaseLogout: async () => {} },
  'web/lib/api/api': {
    api: async (path: string) => {
      const uid = auth.currentUser?.uid
      calls.push(`${path} as ${uid}`)
      await answers
      return { key: `key of ${uid}` }
    },
    getSupabaseToken: async () => ({ jwt: 'token' }),
  },
  'web/lib/supabase/db': { updateSupabaseAuth: nothing },
  'web/lib/supabase/users': {
    getUserSafe: async (id: string) => ({ id }),
    getPrivateUser: async () => ({ id: auth.currentUser!.uid }),
  },
  'web/lib/util/cookie': { setCookie: nothing, getCookie: nothing },
  'web/lib/util/device-token': { ensureDeviceToken: nothing },
  'web/lib/native/native-messages': {
    nativePassUsers: nothing,
    nativeSetStreak: nothing,
    nativeSignOut: nothing,
  },
  'web/hooks/use-user': {
    useWebsocketUser: nothing,
    useWebsocketPrivateUser: nothing,
  },
  'web/hooks/use-save-visits': { getSavedContractVisitsLocally: nothing },
  'react-hot-toast': { default: { success: nothing, error: nothing } },
  'web/components/layout/row': {},
  'web/components/widgets/token-number': {},
  'client-common/hooks/use-api-subscription': {
    setWebsocketFirebaseUser: nothing,
    setWebsocketLocalUser: nothing,
  },
})

let page: ReturnType<typeof openPage>
// What the page showed, in order, and how often it started from nothing.
let shown: (string | undefined)[] = []
let starts = 0
let saveNote: (note: string) => void

const open = async () => {
  const { AuthContext, AuthProvider } = await import('./auth-context')
  const { ResetOnAccountChange } = await import('./reset-on-account-change')
  const { useAPIGetter } = await import('web/hooks/use-api-getter')
  const { usePersistentInMemoryState } = await import(
    'client-common/hooks/use-persistent-in-memory-state'
  )
  const Settings = () => {
    const { data } = useAPIGetter('me/api-key', {}) as {
      data?: { key: string }
    }
    const [note, setNote] = usePersistentInMemoryState('', 'note')
    useEffect(() => {
      starts++
      saveNote = setNote
    }, [])
    shown.push([data?.key, note].filter(Boolean).join(', '))
    return null
  }
  // Like most pages, this one shows an account's things only to someone signed in.
  const Page = () => (useContext(AuthContext) ? <Settings /> : null)
  await mountComponent(() => (
    <AuthProvider>
      <ResetOnAccountChange>
        <Page />
      </ResetOnAccountChange>
    </AuthProvider>
  ))
}
const signIn = (id: string | null) =>
  settled(async () => {
    auth.currentUser = id
      ? {
          uid: id,
          toJSON: () => ({ uid: id, stsTokenManager: {} }),
          getIdToken: async () => 'token',
        }
      : null
    await Promise.all(tokenListeners.map((listen) => listen(auth.currentUser)))
  })

// Once without a page: some of its imports would look for a real one.
before(() => import('./auth-context'))
const openIn = (opts: Parameters<typeof openPage>[0] = {}) => {
  page = openPage(opts)
  // These hold on to the page's storage, to a module that does, or to what
  // the last test read.
  reload(
    'web/lib/util/local',
    'web/lib/native/is-native',
    'client-common/hooks/use-api-getter',
    'client-common/hooks/use-persistent-in-memory-state',
    'web/hooks/use-api-getter',
    'web/components/reset-on-account-change',
    'web/components/auth-context'
  )
}
beforeEach(() => {
  openIn()
  auth.currentUser = null
  tokenListeners = []
  calls = []
  answers = Promise.resolve()
  shown = []
  starts = 0
})
afterEach(async () => {
  await unmountAll()
  page.close()
})
after(restoreModules)

for (const [how, between] of [
  ['after a sign-out', true],
  ['straight after', false],
] as const) {
  test(`the next account gets its own answers, ${how}`, async () => {
    await open()
    await signIn('alice')
    await settled(() => saveNote('note of alice'))
    assert.equal(shown.at(-1), 'key of alice, note of alice')

    shown = []
    if (between) await signIn(null)
    await signIn('bob')
    assert.equal(shown.at(-1), 'key of bob')
    assert.doesNotMatch(shown.join(), /alice/)
  })

  test(`an answer still on its way isn't kept for the next account, ${how}`, async () => {
    let arrive = nothing as () => void
    answers = new Promise<void>((resolve) => (arrive = resolve))
    await open()
    await signIn('alice')
    const saveAlicesNote = saveNote
    if (between) await signIn(null)
    await signIn('bob')
    await settled(() => {
      saveAlicesNote('note of alice')
      arrive()
    })
    assert.equal(shown.at(-1), 'key of bob')
    assert.doesNotMatch(shown.join(), /alice/)

    // Nor for a page opened later.
    await unmountAll()
    shown = []
    await open()
    await signIn('bob')
    assert.equal(shown.at(-1), 'key of bob')
    assert.doesNotMatch(shown.join(), /alice/)
  })
}

test('the app handing over another account clears what was saved', async () => {
  page.close()
  openIn({
    bridge: makeBridge().bridge,
    localStorage: { 'is-native': 'true', 'native-platform': 'ios' },
  })
  const kept = {
    'is-native': 'true',
    'native-platform': 'ios',
    'browse-browser-id-v2': 'this browser',
    'firebase:authUser:key:[DEFAULT]': 'bob',
  }
  await open()
  await signIn('alice')
  localStorage.setItem('draft', 'by alice')
  for (const [key, value] of Object.entries(kept))
    localStorage.setItem(key, value)
  await signIn('bob')
  assert.equal(localStorage.getItem('draft'), null)
  for (const [key, value] of Object.entries(kept))
    assert.equal(localStorage.getItem(key), value)
  assert.doesNotMatch(JSON.stringify(page.localStorage.dump()), /alice/)
})

test('a tab that slept through a sign-out keeps what the next account saved', async () => {
  await open()
  await signIn('alice')
  await settled(() => saveNote('note of alice'))
  // Meanwhile, in another tab: alice signs out, bob signs in and writes.
  localStorage.clear()
  localStorage.setItem('draft', 'by bob')
  shown = []
  await signIn('bob')
  assert.equal(localStorage.getItem('draft'), 'by bob')
  assert.equal(shown.at(-1), 'key of bob')
  assert.doesNotMatch(shown.join(), /alice/)
  assert.doesNotMatch(JSON.stringify(page.localStorage.dump()), /alice/)
})

test('signing in and refreshing the token start nothing again', async () => {
  await open()
  localStorage.setItem('saved', 'a referral')
  await signIn('alice')
  await settled(() => saveNote('note of alice'))
  await signIn('alice')
  assert.equal(starts, 1)
  assert.match(shown.at(-1)!, /note of alice/)
  assert.equal(localStorage.getItem('saved'), 'a referral')
  assert.deepEqual(calls, ['me/api-key as alice'])
})
