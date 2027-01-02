import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { forEach } from 'lodash'
import { createElement, useLayoutEffect } from 'react'

import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')
const token = (sub: unknown, iat = 1, exp?: unknown) =>
  `${encode({ alg: 'HS256' })}.${encode({ sub, iat, exp })}.c2ln`

type TestContext = { after: typeof test.after; mock: typeof test.mock }

const setup = async (t: TestContext, error?: Error) => {
  const { close } = openPage()
  t.after(async () => {
    await unmountAll()
    restoreModules()
    reload('web/lib/supabase/db', 'web/components/chat/public-chat')
    close()
  })

  const chat = {
    userId: 'alice' as string | undefined,
    channelId: 'public',
    messages: [{}],
  }
  const headers: { Authorization?: string } = {}
  const writes: { table: string; row: unknown; authorization?: string }[] = []
  const toastError = t.mock.fn()
  standIn({
    'common/envs/constants': { ENV_CONFIG: {} },
    'common/supabase/utils': {
      ...(await import('common/supabase/utils')),
      createClient: () => ({
        rest: { headers },
        realtime: { setAuth: () => undefined },
        from: (table: string) => ({
          insert: async (row: unknown) => {
            writes.push({ table, row, authorization: headers.Authorization })
            return { error }
          },
        }),
      }),
    },
    'web/hooks/use-user': {
      useUser: () => (chat.userId ? { id: chat.userId } : undefined),
    },
    'web/hooks/use-is-mobile': { useIsMobile: () => false },
    'web/hooks/use-public-chat-messages': {
      usePublicChat: () => chat.messages,
    },
    'web/hooks/use-user-supabase': { useUsersInStore: () => [] },
    'web/lib/supabase/chat-messages': {
      usePaginatedScrollingMessages: () => ({ messages: chat.messages }),
      useGroupedMessages: () => [],
    },
    // Run the real chat's effects without mounting the editor or the feed.
    'web/components/layout/col': { Col: () => null },
    'web/components/widgets/editor': { useTextEditor: () => null },
    'web/components/widgets/loading-indicator': {},
    'web/components/chat/chat-message': {},
    'web/components/buttons/button': { Button: () => null },
    'web/components/comments/comment-input': {
      CommentInputTextArea: () => null,
    },
    'web/lib/firebase/users': {},
    'web/lib/service/analytics': {},
    'web/lib/api/api': {},
    'react-hot-toast': { toast: { error: toastError } },
  })
  const { updateSupabaseAuth, useSupabaseAuthUserId } = await import(
    'web/lib/supabase/db'
  )
  const { PublicChat } = await import('./public-chat')
  const Chat = () => createElement(PublicChat, { channelId: chat.channelId })
  const install = (jwt?: string) => settled(() => updateSupabaseAuth(jwt))
  return {
    Chat,
    chat,
    writes,
    headers,
    install,
    updateSupabaseAuth,
    useSupabaseAuthUserId,
    toastError,
  }
}

const mountSubject = async (t: TestContext) => {
  const { useSupabaseAuthUserId, install, headers } = await setup(t)
  let subject: string | undefined
  await mountComponent(function Subject() {
    subject = useSupabaseAuthUserId()
    return null
  })
  return { subject: () => subject, install, headers }
}

test('the Supabase hook follows the installed subject across switches and logout', async (t) => {
  const { subject, install, headers } = await mountSubject(t)
  assert.equal(subject(), undefined)
  await install(token('alice'))
  assert.equal(subject(), 'alice')
  // This payload uses the URL-safe base64 alphabet and a multi-byte character.
  await install(token('bob-🤔'))
  assert.equal(subject(), 'bob-🤔')
  await install()
  assert.equal(subject(), undefined)
  assert.equal(headers.Authorization, undefined)
})

forEach(
  {
    'no payload': 'bad',
    'a malformed payload': 'header.not-json.c2ln',
    'an extra segment': token('alice') + '.extra',
    'an empty subject': token(''),
    'a numeric subject': token(123),
    'no subject': token(undefined),
  },
  (invalid, reason) => {
    test(`a token with ${reason} clears readiness`, async (t) => {
      const { subject, install } = await mountSubject(t)
      await install(token('alice'))
      assert.equal(subject(), 'alice')
      await install(invalid)
      assert.equal(subject(), undefined)
    })
  }
)

test('cached messages wait for a matching JWT, then mark seen once without another message', async (t) => {
  const { Chat, chat, install, writes } = await setup(t)
  chat.userId = undefined
  const { rerender } = await mountComponent(Chat)
  chat.userId = 'alice'
  chat.messages.push({})
  await rerender()
  assert.equal(writes.length, 0)
  await install(token('bob'))
  assert.equal(writes.length, 0)
  await install(token('alice'))
  assert.deepEqual(writes, [
    {
      table: 'user_seen_chats',
      row: { user_id: 'alice', channel_id: 'public' },
      authorization: `Bearer ${token('alice')}`,
    },
  ])
  await install(token('alice', 2))
  await rerender()
  assert.equal(writes.length, 1)
  await install()
  chat.messages.push({})
  await rerender()
  assert.equal(writes.length, 1)
})

test('cached messages wait for a fresh JWT after the tab sleeps past expiry', async (t) => {
  const { Chat, install, writes } = await setup(t)
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  await install(token('alice', 1, 2))
  now = 3000
  await mountComponent(Chat)
  assert.equal(writes.length, 0)

  const fresh = token('alice', 3, 4)
  await install(fresh)
  assert.deepEqual(
    writes.map((write) => write.authorization),
    [`Bearer ${fresh}`]
  )
})

test('refreshing a valid JWT for the same user does not mark seen again', async (t) => {
  const { Chat, install, writes } = await setup(t)
  t.mock.method(Date, 'now', () => 2000)
  await install(token('alice', 1, 3))
  await mountComponent(Chat)
  assert.equal(writes.length, 1)
  await install(token('alice', 2, 4))
  assert.equal(writes.length, 1)
})

test('a JWT expiring between render and the seen effect waits for refresh', async (t) => {
  const { Chat, chat, install, writes } = await setup(t)
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  await install(token('alice', 1, 2))
  const { rerender } = await mountComponent(function Expire() {
    useLayoutEffect(() => {
      if (chat.messages.length === 2) now = 2000
    })
    return createElement(Chat)
  })
  chat.messages.push({})
  await rerender()
  assert.equal(writes.length, 1)
  await install(token('alice', 2, 3))
  assert.equal(writes.length, 2)
})

test('a nonnumeric expiry leaves the subject usable', async (t) => {
  const { subject, install } = await mountSubject(t)
  await install(token('alice', 1, '2'))
  assert.equal(subject(), 'alice')
})

test('seen follows changes to the profile, channel and message count', async (t) => {
  const { Chat, chat, install, writes } = await setup(t)
  await install(token('bob'))
  const { rerender } = await mountComponent(Chat)
  assert.equal(writes.length, 0)
  chat.userId = 'bob'
  await rerender()
  chat.channelId = ''
  await rerender()
  chat.channelId = 'tv'
  await rerender()
  chat.messages.push({})
  await rerender()
  assert.deepEqual(
    writes.map((write) => write.row),
    [
      { user_id: 'bob', channel_id: 'public' },
      { user_id: 'bob', channel_id: 'tv' },
      { user_id: 'bob', channel_id: 'tv' },
    ]
  )
})

test('a JWT arriving between render and the seen effect records just one row', async (t) => {
  const { Chat, updateSupabaseAuth, writes } = await setup(t)
  await mountComponent(function SignIn() {
    useLayoutEffect(() => updateSupabaseAuth(token('alice')), [])
    return createElement(Chat)
  })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].authorization, `Bearer ${token('alice')}`)
})

test('logout between render and the seen effect cancels the write', async (t) => {
  const { Chat, install, updateSupabaseAuth, writes } = await setup(t)
  await install(token('alice'))
  await mountComponent(function SignOut() {
    useLayoutEffect(() => updateSupabaseAuth(), [])
    return createElement(Chat)
  })
  assert.equal(writes.length, 0)
})

test('a failed seen insert is caught and logged without a toast', async (t) => {
  const error = new Error('insert denied')
  const { Chat, install, writes, toastError } = await setup(t, error)
  const log = t.mock.method(
    console,
    'error',
    (..._args: unknown[]) => undefined
  )
  await install(token('alice'))
  await mountComponent(Chat)
  assert.equal(writes.length, 1)
  assert.equal(log.mock.calls.length, 1)
  assert.ok(log.mock.calls[0].arguments.includes(error))
  assert.equal(toastError.mock.calls.length, 0)
})
