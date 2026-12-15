import * as assert from 'node:assert/strict'
import { afterEach, it, mock } from 'node:test'
import { createElement, useContext } from 'react'

import { APIError } from 'common/api/utils'
import * as time from 'common/util/time'
import type { AuthUser } from './auth-context'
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

const modules = [
  'web/components/auth-context',
  'web/lib/supabase/db',
  'web/lib/supabase/users',
  'web/lib/util/local',
  'web/hooks/use-save-visits',
]
let close: () => void

afterEach(async () => {
  await unmountAll()
  restoreModules()
  reload(...modules)
  close()
  mock.restoreAll()
})

type Identity = { uid: string } | null
type Profile = { id: string }
const mount = async (
  options: {
    publicRead?: (id: string) => Promise<Profile>
    privateRead?: (id: string) => Promise<Profile>
    create?: (id: string) => Promise<Profile>
    token?: (id: string) => Promise<string>
    visits?: string[]
    cachedUser?: string
    inApp?: boolean
  } = {}
) => {
  const alerts: string[] = []
  const privateSubscriptions: string[] = []
  const cached = { id: options.cachedUser }
  const page = openPage({
    bridge: options.inApp ? makeBridge().bridge : undefined,
    setUp: (window) => {
      window.alert = (message: string) => alerts.push(message)
    },
    localStorage: {
      'contract-visits': JSON.stringify(options.visits ?? []),
      CACHED_USER_KEY_V2: JSON.stringify({ user: cached, privateUser: cached }),
    },
  })
  close = page.close
  const auth = { currentUser: null as Identity }
  const listeners: ((user: Identity) => Promise<void>)[] = []
  const calls: string[] = []
  const errors: string[] = []
  const native: string[] = []
  const realtime: (string | null)[] = []
  const headers: Record<string, string> = {}
  let visits: string[] = []
  const noop = () => undefined
  mock.method(console, 'error', noop)
  standIn({
    'firebase/auth': {
      onIdTokenChanged: (_: unknown, fn: (user: Identity) => Promise<void>) => {
        listeners.push(fn)
        return noop
      },
    },
    'web/lib/firebase/users': { auth },
    'web/lib/util/cookie': { getCookie: noop, setCookie: noop },
    'web/lib/util/device-token': { ensureDeviceToken: () => 'device' },
    'web/lib/native/native-messages': {
      nativePassUsers: (data: string) =>
        native.push(JSON.parse(data).fbUser.uid),
      nativeSetStreak: noop,
      nativeSignOut: noop,
    },
    'web/hooks/use-user': {
      useWebsocketUser: noop,
      useWebsocketPrivateUser: (uid?: string) => {
        if (uid) privateSubscriptions.push(uid)
      },
    },
    'client-common/hooks/use-api-subscription': {
      setWebsocketFirebaseUser: noop,
    },
    'web/components/widgets/token-number': { TokenNumber: noop },
    'react-hot-toast': { error: (message: string) => errors.push(message) },
    'common/util/time': {
      ...time,
      sleep: async () => {},
    },
    'common/supabase/utils': {
      createClient: () => ({
        rest: { headers },
        realtime: { setAuth: (token: string | null) => realtime.push(token) },
      }),
    },
    'web/lib/api/api': {
      APIError,
      api: async (path: string, params?: Profile) => {
        calls.push(path)
        if (path === 'user/by-id/:id' && params)
          return options.publicRead?.(params.id) ?? params
        if (path === 'me/private') {
          const id = auth.currentUser!.uid
          return options.privateRead?.(id) ?? { id }
        }
        throw new Error(`Unexpected route ${path}`)
      },
      createUser: async (params: { visitedContractIds: string[] }) => {
        calls.push('createuser')
        visits = params.visitedContractIds
        const id = auth.currentUser!.uid
        return {
          user: (await options.create?.(id)) ?? { id },
          privateUser: { id },
        }
      },
      getSupabaseToken: async () => {
        calls.push('getsupabasetoken')
        const id = auth.currentUser!.uid
        return { jwt: (await options.token?.(id)) ?? `jwt-${id}` }
      },
    },
  })
  const { AuthProvider, AuthContext } = await import('./auth-context')
  let context: AuthUser
  const Consumer = () => {
    context = useContext(AuthContext)
    return null
  }
  await mountComponent(() =>
    // AuthProvider's props type requires children.
    // eslint-disable-next-line react/no-children-prop
    createElement(AuthProvider, {
      children: createElement(Consumer),
      serverUser: options.cachedUser ? undefined : null,
    })
  )
  const change = async (uid: string | null) => {
    const user = uid && {
      uid,
      toJSON: () => ({ uid, stsTokenManager: {} }),
      getIdToken: async () => 'id-token',
    }
    auth.currentUser = user || null
    await Promise.all(listeners.map((fn) => fn(auth.currentUser)))
  }
  return {
    change,
    calls,
    errors,
    native,
    realtime,
    headers,
    alerts,
    privateSubscriptions,
    context: () => context,
    visits: () => visits,
  }
}

const missing = async (): Promise<never> => {
  throw new APIError(404, 'User not found')
}

it('creates only after a public 404, then reads private data and gets a token', async () => {
  const visits = Array.from({ length: 105 }, (_, i) => String(i))
  const f = await mount({ publicRead: missing, visits })
  await settled(() => f.change('new'))
  assert.deepEqual(f.calls, [
    'user/by-id/:id',
    'createuser',
    'me/private',
    'getsupabasetoken',
  ])
  assert.deepEqual(f.visits(), visits.slice(-100))
  assert.equal(f.headers.Authorization, 'Bearer jwt-new')
  assert.equal(f.context()?.authLoaded, true)
})

it('retries a transient private read without signing up again', async () => {
  let count = 0
  const f = await mount({
    privateRead: async (id) => {
      if (++count === 1) throw new APIError(503, 'busy')
      return { id }
    },
  })
  await settled(() => f.change('existing'))
  assert.equal(count, 2)
  assert.ok(!f.calls.includes('createuser'))
  assert.equal(f.context()?.privateUser.id, 'existing')
})

it('waits for the public read before starting cached-user private subscriptions', async () => {
  const f = await mount({ cachedUser: 'old' })
  assert.deepEqual(f.privateSubscriptions, [])
  await settled(() => f.change('new'))
  assert.deepEqual(f.privateSubscriptions, ['new'])
})

it('shows a signup error in the app even on its waiting page without a toaster', async () => {
  const f = await mount({
    inApp: true,
    publicRead: missing,
    create: async () => {
      throw new Error('failed signup')
    },
  })
  await settled(() => f.change('new'))
  assert.equal(f.alerts.length, 1)
  assert.deepEqual(f.calls, ['user/by-id/:id', 'createuser'])
  assert.equal(f.context(), undefined)
})

it('does not install a token or pass a mismatched private profile to native', async () => {
  const f = await mount({ privateRead: async () => ({ id: 'other' }) })
  await settled(() => f.change('existing'))
  assert.equal(f.headers.Authorization, undefined)
  assert.deepEqual(f.native, [])
  assert.equal(f.errors.length, 1)
})

it('recovers from a public 5xx before asking for private data', async () => {
  let count = 0
  const f = await mount({
    publicRead: async (id) => {
      if (++count === 1) throw new APIError(503, 'busy')
      return { id }
    },
  })
  await settled(() => f.change('existing'))
  assert.deepEqual(f.calls, [
    'user/by-id/:id',
    'user/by-id/:id',
    'me/private',
    'getsupabasetoken',
  ])
  assert.equal(f.context()?.authLoaded, true)
})

for (const failedRead of ['publicRead', 'privateRead'] as const) {
  it(`surfaces a persistent ${failedRead} failure after bounded retries`, async () => {
    let count = 0
    const f = await mount({
      [failedRead]: async () => {
        count++
        throw new Error('offline')
      },
    })
    await settled(() => f.change('existing'))
    assert.equal(count, 3)
    assert.equal(f.errors.length, 1)
    assert.ok(!f.calls.includes('createuser'))
    assert.equal(f.headers.Authorization, undefined)
    assert.deepEqual(f.native, [])
  })
}

it('a private 404 cannot trigger signup for an existing user', async () => {
  const f = await mount({ privateRead: missing })
  await settled(() => f.change('existing'))
  assert.ok(!f.calls.includes('createuser'))
  assert.equal(f.errors.length, 1)
})

for (const stage of ['publicRead', 'create', 'privateRead', 'token'] as const) {
  it(`drops a stale ${stage} after an account switch`, async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const f = await mount({
      publicRead: async (id) => {
        if (id === 'alice' && stage === 'publicRead') await wait
        if (id === 'alice' && (stage === 'publicRead' || stage === 'create'))
          return missing()
        return { id }
      },
      create: async (id) => {
        if (stage === 'create') await wait
        return { id }
      },
      privateRead: async (id) => {
        if (id === 'alice' && stage === 'privateRead') await wait
        return { id }
      },
      token: async (id) => {
        if (id === 'alice' && stage === 'token') await wait
        return `jwt-${id}`
      },
    })
    let pending!: Promise<void>
    await settled(() => {
      pending = f.change('alice')
    })
    const earlyToken = f.calls.includes('getsupabasetoken')
    await settled(() => f.change('bob'))
    const before = f.calls.length
    await settled(async () => {
      release()
      await pending
    })
    if (stage === 'publicRead' || stage === 'create')
      assert.equal(earlyToken, false)
    assert.equal(f.calls.length, before)
    assert.deepEqual(f.native, ['bob'])
    assert.equal(f.context()?.user.id, 'bob')
    assert.deepEqual(f.realtime, ['jwt-bob'])
    assert.equal(f.headers.Authorization, 'Bearer jwt-bob')
  })
}

it('keeps a valid same-user token on refresh failure but clears it on switch', async () => {
  let first = true
  const f = await mount({
    token: async () => {
      if (!first) throw new Error('unavailable')
      first = false
      return 'valid'
    },
  })
  await settled(() => f.change('alice'))
  await settled(() => f.change('alice'))
  assert.equal(f.headers.Authorization, 'Bearer valid')
  await settled(() => f.change('bob'))
  assert.equal(f.headers.Authorization, undefined)
  assert.deepEqual(f.realtime, ['valid', null])
})
