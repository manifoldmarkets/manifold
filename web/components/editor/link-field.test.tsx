// The keyboard in the field where the address of a link goes.
//
// It needs a DOM: see the top of editor-mount.test.ts for where that comes
// from. Without it these tests are skipped. For this file alone, from web/:
//   node -r ./test-register.cjs --test components/editor/link-field.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, type after, type mock } from 'node:test'
import * as tiptap from '@tiptap/react'
import type { ReactNode } from 'react'
// Loaded before there is a window: see editor-mount.test.ts.
import { editorExtensions } from 'web/components/widgets/editor'
import { settled } from 'web/lib/native/test-page'
import { FloatingFormatMenu } from './floating-format-menu'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime (see editor-mount.test.ts)'

// Opens the field on the last word of "Read the report", as the link button in
// the menu over a selection does.
const openField = async (t: { mock: typeof mock; after: typeof after }) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  const { window } = new JSDOM('', { pretendToBeVisual: true })
  for (const name of [
    'document',
    'navigator',
    'Node',
    'HTMLElement',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'window',
  ])
    Object.defineProperty(globalThis, name, {
      value: name === 'window' ? window : window[name],
      configurable: true,
    })
  // The menu floats over the selection. jsdom has no layout to place it in.
  type Children = { children: ReactNode }
  t.mock.method(tiptap, 'BubbleMenu', (props: Children) => props.children)

  const editor = new tiptap.Editor({
    extensions: editorExtensions(true),
    content: 'Read the report',
  })
  editor.commands.setTextSelection({ from: 10, to: 16 })
  // Closes the dialog around the editor, as Headless UI does.
  let dialogOpen = true
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !e.defaultPrevented) dialogOpen = false
  })

  const { createRoot } = await import('react-dom/client')
  const body: HTMLElement = window.document.body
  const root = createRoot(body)
  t.after(async () => {
    await settled(() => root.unmount())
    editor.destroy()
  })
  await settled(() => root.render(<FloatingFormatMenu editor={editor} />))
  const button = body.querySelector<HTMLElement>('[aria-label="Add link"]')
  await settled(() => button?.click())

  const field = () => body.querySelector('input')
  return {
    html: () => editor.getHTML(),
    isOpen: () => field() !== null,
    isDialogOpen: () => dialogOpen,
    type: (text: string) =>
      settled(() => {
        // React only sees a value that was set past its own setter.
        Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value'
        )!.set!.call(field(), text)
        field()!.dispatchEvent(new window.Event('input', { bubbles: true }))
      }),
    // Resolves to whether the browser goes on to do what the key normally
    // does, which for Enter is to send the form around the field.
    press: async (key: string) => {
      let goesOn = true
      await settled(() => {
        goesOn = field()!.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          })
        )
      })
      return goesOn
    },
  }
}

test('Enter saves the link and closes the field', { skip }, async (t) => {
  const link = await openField(t)
  await link.type('https://example.org/report')
  assert.equal(await link.press('Enter'), false)
  assert.match(link.html(), /<a [^>]*href="https:\/\/example\.org\/report"/)
  assert.match(link.html(), />report<\/a>/)
  assert.equal(link.isOpen(), false)
})

test('Escape closes only the field', { skip }, async (t) => {
  const link = await openField(t)
  await link.type('https://example.org/report')
  await link.press('Escape')
  assert.equal(link.html(), '<p>Read the report</p>')
  assert.equal(link.isOpen(), false)
  assert.equal(link.isDialogOpen(), true)
})

test('other keys are left alone', { skip }, async (t) => {
  const link = await openField(t)
  assert.equal(await link.press('a'), true)
  assert.equal(link.isOpen(), true)
})
