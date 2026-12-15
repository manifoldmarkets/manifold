import * as assert from 'node:assert/strict'
import { afterEach, it, mock } from 'node:test'
import { createElement, useContext } from 'react'

import { APIError } from 'common/api/utils'
import { APIRealtimeClient } from 'common/api/websocket-client'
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
  'client-common/hooks/use-websocket-user',
  'web/components/auth-context',
  'web/lib/native/is-native',
  'web/lib/supabase/db',
  'web/lib/supabase/users',
  'web/lib/util/local',
  'web/hooks/use-save-visits',
  'web/hooks/use-user',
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
type Profile = { id: string; blockedContractIds?: string[] }
const mount = async (
  options: {
    publicRead?: (id: string) => Promise<Profile>
    privateRead?: (id: string) => Promise<Profile>
    create?: (id: string) => Promise<Profile>
    token?: (id: string) => Promise<string>
    visits?: string[]
    cachedUser?: string
    inApp?: boolean
    livePrivate?: boolean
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
  const nativeSignOut = mock.fn()
  const nativeProfiles: Profile[] = []
  const identities: string[] = []
  const realtime: (string | null)[] = []
  const headers: Record<string, string> = {}
  let visits: string[] = []
  const noop = () => undefined
  mock.method(console, 'error', noop)

  // Exercise the real client's identify frames and backoff without a network.
  let finishIdentify: () => void = noop
  const sockets: TestSocket[] = []
  const closeSocket = mock.fn()
  class TestSocket {
    static OPEN = 1
    readyState = TestSocket.OPEN
    onmessage?: (event: { data: string }) => void
    close = closeSocket
    constructor() {
      sockets.push(this)
    }
    receive(message: ServerMessage) {
      this.onmessage?.({ data: JSON.stringify(message) })
    }
    send(data: string) {
      const frame = JSON.parse(data) as ClientMessage
      if (frame.type === 'subscribe' || frame.type === 'unsubscribe') {
        this.receive({ type: 'ack', txid: frame.txid, success: true })
        return
      }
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
      const reply = () => this.receive(ack)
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
      nativePassUsers: (data: string) => {
        const { fbUser, privateUser } = JSON.parse(data)
        native.push(fbUser.uid)
        nativeProfiles.push(privateUser)
      },
      nativeSetStreak: noop,
      nativeSignOut,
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
  const hooks = await import('client-common/hooks/use-websocket-user')
  standIn({
    'web/lib/supabase/groups': {},
    'client-common/hooks/use-websocket-user': {
      ...hooks,
      useWebsocketUser: noop,
      useWebsocketPrivateUser: options.livePrivate
        ? hooks.useWebsocketPrivateUser
        : (uid?: string) => {
            if (uid) privateSubscriptions.push(uid)
          },
    },
  })
  const { AuthProvider, AuthContext } = await import('./auth-context')
  // Each tab has its own provider and Firebase observers, but shares storage.
  const mountTab = async (serverUser?: null) => {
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
        serverUser,
      })
    )
    const observers = listeners.splice(0)
    const change = async (uid: string | null) => {
      const user = uid && {
        uid,
        toJSON: () => ({ uid, stsTokenManager: {} }),
        getIdToken: async () => 'id-token',
      }
      auth.currentUser = user || null
      await Promise.all(observers.map((fn) => fn(auth.currentUser)))
    }
    return { change, context: () => context }
  }
  return {
    ...(await mountTab(options.cachedUser ? undefined : null)),
    mountTab,
    setVisible: (visible: boolean) => {
      Object.assign(page.document, { hidden: !visible })
      page.document.deliver('visibilitychange', {})
    },
    nativeSignOut,
    calls,
    errors,
    native,
    nativeProfiles,
    storage: page.localStorage,
    identities,
    closeSocket,
    finishIdentify: () => finishIdentify(),
    broadcast: (uid: string) =>
      sockets.at(-1)!.receive({
        type: 'broadcast',
        topic: `private-user/${uid}`,
        data: {},
      }),
    realtime,
    headers,
    alerts,
    privateSubscriptions,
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

for (const signup of ['created', 'recovered']) {
  it(`refreshes the ${signup} profile once when a delayed identify succeeds`, async () => {
    let created = false
    let blockedContractIds: string[] = []
    const f = await mount({
      livePrivate: true,
      firstIdentify: 'pending',
      publicRead: async (id) => (created ? { id } : missing()),
      create: async (id) => {
        created = true
        if (signup === 'recovered') throw new Error('lost response')
        return { id }
      },
      privateRead: async (id) => ({ id, blockedContractIds }),
    })
    await settled(() => f.change('new'))
    assert.deepEqual(f.identities, ['new'])
    assert.equal(f.context()?.authLoaded, true)
    assert.deepEqual(f.context()?.privateUser.blockedContractIds, [])
    const before = f.calls.length
    // The server filtered this broadcast while identification was pending.
    blockedContractIds = ['market']
    await settled(f.finishIdentify)
    assert.deepEqual(f.identities, ['new', 'new'])
    assert.deepEqual(f.calls.slice(before), ['me/private'])
    assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['market'])
  })
}

it('refreshes on confirmation even after another notification for the same uid', async () => {
  let created = false
  let blockedContractIds: string[] = []
  const f = await mount({
    livePrivate: true,
    firstIdentify: 'pending',
    publicRead: async (id) => (created ? { id } : missing()),
    create: async (id) => {
      created = true
      return { id }
    },
    privateRead: async (id) => ({ id, blockedContractIds }),
  })
  await settled(() => f.change('new'))
  await settled(() => f.change('new'))
  const before = f.calls.length
  blockedContractIds = ['market']
  await settled(f.finishIdentify)
  assert.deepEqual(f.identities, ['new', 'new'])
  assert.deepEqual(f.calls.slice(before), ['me/private'])
  assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['market'])
})

it('refreshes on confirmation when another tab created the profile', async () => {
  const setUser = mock.method(APIRealtimeClient.prototype, 'setUser')
  let blockedContractIds: string[] = []
  const f = await mount({
    livePrivate: true,
    firstIdentify: 'refused',
    privateRead: async (id) => ({ id, blockedContractIds }),
  })
  await settled(() => f.change('new'))
  assert.ok(!f.calls.includes('createuser'))
  const client = setUser.mock.calls[0].this
  assert.ok(client instanceof APIRealtimeClient)
  const before = f.calls.length
  blockedContractIds = ['market']
  const later = Date.now() + 60_000
  mock.method(Date, 'now', () => later)
  await settled(() => client.syncIdentity())
  assert.deepEqual(f.identities, ['new', 'new'])
  assert.deepEqual(f.calls.slice(before), ['me/private'])
  assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['market'])
})

it('does not repeat the confirmation read when a concurrent signup recovers', async () => {
  const loser = pause()
  let attempts = 0
  const f = await mount({
    livePrivate: true,
    firstIdentify: 'pending',
    publicRead: async (id) => (attempts < 2 ? missing() : { id }),
    create: async (id) => {
      if (++attempts === 2) return { id }
      await loser.wait
      throw new Error('already created')
    },
  })
  let recovery!: Promise<void>
  await settled(() => {
    recovery = f.change('new')
  })
  await settled(() => f.change('new'))
  assert.equal(attempts, 2)
  const before = f.calls.length
  await settled(f.finishIdentify)
  assert.deepEqual(f.calls.slice(before), ['me/private'])
  await settled(async () => {
    loser.release()
    await recovery
  })
  assert.deepEqual(f.native, ['new', 'new'])
  assert.deepEqual(f.calls.slice(before + 1), [
    'user/by-id/:id',
    'me/private',
    'getsupabasetoken',
  ])
})

for (const next of ['an account switch', 'a token refresh', 'a broadcast']) {
  it(`drops a post-signup private read overtaken by ${next}`, async () => {
    const delayed = pause()
    let reads = 0
    const f = await mount({
      livePrivate: true,
      firstIdentify: 'pending',
      publicRead: async (id) => (reads ? { id } : missing()),
      privateRead: async (id) => {
        const read = ++reads
        if (read === 3) await delayed.wait
        return { id, blockedContractIds: [String(read)] }
      },
    })
    await settled(() => f.change('new'))
    await settled(f.finishIdentify)
    assert.equal(reads, 3)
    const uid = next === 'an account switch' ? 'bob' : 'new'
    if (next === 'a broadcast') await settled(() => f.broadcast(uid))
    else await settled(() => f.change(uid))
    const latest = f.context()?.privateUser
    assert.equal(latest?.id, uid)
    assert.deepEqual(latest?.blockedContractIds, [String(reads)])
    await settled(delayed.release)
    assert.equal(f.context()?.privateUser, latest)
  })
}

it('keeps the identified profile when the initial subscription read finishes last', async () => {
  const initial = pause()
  let reads = 0
  const f = await mount({
    livePrivate: true,
    firstIdentify: 'pending',
    publicRead: missing,
    privateRead: async (id) => {
      const read = ++reads
      if (read === 2) await initial.wait
      return { id, blockedContractIds: read === 3 ? ['market'] : [] }
    },
  })
  await settled(() => f.change('new'))
  await settled(f.finishIdentify)
  await settled(initial.release)
  assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['market'])
})

it('respects an identify rate limit and refreshes once per confirmed socket', async () => {
  const setUser = mock.method(APIRealtimeClient.prototype, 'setUser')
  const f = await mount({
    livePrivate: true,
    publicRead: missing,
    firstIdentify: 'rate-limited',
  })
  await settled(() => f.change('new'))
  assert.deepEqual(f.identities, ['new'])
  assert.equal(f.calls.filter((path) => path === 'me/private').length, 2)
  const client = setUser.mock.calls[0].this
  assert.ok(client instanceof APIRealtimeClient)
  const before = f.calls.length
  const later = Date.now() + 60_000
  mock.method(Date, 'now', () => later)
  await settled(() => client.syncIdentity())
  assert.deepEqual(f.calls.slice(before), ['me/private'])
  await settled(() =>
    client.setUser({ uid: 'new', getToken: async () => 'refreshed' })
  )
  assert.deepEqual(f.identities, ['new', 'new', 'new'])
  assert.deepEqual(f.calls.slice(before), ['me/private'])
  client.connect()
  await settled(() => client.syncIdentity())
  assert.deepEqual(f.identities, ['new', 'new', 'new', 'new'])
  assert.deepEqual(f.calls.slice(before), ['me/private', 'me/private'])
})

it('uses the initial subscription read when the server already identified the user', async () => {
  const setUser = mock.method(APIRealtimeClient.prototype, 'setUser')
  const f = await mount({ livePrivate: true, publicRead: missing })
  await settled(() => f.change('new'))
  assert.deepEqual(f.identities, ['new'])
  assert.equal(f.calls.filter((path) => path === 'me/private').length, 2)
  const client = setUser.mock.calls[0].this
  assert.ok(client instanceof APIRealtimeClient)
  client.connect()
  await settled(() => client.syncIdentity())
  assert.deepEqual(f.identities, ['new', 'new'])
  assert.equal(f.calls.filter((path) => path === 'me/private').length, 3)
})

it('keeps a successful initial read when the following broadcast read fails', async () => {
  const initial = pause()
  let reads = 0
  const f = await mount({
    livePrivate: true,
    privateRead: async (id) => {
      if (++reads === 1) return { id, blockedContractIds: [] }
      if (reads === 3) throw new APIError(503, 'busy')
      await initial.wait
      return { id, blockedContractIds: ['market'] }
    },
  })
  await settled(() => f.change('alice'))
  assert.equal(reads, 2)
  await settled(() => f.broadcast('alice'))
  assert.equal(reads, 3)
  await settled(initial.release)
  assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['market'])
})

it('keeps the newer auth read when a visibility read lands during JWT loading', async () => {
  const visible = pause()
  const jwt = pause()
  let reads = 0
  const f = await mount({
    livePrivate: true,
    privateRead: async (id) => {
      const read = ++reads
      if (read === 3) await visible.wait
      return { id, blockedContractIds: read === 4 ? ['market'] : [] }
    },
    token: async () => {
      if (reads === 4) await jwt.wait
      return 'token'
    },
  })
  await settled(() => f.change('alice'))
  await settled(() => f.setVisible(false))
  await settled(() => f.setVisible(true))
  assert.equal(reads, 3)
  let refresh!: Promise<void>
  await settled(() => {
    refresh = f.change('alice')
  })
  assert.equal(reads, 4)
  await settled(visible.release)
  await settled(async () => {
    jwt.release()
    await refresh
  })
  assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['market'])
  assert.deepEqual(f.nativeProfiles.at(-1)?.blockedContractIds, ['market'])
})

it('orders an auth retry after a broadcast that preceded the retry', async () => {
  const failed = pause()
  let reads = 0
  const f = await mount({
    livePrivate: true,
    privateRead: async (id) => {
      if (++reads === 3) {
        await failed.wait
        throw new APIError(503, 'busy')
      }
      return { id, blockedContractIds: [String(reads)] }
    },
  })
  await settled(() => f.change('alice'))
  let refresh!: Promise<void>
  await settled(() => {
    refresh = f.change('alice')
  })
  await settled(() => f.broadcast('alice'))
  assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['4'])
  await settled(async () => {
    failed.release()
    await refresh
  })
  assert.deepEqual(f.context()?.privateUser.blockedContractIds, ['5'])
  assert.deepEqual(f.nativeProfiles.at(-1)?.blockedContractIds, ['5'])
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

it('cannot hydrate Alice on reload while Bob is still loading', async () => {
  const bob = pause()
  const f = await mount({
    cachedUser: 'alice',
    publicRead: async (id) => {
      if (id === 'bob') await bob.wait
      return { id }
    },
  })
  assert.equal(f.context()?.privateUser.id, 'alice')
  let pending!: Promise<void>
  await settled(() => {
    pending = f.change('bob')
  })
  assert.equal(f.context(), undefined)
  const reloaded = await f.mountTab()
  assert.equal(reloaded.context(), undefined)
  assert.equal(f.cached(), null)
  await settled(async () => {
    bob.release()
    await pending
  })
  assert.equal(f.context()?.privateUser.id, 'bob')
})

it('removes a different cached account even on a same-uid notification', async () => {
  const f = await mount()
  await settled(() => f.change('bob'))
  const alice = { id: 'alice' }
  f.storage.setItem(
    'CACHED_USER_KEY_V2',
    JSON.stringify({ user: alice, privateUser: alice })
  )
  await settled(async () => {
    const refresh = f.change('bob')
    assert.equal(f.cached(), null)
    await refresh
  })
  assert.equal(f.context()?.privateUser.id, 'bob')
})

it('does not let an unreadable cache interrupt an account switch', async () => {
  const f = await mount()
  await settled(() => f.change('alice'))
  f.storage.setItem('CACHED_USER_KEY_V2', '{')
  await settled(() => f.change('bob'))
  assert.equal(f.context()?.privateUser.id, 'bob')
  assert.equal(f.headers.Authorization, 'Bearer jwt-bob')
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

for (const token of ['failed', 'delayed']) {
  it(`discards a refresh with a ${token} token across logout and same-account sign-in`, async () => {
    const old = pause()
    const fresh = pause()
    let stage = 'initial'
    const f = await mount({
      privateRead: async (id) => {
        if (stage === 'refresh' && token === 'failed') await old.wait
        return { id }
      },
      token: async () => {
        if (stage === 'refresh') {
          if (token === 'failed') throw new Error('offline')
          await old.wait
          return 'stale'
        }
        if (stage === 'reentry') await fresh.wait
        return stage
      },
    })
    await settled(() => f.change('alice'))
    stage = 'refresh'
    let refresh!: Promise<void>
    await settled(() => {
      refresh = f.change('alice')
    })
    await settled(() => f.change(null))
    stage = 'reentry'
    let reentry!: Promise<void>
    await settled(() => {
      reentry = f.change('alice')
    })
    await settled(async () => {
      old.release()
      await refresh
    })
    assert.equal(f.headers.Authorization, undefined)
    assert.deepEqual(f.realtime, ['initial', null])
    assert.equal(f.context(), undefined)
    assert.deepEqual(f.native, ['alice'])
    assert.deepEqual(f.errors, [])
    await settled(async () => {
      fresh.release()
      await reentry
    })
    assert.equal(f.headers.Authorization, 'Bearer reentry')
    assert.equal(f.context()?.authLoaded, true)
  })
}

for (const stage of ['signup', 'private read']) {
  it(`does not retry or report a stale ${stage} failure after switching away and back`, async () => {
    const delayed = pause()
    let first = true
    const fail = async () => {
      await delayed.wait
      throw new Error('lost response')
    }
    const f = await mount({
      publicRead: async (id) =>
        first && stage === 'signup' ? missing() : { id },
      create: fail,
      privateRead: async (id) => (first ? fail() : { id }),
    })
    let pending!: Promise<void>
    await settled(() => {
      pending = f.change('alice')
    })
    first = false
    await settled(() => f.change('bob'))
    await settled(() => f.change('alice'))
    const before = f.calls.length
    await settled(async () => {
      delayed.release()
      await pending
    })
    assert.equal(f.calls.length, before)
    assert.deepEqual(f.native, ['bob', 'alice'])
    assert.deepEqual(f.errors, [])
  })
}

for (const update of ['changed', 'repeated']) {
  it(`keeps a ${update} private update during token retries in context and native`, async () => {
    const retry = pause()
    let attempts = 0
    let blockedContractIds = update === 'changed' ? [] : ['market']
    const f = await mount({
      livePrivate: true,
      privateRead: async (id) => ({ id, blockedContractIds }),
      token: async () => {
        if (++attempts === 2) throw new Error('offline')
        if (attempts === 3) await retry.wait
        return String(attempts)
      },
    })
    await settled(() => f.change('alice'))
    blockedContractIds = []
    let refresh!: Promise<void>
    await settled(() => {
      refresh = f.change('alice')
    })
    assert.equal(attempts, 3)
    blockedContractIds = ['market']
    await settled(() => f.broadcast('alice'))
    const updated = f.context()?.privateUser
    assert.deepEqual(updated?.blockedContractIds, ['market'])
    await settled(async () => {
      retry.release()
      await refresh
    })
    assert.equal(f.context()?.privateUser, updated)
    assert.deepEqual(f.nativeProfiles.at(-1), updated)
    assert.equal(f.headers.Authorization, 'Bearer 3')
  })
}

it('preserves a new referral when a second tab processes logout late', async () => {
  const f = await mount()
  await settled(() => f.change('alice'))
  const second = await f.mountTab()
  await settled(() => second.change('alice'))
  f.storage.setItem('device-token', 'alice-device')
  await settled(() => f.change(null))
  assert.equal(f.storage.getItem('device-token'), null)
  f.storage.setItem('CACHED_REFERRAL_KEY', 'referrer')
  await settled(() => second.change(null))
  assert.equal(f.storage.getItem('CACHED_REFERRAL_KEY'), 'referrer')
  assert.equal(f.nativeSignOut.mock.callCount(), 2)
})

it('cleans up after a committed sign-in even if the profile cache is gone', async () => {
  const f = await mount()
  await settled(() => f.change('alice'))
  f.storage.removeItem('CACHED_USER_KEY_V2')
  f.storage.setItem('device-token', 'alice-device')
  await settled(() => f.change(null))
  assert.equal(f.storage.getItem('device-token'), null)
})

it('rotates the device token after a signup whose credentials never load', async () => {
  const f = await mount({
    publicRead: missing,
    token: async () => {
      throw new Error('offline')
    },
  })
  f.storage.setItem('device-token', 'new-device')
  await settled(() => f.change('new'))
  assert.ok(f.calls.includes('createuser'))
  assert.equal(f.context(), undefined)
  await settled(() => f.change(null))
  assert.equal(f.storage.getItem('device-token'), null)
})

it('leaves the sign-in marker to the tab that created the account', async () => {
  let created = false
  const f = await mount({
    publicRead: async (id) => (created ? { id } : missing()),
    create: async () => {
      // Another tab won the signup.
      created = true
      throw new APIError(403, 'User already exists')
    },
    token: async () => {
      throw new Error('offline')
    },
  })
  await settled(() => f.change('new'))
  assert.deepEqual(f.calls.slice(0, 3), [
    'user/by-id/:id',
    'createuser',
    'user/by-id/:id',
  ])
  assert.equal(f.storage.getItem('manifold-signed-in'), null)
})

it('keeps a referral when a first sign-in fails before committing', async () => {
  const f = await mount({ privateRead: missing })
  f.storage.setItem('CACHED_REFERRAL_KEY', 'referrer')
  await settled(() => f.change('alice'))
  await settled(() => f.change(null))
  assert.equal(f.storage.getItem('CACHED_REFERRAL_KEY'), 'referrer')
  assert.equal(f.nativeSignOut.mock.callCount(), 1)
})

it('cleans up after a failed cached load but preserves anonymous referral info', async () => {
  const f = await mount({ cachedUser: 'alice', privateRead: missing })
  f.storage.setItem('device-token', 'alice-device')
  f.storage.setItem('referral-complete', 'true')
  await settled(() => f.change('alice'))
  assert.equal(f.cached(), null)
  assert.equal(f.storage.getItem('device-token'), 'alice-device')
  await settled(() => f.change(null))
  assert.equal(f.storage.getItem('device-token'), null)
  assert.equal(f.storage.getItem('referral-complete'), null)
  f.storage.setItem('CACHED_REFERRAL_KEY', 'referrer')
  await settled(() => f.change(null))
  assert.equal(f.storage.getItem('CACHED_REFERRAL_KEY'), 'referrer')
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
