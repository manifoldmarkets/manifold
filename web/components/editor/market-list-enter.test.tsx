// Enter in a message, where it sends, while the list of markets that "%" opens
// may be showing.
//
// It needs a DOM: see the top of editor-mount.test.ts for where that comes
// from. Without it these tests are skipped. For this file alone, from web/:
//   node -r ./test-register.cjs --test components/editor/market-list-enter.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, type after, type mock } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import type { Editor } from '@tiptap/core'
// Loaded before there is a window: see editor-mount.test.ts.
import { CommentInputTextArea } from 'web/components/comments/comment-input'
import { useTextEditor } from 'web/components/widgets/editor'
import * as api from 'web/lib/api/api'
import { settled } from 'web/lib/native/test-page'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime (see editor-mount.test.ts)'

const market = {
  id: 'market1',
  slug: 'frontier',
  question: 'Will a frontier lab?',
  creatorUsername: 'someone',
  outcomeType: 'BINARY',
}

// Writes a message and presses Enter. Returns 'sent', or what is in the box.
// The search finds the market for any text with "front" in it, and for "%".
const enter = async (
  t: { mock: typeof mock; after: typeof after },
  text: string
) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  const { window } = new JSDOM('', { pretendToBeVisual: true })
  for (const name of [
    'document',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'self',
    'window',
  ])
    Object.defineProperty(globalThis, name, {
      value: name === 'window' ? window : window[name],
      configurable: true,
    })
  // jsdom has no layout.
  window.Range.prototype.getClientRects = () => []
  window.Range.prototype.getBoundingClientRect = () => ({})
  t.mock.method(api, 'searchContracts', async ({ term }: { term: string }) =>
    !term || term.includes('front') ? [market] : []
  )

  const submit = t.mock.fn()
  const Message = () => (
    <CommentInputTextArea
      autoFocus={false}
      user={null}
      editor={useTextEditor({ size: 'sm' })}
      submit={submit}
      submitOnEnter
      isSubmitting={false}
    />
  )
  const { createRoot } = await import('react-dom/client')
  const body: HTMLElement = window.document.body
  const root = createRoot(
    body.appendChild(window.document.createElement('div'))
  )
  t.after(() => settled(() => root.unmount()))
  await settled(() => root.render(<Message />))
  const box = body.querySelector<HTMLElement & { editor: Editor }>(
    '[contenteditable]'
  )!
  await settled(() => box.editor.chain().focus().insertContent(text).run())
  await settled(() => setTimeout(50))
  // The list counts as open once it has faded in. jsdom has no transitions.
  body
    .querySelector('.tippy-box')
    ?.dispatchEvent(new window.Event('transitionend'))
  await settled(() =>
    box.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      })
    )
  )
  if (submit.mock.callCount()) return 'sent'
  const [line] = box.editor.getJSON().content ?? []
  return line.content?.map((node) => node.text ?? node.attrs?.id)
}

test('Enter picks from the list, and does not send', { skip }, async (t) => {
  assert.deepEqual(await enter(t, 'see %front'), ['see ', 'market1', ' '])
  assert.deepEqual(await enter(t, 'in 2028 %front'), [
    'in 2028 ',
    'market1',
    ' ',
  ])
})

test('Enter sends if no market was found', { skip }, async (t) => {
  assert.equal(await enter(t, 'up %zzz'), 'sent')
})

test('Enter sends a percentage', { skip }, async (t) => {
  assert.equal(await enter(t, 'I am 100 %'), 'sent')
  assert.equal(await enter(t, 'I am 100 %, on the front'), 'sent')
  assert.equal(await enter(t, 'you are at what %'), 'sent')
})
