// node:test suite for confirmedEmpty in useSortedPrivateMessageMemberships,
// which the message page uses to say "Chat not found". It must never be true,
// even for one render, for a chat the user is in. In CI it runs through
// use-private-messages.test.cjs (root `yarn test:web-native`).

import { after, afterEach, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const HOOK = 'web/hooks/use-private-messages'
const NONE = { channels: [], memberIdsByChannelId: {} }
const chat = (id: number) => ({
  channels: [{ channel_id: id }],
  memberIdsByChannelId: { [id]: ['someone'] },
})

let closePage: (() => void) | undefined
let answers: Record<number, (memberships: object) => void>

// Shows chat `id`, and records confirmedEmpty for each render of each chat.
const openChat = async (id: number, stored?: object) => {
  const key = `private-message-memberships-me-${id}-v1`
  closePage = openPage({
    localStorage: stored ? { [key]: JSON.stringify(stored) } : {},
  }).close
  reload(HOOK, 'web/hooks/use-persistent-local-state', 'web/lib/util/local')
  const { useSortedPrivateMessageMemberships } = await import(HOOK)
  const renders: Record<number, boolean[]> = {}
  let current = id
  const { rerender } = await mountComponent(() => {
    const result = useSortedPrivateMessageMemberships('me', 1, current)
    ;(renders[current] ??= []).push(result.confirmedEmpty)
    return null
  })
  const goTo = (next: number) => {
    current = next
    return rerender()
  }
  return { renders, goTo }
}

const answer = (id: number, memberships: object) =>
  settled(() => answers[id](memberships))

beforeEach(() => {
  answers = {}
  standIn({
    'web/lib/supabase/private-messages': {
      getSortedChatMessageChannels: (_limit: number, id: number) =>
        new Promise((resolve) => (answers[id] = resolve)),
    },
    'web/lib/api/api': {},
    'web/lib/service/analytics': {},
    'web/hooks/use-api-getter': {},
    'client-common/hooks/use-api-subscription': {},
  })
})

afterEach(async () => {
  await unmountAll()
  closePage?.()
  closePage = undefined
})

after(() => {
  restoreModules()
  reload(HOOK)
})

describe('confirmedEmpty', () => {
  it('is true once the server says the user is not in the chat', async () => {
    const { renders } = await openChat(1)
    assert.equal(renders[1].at(-1), false)
    await answer(1, NONE)
    assert.equal(renders[1].at(-1), true)
  })

  it('ignores a stored copy from before the user was in the chat', async () => {
    const { renders } = await openChat(1, NONE)
    await answer(1, chat(1))
    assert.ok(!renders[1].includes(true))
  })

  it('does not carry over to the next chat', async () => {
    const { renders, goTo } = await openChat(1)
    await answer(1, NONE)
    await goTo(2)
    await answer(2, chat(2))
    assert.ok(!renders[2].includes(true))
  })

  it('ignores a late answer for the previous chat', async () => {
    const { renders, goTo } = await openChat(1)
    await goTo(2)
    await answer(1, NONE)
    await answer(2, chat(2))
    assert.ok(!renders[2].includes(true))
  })

  it('stays true when the previous chat is found late', async () => {
    const { renders, goTo } = await openChat(1)
    await goTo(2)
    await answer(2, NONE)
    await answer(1, chat(1))
    assert.equal(renders[2].at(-1), true)
  })
})
