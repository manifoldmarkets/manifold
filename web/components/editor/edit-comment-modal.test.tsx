// Saves an edited comment in a real editor, in the jsdom that
// editor-mount.test.ts uses (its top says how to install it).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { type ReactNode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ContractComment } from 'common/comment'
import type { Contract } from 'common/contract'
import type { User } from 'common/user'
import * as modal from 'web/components/layout/modal'
import * as api from 'web/lib/api/api'
import { EditCommentModal } from '../comments/edit-comment-modal'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime'

const BROWSER_GLOBALS = [
  'window',
  'self',
  'document',
  'navigator',
  'localStorage',
  'Node',
  'Element',
  'HTMLElement',
  'Text',
  'Range',
  'DOMParser',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
]

// What `find` returns, once it returns something.
const waitFor = async <T,>(what: string, find: () => T | null | undefined) => {
  for (let tries = 0; tries < 200; tries++) {
    const found = find()
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`never saw ${what}`)
}

test('the edit box closes after saving a comment', { skip }, async (t) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
    url: 'https://localhost/',
  })
  for (const name of BROWSER_GLOBALS)
    Object.defineProperty(globalThis, name, {
      value: window[name],
      configurable: true,
      writable: true,
    })
  t.after(() => window.close())
  // jsdom has no layout, and the editor asks where its cursor is.
  window.Range.prototype.getClientRects = () => [
    { left: 0, right: 0, top: 0, bottom: 0 },
  ]

  // The dialog box itself has to load in a browser. Its contents are the test.
  type ModalProps = { open: boolean; children: ReactNode }
  t.mock.method(modal, 'Modal', ({ open, children }: ModalProps) =>
    open ? <>{children}</> : null
  )
  const call = t.mock.method(api, 'call', async () => ({ success: true }))

  const text = (value: string) => ({ type: 'text', text: value })
  const mention = { type: 'mention', attrs: { id: 'a', label: 'alice' } }
  for (const [name, line] of Object.entries({
    text: [text('hello')],
    'a mention': [text('hello '), mention, text(' and more')],
  }))
    await t.test(`with ${name}`, async () => {
      call.mock.resetCalls()
      const content = {
        type: 'doc',
        content: [{ type: 'paragraph', content: line }],
      }
      const saved: unknown[] = []
      const Page = () => {
        const [open, setOpen] = useState(true)
        return open ? (
          <EditCommentModal
            comment={{ id: name, content } as ContractComment}
            contract={{ id: 'market' } as Contract}
            user={{ id: 'alice' } as User}
            setContent={(content) => saved.push(content)}
            open={open}
            setOpen={setOpen}
          />
        ) : (
          <p>closed</p>
        )
      }
      const element = window.document.createElement('div')
      window.document.body.appendChild(element)
      const root = createRoot(element)
      root.render(<Page />)
      const send = await waitFor('the send button', () =>
        element.querySelector('button:enabled > svg.rotate-90')
      )
      send.parentElement.click()
      await waitFor('the box close', () => element.textContent === 'closed')
      assert.equal(call.mock.callCount(), 1)
      assert.equal(JSON.stringify(saved), JSON.stringify([content]))
      root.unmount()
    })
})
