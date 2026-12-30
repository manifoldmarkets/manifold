// Sending the first message to someone from their profile leaves no draft of it
// in the browser, where the box would find it on the next visit. From web/:
//   node -r ./test-register.cjs --test components/messaging/send-message-button.test.tsx
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { Children, isValidElement, ReactNode } from 'react'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

const BUTTON = 'web/components/messaging/send-message-button'
const DRAFT = 'text compose-new-message-friend'

afterEach(async () => {
  await unmountAll()
  restoreModules()
})

type Input = { submit?: () => void; children?: ReactNode }

// The dialog holds plain elements, which can't be mounted here: see
// mountComponent. So this only looks for the box, and hands over its submit.
const findSubmit = (node: ReactNode): (() => void) | undefined =>
  Children.toArray(node)
    .filter((child) => isValidElement<Input>(child))
    .map(({ props }) => props.submit ?? findSubmit(props.children))
    .find((submit) => submit)

const send = async (sent: () => Promise<unknown>) => {
  const page = openPage({ localStorage: { [DRAFT]: '"hi"' } })
  let submit: (() => void) | undefined
  let cleared = 0
  const nothing = () => null
  standIn({
    'next/router': { useRouter: () => ({ push: () => {} }) },
    'web/hooks/use-user': {
      usePrivateUser: () => ({ blockedByUserIds: [] }),
    },
    'web/hooks/use-private-messages': {
      useSortedPrivateMessageMemberships: () => ({ memberIdsByChannelId: {} }),
    },
    'web/lib/firebase/users': { firebaseLogin: () => {} },
    'web/lib/api/api': {
      createPrivateMessageChannelWithUsers: async () => ({ channelId: 1 }),
      sendUserPrivateMessage: sent,
    },
    'web/components/widgets/editor': {
      getEditorLocalStorageKey: (key: string) => 'text ' + key,
      useTextEditor: () => ({
        getJSON: () => ({}),
        commands: { clearContent: () => cleared++ },
      }),
    },
    'web/components/buttons/button': { Button: nothing },
    'web/components/layout/modal': {
      Modal: ({ children }: { children: ReactNode }) => {
        submit = findSubmit(children)
        return null
      },
    },
    'web/components/layout/col': { Col: nothing },
    'web/components/layout/row': { Row: nothing },
    'web/components/widgets/avatar': { Avatar: nothing },
    'web/components/comments/comment-input': { CommentInputTextArea: nothing },
  })
  reload('web/lib/util/local', BUTTON)
  const { SendMessageButton } = await import(BUTTON)
  await mountComponent(() => (
    <SendMessageButton toUser={{ id: 'friend' }} currentUser={{ id: 'me' }} />
  ))
  assert.ok(submit, 'the box in the dialog')
  await settled(submit)
  return { draft: page.localStorage.getItem(DRAFT), cleared }
}

test('a sent message leaves no draft', async () => {
  assert.deepEqual(await send(async () => ({})), { draft: null, cleared: 1 })
})

test('a message that could not be sent is kept', async () => {
  const failed = () => Promise.reject(new Error('offline'))
  assert.deepEqual(await send(failed), { draft: '"hi"', cleared: 0 })
})
