// Picking a person from search results without a mouse: in a new message and
// in the payment window. It needs the jsdom that the script tests use, and is
// skipped without it. Run from web/:
//   node -r ./test-register.cjs --test components/pick-person.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import * as React from 'react'
import type { DisplayUser } from 'common/api/user-types'
import type { User } from 'common/user'
import { restoreModules, standIn } from 'web/lib/native/test-page'

const jsdomPath = join(
  __dirname,
  '../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime'

// React 19 keeps act on 'react'; the installed type package predates that.
const { act } = React as unknown as {
  act: (run: () => Promise<void>) => Promise<void>
}

const people = ['Ada', 'Adam', 'Adele'].map(
  (name) => ({ id: name, name, username: name } as DisplayUser)
)
const Shown = (props: { open?: boolean; children?: React.ReactNode }) =>
  props.open === false ? null : props.children

let window: any
let Pickers: Record<string, React.FunctionComponent>

before(async () => {
  if (skip) return
  standIn({
    'web/lib/supabase/users': { searchUsers: async () => people },
    'web/lib/api/api': {},
    'web/hooks/use-user': { usePrivateUser: () => undefined },
    'web/hooks/use-can-send-mana': {
      useCanSendMana: () => ({ canSend: true }),
    },
    'next/router': { useRouter: () => ({}) },
    'web/components/layout/modal': { Modal: Shown },
    'web/components/widgets/avatar': { Avatar: () => null },
    'web/components/widgets/user-link': {
      UserLink: (props: { user: DisplayUser }) => props.user.name,
    },
  })
  const { default: NewMessageButton } = await import(
    './messaging/new-message-button'
  )
  const { PaymentsModal } = await import('web/pages/payments')
  const fromUser = { id: 'me' } as User
  const Payment = () => (
    <PaymentsModal fromUser={fromUser} show setShow={() => undefined} />
  )
  Pickers = { 'a new message': NewMessageButton, 'a payment': Payment }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  window = new JSDOM('<main></main>', { pretendToBeVisual: true }).window
  for (const name of [
    'window',
    'document',
    'Node',
    'Element',
    'HTMLElement',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ])
    Object.defineProperty(globalThis, name, {
      value: window[name],
      configurable: true,
    })
})
after(() => {
  restoreModules()
  window?.close()
})

for (const place of ['a new message', 'a payment']) {
  test(
    `arrows and Tab reach the people found for ${place}`,
    { skip },
    async (t) => {
      const { createRoot } = await import('react-dom/client')
      const { document } = window
      const main: HTMLElement = document.querySelector('main')
      const root = createRoot(main)
      t.after(() => act(async () => root.unmount()))
      const render = () =>
        act(async () => root.render(React.createElement(Pickers[place])))
      await render()
      const input = () => main.querySelector('input')!
      if (!input()) await act(async () => main.querySelector('button')!.click())

      const type = (text: string) =>
        act(async () => {
          input().focus()
          const { set } = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            'value'
          )!
          set!.call(input(), text)
          input().dispatchEvent(new window.Event('input', { bubbles: true }))
        })
      const press = (key: string, isComposing = false) =>
        act(async () => {
          document.activeElement.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key,
              isComposing,
              bubbles: true,
            })
          )
        })
      const at = () => document.activeElement.textContent

      await type('ad')
      await press('ArrowDown', true)
      assert.equal(document.activeElement, input())
      await press('ArrowDown')
      assert.match(at(), /^Ada(@|$)/)
      assert.equal(document.activeElement.tabIndex, 0)
      await press('ArrowDown')
      await press('ArrowDown')
      await press('ArrowDown')
      assert.match(at(), /^Adele/)
      await press('ArrowUp')
      assert.match(at(), /^Adam/)
      // The payment window is drawn again whenever your balance changes.
      await render()
      assert.match(at(), /^Adam/)
      await act(async () => document.activeElement.click())
      assert.ok(main.textContent!.includes('Adam'), 'Adam is picked')
      assert.equal(input().value, '')
      assert.equal(document.activeElement, input())

      await type('ad')
      await press('ArrowDown')
      await press('ArrowUp')
      assert.equal(document.activeElement, input())
    }
  )
}
