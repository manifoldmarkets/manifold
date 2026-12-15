import * as assert from 'node:assert/strict'
import { afterEach, it, mock } from 'node:test'
import { createElement, useContext } from 'react'

import { APIError } from 'common/api/utils'
import {
  ClientMessage,
  ServerMessage,
  WS_ACK_CODES,
} from 'common/api/websockets'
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
  'client-common/hooks/use-api-subscription',
  'web/components/auth-context',
  'web/lib/supabase/db',
  'web/lib/supabase/users',
  'web/lib/util/local',
  'web/hooks/use-save-visits',
]
let close: () => void
const originalSocket = globalThis.WebSocket

afterEach(async () => {
  await unmountAll()
  restoreModules()
  reload(...modules)
  globalThis.WebSocket = originalSocket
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
    firstIdentify?: 'refused' | 'pending' | 'rate-limited'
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
  const identities: string[] = []
  const realtime: (string | null)[] = []
  const headers: Record<string, string> = {}
  let visits: string[] = []
  const noop = () => undefined
  mock.method(console, 'error', noop)

  // Exercise the real client's identify frames and backoff without a network.
  let finishIdentify: () => void = noop
  const closeSocket = mock.fn()
  class TestSocket {
    static OPEN = 1
    readyState = TestSocket.OPEN
    onmessage?: (event: { data: string }) => void
    close = closeSocket
    send(data: string) {
      const frame = JSON.parse(data) as ClientMessage
      if (frame.type !== 'identify' || !frame.uid) throw new Error(data)
      identities.push(frame.uid)
      const failure =
        identities.length === 1 ? options.firstIdentify : undefined
      const ack: ServerMessage<'ack'> = {
        type: 'ack',
        txid: frame.txid,
        success: !failure,
        error: failure ? 'refused' : undefined,
        code:
          failure &&
          (failure === 'rate-limited'
            ? WS_ACK_CODES.rateLimited
            : WS_ACK_CODES.unverified),
      }
      const reply = () => this.onmessage?.({ data: JSON.stringify(ack) })
      if (failure === 'pending') finishIdentify = reply
      else reply()
    }
  }
  Object.assign(globalThis, { WebSocket: TestSocket })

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
    identities,
    closeSocket,
    finishIdentify: () => finishIdentify(),
    realtime,
    headers,
    alerts,
    privateSubscriptions,
    context: () => context,
    cached: () => page.localStorage.getItem('CACHED_USER_KEY_V2'),
    visits: () => visits,
  }
}

const missing = async (): Promise<never> => {
  throw new APIError(404, 'User not found')
}

const pause = () => {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

it('creates only after a public 404, then reads private data and gets a token', async () => {
  const visits = Array.from({ length: 105 }, (_, i) => String(i))
  const f = await mount({
    publicRead: missing,
    visits,
    firstIdentify: 'refused',
  })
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
  assert.deepEqual(f.identities, ['new', 'new'])
})

it('retries an early identify even if its refusal arrives after signup', async () => {
  const f = await mount({ publicRead: missing, firstIdentify: 'pending' })
  await settled(() => f.change('new'))
  assert.deepEqual(f.identities, ['new'])
  await settled(f.finishIdentify)
  assert.deepEqual(f.identities, ['new', 'new'])
})

it('respects an identify rate limit even after signup', async () => {
  const f = await mount({ publicRead: missing, firstIdentify: 'rate-limited' })
  await settled(() => f.change('new'))
  assert.deepEqual(f.identities, ['new'])
})

it('keeps the current profile during a refresh and clears it while another account loads', async () => {
  const { wait, release } = pause()
  let loading = false
  const f = await mount({
    publicRead: async (id) => {
      if (loading) await wait
      return { id }
    },
  })
  await settled(() => f.change('alice'))
  loading = true
  let refresh!: Promise<void>
  await settled(() => {
    refresh = f.change('alice')
  })
  assert.equal(f.context()?.user.id, 'alice')
  assert.equal(f.context()?.privateUser.id, 'alice')
  assert.equal(f.context()?.authLoaded, true)

  let switched!: Promise<void>
  await settled(() => {
    switched = f.change('bob')
  })
  const lastCall = f.calls.at(-1)
  const whileSwitching = f.context()
  const retired = f.closeSocket.mock.callCount()
  await settled(async () => {
    release()
    await Promise.all([refresh, switched])
  })
  assert.equal(lastCall, 'user/by-id/:id')
  assert.equal(whileSwitching, undefined)
  assert.equal(retired, 1)
  assert.equal(f.context()?.user.id, 'bob')
  assert.equal(f.context()?.privateUser.id, 'bob')
  await settled(() => f.change(null))
  assert.equal(f.context(), null)
})

it('clears a previous profile even if React has not rendered it yet', async () => {
  const alice = pause()
  const bob = pause()
  const f = await mount({
    publicRead: async (id) => {
      await (id === 'alice' ? alice : bob).wait
      return { id }
    },
  })
  let first!: Promise<void>
  let second!: Promise<void>
  await settled(() => {
    first = f.change('alice')
  })
  await settled(async () => {
    alice.release()
    await first
    second = f.change('bob')
  })
  const whileSwitching = f.context()
  await settled(async () => {
    bob.release()
    await second
  })
  assert.equal(whileSwitching, undefined)
  assert.equal(f.context()?.user.id, 'bob')
})

it('keeps a committed profile on a failed refresh but forgets it on logout', async () => {
  let fail: 'profile' | 'token' | undefined
  const f = await mount({
    privateRead: async (id) => {
      if (fail === 'profile') throw new Error('offline')
      return { id }
    },
    token: async () => {
      if (fail === 'token') throw new Error('offline')
      return 'jwt-alice'
    },
  })
  await settled(() => f.change('alice'))
  const profile = f.context()
  const cached = f.cached()
  fail = 'profile'
  await settled(() => f.change('alice'))
  assert.equal(f.errors.length, 1)
  assert.deepEqual(f.context(), profile)
  assert.equal(f.cached(), cached)
  assert.equal(f.headers.Authorization, 'Bearer jwt-alice')

  await settled(() => f.change(null))
  fail = 'token'
  await settled(() => f.change('alice'))
  assert.equal(f.context(), undefined)
  assert.equal(f.cached(), null)
})

it('keeps the same profile objects when a refresh reads equal data', async () => {
  const f = await mount()
  await settled(() => f.change('alice'))
  const before = f.context()
  await settled(() => f.change('alice'))
  // Every consumer re-renders when these change identity.
  assert.equal(f.context()?.user, before?.user)
  assert.equal(f.context()?.privateUser, before?.privateUser)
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
    firstIdentify: 'refused',
    publicRead: missing,
    create: async () => {
      throw new Error('failed signup')
    },
  })
  await settled(() => f.change('new'))
  assert.equal(f.alerts.length, 1)
  assert.deepEqual(f.calls, ['user/by-id/:id', 'createuser', 'user/by-id/:id'])
  assert.equal(f.context(), undefined)
  assert.deepEqual(f.identities, ['new'])
})

for (const error of [
  new APIError(403, 'User already exists'),
  new Error('offline'),
]) {
  it(`recovers a committed signup after "${error.message}" without repeating the write`, async () => {
    let created = false
    const f = await mount({
      firstIdentify: 'refused',
      publicRead: async (id) => (created ? { id } : missing()),
      create: async () => {
        created = true
        throw error
      },
    })
    await settled(() => f.change('new'))
    assert.deepEqual(f.calls, [
      'user/by-id/:id',
      'createuser',
      'user/by-id/:id',
      'me/private',
      'getsupabasetoken',
    ])
    assert.equal(f.context()?.user.id, 'new')
    assert.equal(f.context()?.authLoaded, true)
    assert.deepEqual(f.errors, [])
    assert.deepEqual(f.identities, ['new', 'new'])
  })
}

it('stops if the signup recovery read returns a different uid', async () => {
  let reads = 0
  const f = await mount({
    firstIdentify: 'refused',
    publicRead: async () => (++reads === 1 ? missing() : { id: 'other' }),
    create: async () => {
      throw new Error('offline')
    },
  })
  await settled(() => f.change('new'))
  assert.deepEqual(f.calls, ['user/by-id/:id', 'createuser', 'user/by-id/:id'])
  assert.equal(f.errors.length, 1)
  assert.equal(f.context(), undefined)
  assert.deepEqual(f.identities, ['new'])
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

for (const failedRead of ['publicRead', 'privateRead', 'token'] as const) {
  it(`clears the provisional profile after bounded ${failedRead} retries`, async () => {
    let count = 0
    const f = await mount({
      cachedUser: 'existing',
      [failedRead]: async () => {
        count++
        throw new Error('offline')
      },
    })
    assert.equal(f.context()?.user.id, 'existing')
    assert.equal(f.context()?.authLoaded, false)
    assert.ok(f.cached())
    await settled(() => f.change('existing'))
    assert.equal(count, 3)
    assert.equal(f.errors.length, 1)
    assert.equal(f.context(), undefined)
    assert.equal(f.cached(), null)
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
    const { wait, release } = pause()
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
    assert.deepEqual(f.identities, ['alice', 'bob'])
    assert.deepEqual(f.native, ['bob'])
    assert.equal(f.context()?.user.id, 'bob')
    assert.deepEqual(f.realtime, ['jwt-bob'])
    assert.equal(f.headers.Authorization, 'Bearer jwt-bob')
  })
}

it('retries a transient token failure before committing the account', async () => {
  let count = 0
  const f = await mount({
    token: async () => {
      if (++count === 1) throw new Error('unavailable')
      return 'valid'
    },
  })
  await settled(() => f.change('alice'))
  assert.equal(count, 2)
  assert.equal(f.headers.Authorization, 'Bearer valid')
  assert.equal(f.context()?.authLoaded, true)
  assert.deepEqual(f.errors, [])
})

it('treats an empty JWT as a failed token read', async () => {
  const f = await mount({ token: async () => '' })
  await settled(() => f.change('alice'))
  assert.equal(f.calls.filter((path) => path === 'getsupabasetoken').length, 3)
  assert.equal(f.context(), undefined)
  assert.equal(f.headers.Authorization, undefined)
  assert.equal(f.errors.length, 1)
})

it('keeps a valid same-user token on refresh failure but clears it on switch', async () => {
  let count = 0
  const f = await mount({
    token: async () => {
      if (++count > 1) throw new Error('unavailable')
      return 'valid'
    },
  })
  await settled(() => f.change('alice'))
  await settled(() => f.change('alice'))
  assert.equal(count, 4)
  assert.equal(f.headers.Authorization, 'Bearer valid')
  assert.equal(f.context()?.authLoaded, true)
  assert.deepEqual(f.errors, [])
  await settled(() => f.change('bob'))
  assert.equal(count, 7)
  assert.equal(f.context(), undefined)
  assert.equal(f.errors.length, 1)
  assert.ok(!f.native.includes('bob'))
  assert.equal(f.headers.Authorization, undefined)
  assert.deepEqual(f.realtime, ['valid', null])
})
