// What can be tried again after adding or awarding a bounty failed. It needs the jsdom that
// the script tests use, and is skipped without it. Run from web/:
//   node -r ./test-register.cjs --test components/contract/bounty-retry.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as React from 'react'
import { APIError } from 'common/api/utils'
import type { ContractComment } from 'common/comment'
import type { BountiedQuestionContract } from 'common/contract'
import type { User } from 'common/user'
import { restoreModules, standIn } from 'web/lib/native/test-page'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime'

// React 19 keeps act on 'react'; the installed type package predates that.
const { act } = React as unknown as {
  act: (run: () => Promise<void>) => Promise<void>
}

const contract = { id: 'c', creatorId: 'me', bountyLeft: 300 }
const me = { id: 'me', balance: 1000 } as User
const PlainModal = (props: { open: boolean; children: React.ReactNode }) =>
  props.open ? <section>{props.children}</section> : null

test(
  'a refused bounty can be tried again, not a lost one',
  { skip },
  async (t) => {
    let fail: Error | undefined
    let sent = 0
    standIn({
      'web/hooks/use-user': { useUser: () => me },
      'web/hooks/use-portfolio-history': {
        useCurrentPortfolio: () => undefined,
      },
      'web/lib/api/api': {
        api: async () => {
          sent++
          if (fail) throw fail
        },
        APIError,
      },
      'next/link': { __esModule: true, default: () => null },
      'web/components/layout/modal': { Modal: PlainModal, MODAL_CLASS: '' },
    })
    t.after(restoreModules)
    // Loaded before there is a window: some of it would start browser clients.
    const { AddBountyButton, AwardBountyButton } = await import(
      './bountied-question'
    )

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { window } = new (require(jsdomPath).JSDOM)('<main></main>')
    t.after(() => window.close())
    Object.assign(globalThis, { window, document: window.document })
    const { createRoot } = await import('react-dom/client')
    const main: HTMLElement = window.document.querySelector('main')

    const button = (text: string) => {
      const all = Array.from(main.querySelectorAll('button'))
      const found = all.find((b) => b.textContent === text)
      assert.ok(found, `${text} is on screen`)
      return found
    }
    const press = (text: string) => act(async () => button(text).click())
    const type = (value: string) =>
      act(async () => {
        const input = main.querySelector('input')
        const { set } = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value'
        )!
        set!.call(input, value)
        input!.dispatchEvent(new window.Event('input', { bubbles: true }))
      })
    const message = () => main.querySelector('[role=alert]')?.textContent
    const isOpen = () => !!main.querySelector('section')

    for (const [name, shown] of [
      [
        'Add',
        <AddBountyButton
          key="add"
          contract={contract as BountiedQuestionContract}
        />,
      ],
      [
        'Award',
        <AwardBountyButton
          key="award"
          contract={contract as BountiedQuestionContract}
          comment={{ id: 'comment', userName: 'Ada' } as ContractComment}
          onAward={() => undefined}
          user={me}
          disabled={false}
        />,
      ],
    ] as const) {
      const root = createRoot(main)
      await act(async () => root.render(shown))
      await press(`${name} bounty`)

      // Too much is refused here, before anything is sent.
      sent = 0
      await type('5000')
      assert.ok(message())
      assert.equal(button(`${name} Ṁ5,000`).disabled, true)

      await type('100')
      assert.equal(message(), undefined)
      fail = new APIError(403, 'No bounty left')
      await press(`${name} Ṁ100`)
      assert.equal(message(), 'No bounty left')
      assert.equal(button(`${name} Ṁ100`).disabled, false, `${name} again`)

      // Another amount is checked again, also after a refusal.
      await type('5000')
      assert.equal(button(`${name} Ṁ5,000`).disabled, true)
      await type('100')

      fail = undefined
      await press(`${name} Ṁ100`)
      assert.equal(sent, 2)
      assert.equal(isOpen(), false)
      await act(async () => root.unmount())

      // No answer, or an error after paying: the mana may be gone already.
      for (const e of [
        new Error('Failed to fetch'),
        new APIError(500, 'Oops'),
      ]) {
        const again = createRoot(main)
        await act(async () => again.render(shown))
        await press(`${name} bounty`)
        await type('100')
        fail = e
        await press(`${name} Ṁ100`)
        assert.match(message() ?? '', /may have gone through/)
        assert.equal(button(`${name} Ṁ100`).disabled, true)
        await type('50')
        assert.equal(button(`${name} Ṁ50`).disabled, true, `${name} once only`)
        await act(async () => again.unmount())
      }
    }
  }
)
