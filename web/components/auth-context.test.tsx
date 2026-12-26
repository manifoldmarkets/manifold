// When the components that read the signed-in user render again. From web/:
//   node -r ./test-register.cjs --test components/auth-context.test.tsx
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { memo } from 'react'
import {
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
let broadcast: (balance: number) => void
let reads = 0
let loadPrivateUser: () => Promise<object | null>
let makeAccount: () => Promise<object>
let errors: unknown[] = []

class FakeAPIError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

const profile = (id: string) => ({ id, name: 'Someone', balance: 100 })
const privateProfile = (id: string) => ({ id, blockedUserIds: [] })

standIn({
  'firebase/auth': {
    onIdTokenChanged: (_auth: unknown, listener: () => unknown) => {
      tokenListeners.push(listener)
      return nothing
    },
  },
  'web/lib/firebase/users': { auth, firebaseLogout: async () => {} },
  'web/lib/api/api': {
    api: async (_path: string, { id }: { id: string }) => {
      reads++
      return profile(id)
    },
    APIError: FakeAPIError,
    createUser: () => makeAccount(),
    getSupabaseToken: async () => null,
  },
  'web/lib/supabase/db': { updateSupabaseAuth: nothing },
  'web/lib/supabase/groups': {},
  'web/lib/supabase/users': {
    getUserSafe: async (id: string) => profile(id),
    getPrivateUserIfExists: () => loadPrivateUser(),
    getPrivateUserSafe: async () => privateProfile(auth.currentUser!.uid),
  },
  'web/lib/util/cookie': { setCookie: nothing, getCookie: nothing },
  'web/lib/util/device-token': { ensureDeviceToken: nothing },
  'web/lib/native/native-messages': {
    nativePassUsers: nothing,
    nativeSetStreak: nothing,
    nativeSignOut: nothing,
  },
  'web/hooks/use-save-visits': { getSavedContractVisitsLocally: nothing },
  'react-hot-toast': {
    __esModule: true,
    default: {
      success: nothing,
      dismiss: nothing,
      error: (message: unknown) => errors.push(message),
    },
  },
  'web/components/buttons/button': { Button: nothing },
  'web/components/layout/row': { Row: nothing },
  'web/components/widgets/token-number': {},
  'client-common/hooks/use-api-subscription': {
    useApiSubscription: ({ topics, onBroadcast }: any) => {
      if (topics[0].startsWith('user/'))
        broadcast = (balance) =>
          onBroadcast({ data: { user: { id: topics[0].slice(5), balance } } })
    },
    setWebsocketFirebaseUser: nothing,
    setWebsocketLocalUser: nothing,
  },
})

let page: ReturnType<typeof openPage>
let shown: (string | null | undefined)[] = []

const open = async () => {
  const { AuthProvider } = await import('./auth-context')
  const { useUser } = await import('web/hooks/use-user')
  const Reader = memo(() => {
    const user = useUser()
    shown.push(user ? `${user.id} ${user.balance}` : user)
    return null
  })
  return mountComponent(() => (
    <AuthProvider>
      <Reader />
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
const setHidden = (hidden: boolean) =>
  settled(() => {
    Object.assign(page.document, { hidden })
    page.document.dispatchEvent(new Event('visibilitychange'))
  })

// Once without a page: some of its imports would look for a real one.
before(() => import('./auth-context'))
beforeEach(() => {
  page = openPage()
  Object.assign(page.document, { hidden: false })
  // These hold on to the page's storage, or to a module that does.
  reload(
    'web/lib/util/local',
    'web/lib/native/is-native',
    'web/components/auth-context',
    'web/hooks/use-user'
  )
  auth.currentUser = null
  tokenListeners = []
  shown = []
  reads = 0
  errors = []
  loadPrivateUser = async () => privateProfile(auth.currentUser!.uid)
  makeAccount = async () => {
    throw new Error('made an account')
  }
})
afterEach(async () => {
  await unmountAll()
  page.close()
})
after(restoreModules)

test('coming back to the tab renders nothing again if the user is the same', async () => {
  await open()
  await signIn('me')
  assert.equal(shown.at(-1), 'me 100')

  shown = []
  reads = 0
  await setHidden(true)
  await setHidden(false)
  assert.equal(reads, 1)
  assert.deepEqual(shown, [])
})

test('a change to the user, a sign-out and a new account still show', async () => {
  await open()
  assert.deepEqual(shown, [undefined])
  await signIn('me')
  await settled(() => broadcast(90))
  assert.equal(shown.at(-1), 'me 90')
  await signIn(null)
  assert.equal(shown.at(-1), null)
  await signIn('other')
  assert.equal(shown.at(-1), 'other 100')
})

test('signing out clears what was saved, also after the cached user was lost', async () => {
  await open()
  await signIn('me')
  localStorage.clear()
  localStorage.setItem('saved', 'by this user')
  await signIn(null)
  assert.equal(localStorage.getItem('saved'), null)
})

test('someone who never signed in keeps what was saved', async () => {
  await open()
  localStorage.setItem('saved', 'a referral')
  await signIn(null)
  assert.equal(localStorage.getItem('saved'), 'a referral')
  assert.equal(shown.at(-1), null)
})

// The message is a row: the words, then the button.
const messageOf = (error: any) => error.props.children[0]

test('an account that fails to load says so, and is not taken for a new one', async () => {
  await open()
  let made = 0
  makeAccount = async () => {
    made++
    throw new FakeAPIError(403, 'User already exists')
  }
  loadPrivateUser = async () => {
    throw new FakeAPIError(500, 'Internal server error')
  }
  await signIn('me')
  assert.equal(made, 0)
  assert.equal(errors.length, 1)
  assert.equal(messageOf(errors[0]), 'Your account failed to load.')

  loadPrivateUser = async () => privateProfile('me')
  await signIn('me')
  assert.equal(shown.at(-1), 'me 100')
  assert.equal(errors.length, 1)
})

test('a failed token refresh says nothing: the account is already here', async () => {
  await open()
  await signIn('me')
  loadPrivateUser = async () => {
    throw new FakeAPIError(500, 'Internal server error')
  }
  await signIn('me')
  assert.equal(shown.at(-1), 'me 100')
  assert.deepEqual(errors, [])
})

test('a refused sign-up shows the reason', async () => {
  await open()
  loadPrivateUser = async () => null
  makeAccount = async () => {
    throw new FakeAPIError(403, 'Account creation is not available')
  }
  await signIn('new')
  assert.deepEqual(errors.map(messageOf), ['Account creation is not available'])
})
