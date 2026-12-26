// What is said when the balance goes up while the page is open. From web/:
//   node -r ./test-register.cjs --test components/balance-toast.test.tsx
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import * as React from 'react'
import {
  mountComponent,
  openPage,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const nothing = () => undefined
const auth = {
  currentUser: {
    uid: 'me',
    toJSON: () => ({ uid: 'me', stsTokenManager: {} }),
    getIdToken: async () => 'token',
  },
}
const TokenNumber = () => null
const listeners: ((user: object) => unknown)[] = []
const toasts: React.ReactElement[] = []
let broadcast: (balances: { balance?: number; cashBalance?: number }) => void

standIn({
  'firebase/auth': {
    onIdTokenChanged: (_auth: unknown, listener: () => unknown) => {
      listeners.push(listener)
      return nothing
    },
  },
  'web/lib/firebase/users': { auth, firebaseLogout: nothing },
  'web/lib/api/api': {
    api: async () => ({ id: 'me', balance: 100, cashBalance: 5 }),
    APIError: Error,
    getSupabaseToken: async () => null,
  },
  'web/lib/supabase/db': { updateSupabaseAuth: nothing },
  'web/lib/util/cookie': { setCookie: nothing, getCookie: nothing },
  'web/lib/util/device-token': { ensureDeviceToken: nothing },
  'web/lib/native/native-messages': {
    nativePassUsers: nothing,
    nativeSetStreak: nothing,
  },
  'web/hooks/use-save-visits': { getSavedContractVisitsLocally: nothing },
  'react-hot-toast': {
    __esModule: true,
    default: {
      success: (message: React.ReactElement) => toasts.push(message),
      dismiss: nothing,
    },
  },
  'web/components/layout/row': { Row: nothing },
  'web/components/widgets/token-number': { TokenNumber },
  'client-common/hooks/use-api-subscription': {
    useApiSubscription: ({ topics, onBroadcast }: any) => {
      if (topics[0] === 'user/me')
        broadcast = (balances) =>
          onBroadcast({ data: { user: { id: 'me', ...balances } } })
    },
    setWebsocketFirebaseUser: nothing,
    setWebsocketLocalUser: nothing,
  },
})

// The amounts in the toasts since the last look.
const received = () =>
  toasts.splice(0).map((toast) => {
    const amounts: [string, number][] = []
    const look = (node: React.ReactNode) =>
      React.Children.forEach(node, (child) => {
        if (!React.isValidElement<any>(child)) return
        const { coinType, amount, children } = child.props
        if (child.type === TokenNumber)
          amounts.push([coinType, Number(amount.toFixed(2))])
        look(children)
      })
    look(toast)
    return Object.fromEntries(amounts)
  })

// Once without a page: some of its imports would look for a real one.
before(() => import('./auth-context'))
after(restoreModules)

test('gains are announced, but not less than 1 mana', async (t) => {
  const page = openPage()
  t.after(async () => {
    await unmountAll()
    page.close()
  })
  Object.assign(page.document, { hidden: false })
  const { AuthProvider } = await import('./auth-context')
  await mountComponent(() => <AuthProvider>{null}</AuthProvider>)
  await settled(async () => {
    await Promise.all(listeners.map((listen) => listen(auth.currentUser)))
  })
  assert.deepEqual(received(), [])

  const change = async (balances: {
    balance?: number
    cashBalance?: number
  }) => {
    await settled(() => broadcast(balances))
    return received()
  }
  // A perp order: it is held, then a little is given back.
  assert.deepEqual(await change({ balance: 62.9 }), [])
  assert.deepEqual(await change({ balance: 63.1 }), [])
  // As floats this is a little less than 1.
  assert.deepEqual(await change({ balance: 64.1 }), [{ MANA: 1 }])
  assert.deepEqual(await change({ balance: 114.1 }), [{ MANA: 50 }])
  // Sweepcash has cents.
  assert.deepEqual(await change({ balance: 114.3, cashBalance: 5.5 }), [
    { CASH: 0.5 },
  ])
  assert.deepEqual(await change({ balance: 116.3, cashBalance: 6.5 }), [
    { MANA: 2, CASH: 1 },
  ])
})
