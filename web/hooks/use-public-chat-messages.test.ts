// Each chat remembers its own newest message. From web/:
//   node -r ./test-register.cjs --test hooks/use-public-chat-messages.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import type { ChatMessage } from 'common/chat-message'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const message = (id: number, channel_id: string) => ({
  id,
  channel_id,
  created_time: new Date(id * 1000).toISOString(),
})

let page: ReturnType<typeof openPage>
let table: ReturnType<typeof message>[]
let asked: string[]
let broadcast: () => void

// Answers the hook's one query from `table`, newest first.
const from = () => {
  let rows = [...table].reverse()
  let channel = ''
  const query = {
    select: () => query,
    order: () => query,
    eq: (_: string, id: string) => {
      channel = id
      rows = rows.filter((row) => row.channel_id === id)
      return query
    },
    gt: (_: string, id: number) => {
      asked.push(`${channel} after ${id}`)
      rows = rows.filter((row) => row.id > id)
      return query
    },
    limit: async (count: number) => ({ data: rows.slice(0, count) }),
  }
  return query
}

const open = (storage?: Record<string, string>) => {
  page = openPage({ localStorage: storage })
  reload('web/lib/util/local', 'web/hooks/use-persistent-local-state')
  reload('web/hooks/use-public-chat-messages')
}

beforeEach(() => {
  asked = []
  // The second stream's messages are older than the first one's.
  table = [
    message(101, 'tv-12'),
    message(102, 'tv-12'),
    message(201, 'tv-11'),
    message(202, 'tv-11'),
  ]
  standIn({
    'web/lib/supabase/db': { db: { from } },
    'client-common/hooks/use-api-subscription': {
      useApiSubscription: (options: { onBroadcast: () => void }) => {
        broadcast = options.onBroadcast
      },
    },
  })
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
})

// Opens a chat, as the only one on the page, and returns what it shows.
const visit = async (channelId: string) => {
  await unmountAll()
  const { usePublicChat } = await import('./use-public-chat-messages')
  let messages: ChatMessage[] | undefined
  await mountComponent(() => {
    messages = usePublicChat(channelId, 100)
    return null
  })
  return () => messages?.map((m) => Number(m.id))
}

test("a stream's chat shows its messages after another stream's was read", async () => {
  open()
  assert.deepEqual((await visit('tv-11'))(), [202, 201])
  assert.deepEqual((await visit('tv-12'))(), [102, 101])
  // Opened again, each asks only for what is new to it.
  asked = []
  table.push(message(301, 'tv-12'))
  const shown = await visit('tv-12')
  assert.deepEqual(shown(), [301, 102, 101])
  table.push(message(302, 'tv-12'))
  await settled(broadcast)
  assert.deepEqual(shown(), [302, 301, 102, 101])
  assert.deepEqual((await visit('tv-11'))(), [202, 201])
  assert.deepEqual(asked.slice(0, 1), ['tv-12 after 102'])
  assert.deepEqual(asked.slice(-1), ['tv-11 after 202'])
})

test('a chat left empty by the shared id gets its messages back', async () => {
  open({
    'public-chat-newest-id': '202',
    'public-chat-messages-100-v2-tv-12': '[]',
  })
  // The saved id isn't read yet by the first thing a page load draws.
  await visit('tv-10')
  assert.deepEqual((await visit('tv-12'))(), [102, 101])
})
