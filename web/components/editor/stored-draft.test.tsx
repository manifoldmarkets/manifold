// What a text box starts with when its page is loaded, given the draft it saved
// in the browser earlier, and what is left in the browser after that.
//
// The editor needs a DOM: see the top of editor-mount.test.ts for where it
// comes from. Without it these tests are skipped. For this file alone, from
// web/:
//   node -r ./test-register.cjs --test components/editor/stored-draft.test.tsx
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import type { Content, Editor } from '@tiptap/core'
import { removePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import * as React from 'react'
// Loaded before there is a window: see editor-mount.test.ts.
import {
  getEditorLocalStorageKey,
  useTextEditor,
} from 'web/components/widgets/editor'
import * as api from 'web/lib/api/api'
import * as local from 'web/lib/util/local'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime (see editor-mount.test.ts)'

// React 19 keeps act on 'react'; the installed type package predates that.
const { act } = React as unknown as {
  act: (run: () => Promise<void>) => Promise<void>
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const KEY = 'comment market1 '
const STORED = getEditorLocalStorageKey(KEY)
const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

// Longer than the editor waits before it saves.
const saved = () => act(async () => void (await setTimeout(600)))

const browser = () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath)
  const { window } = new JSDOM('', { pretendToBeVisual: true })
  for (const name of [
    'window',
    'document',
    'navigator',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
  ])
    Object.defineProperty(globalThis, name, {
      value: name === 'window' ? window : window[name],
      configurable: true,
    })
  const store = local.newInMemoryStore()
  Object.assign(local, { safeLocalStorage: store })

  // Loads a page with a text box on it, as the browser does with a page that
  // came from the server: nothing has told the hooks they are in a browser yet.
  const load = async (defaultValue?: Content) => {
    removePersistentInMemoryState('is-client')
    const { createRoot } = await import('react-dom/client')
    const root = createRoot(window.document.createElement('div'))
    let editor: Editor | null = null
    const TextBox = () => {
      editor = useTextEditor({ key: KEY, size: 'sm', defaultValue })
      return null
    }
    await act(async () => root.render(<TextBox />))
    await saved()
    assert.ok(editor)
    return {
      editor: editor as Editor,
      close: () => act(async () => root.unmount()),
    }
  }
  return { store, load }
}

test('a draft is still in its box after a reload', { skip }, async (t) => {
  const { store, load } = browser()
  store.setItem(STORED, JSON.stringify(doc('A long comment')))

  const first = await load()
  assert.equal(first.editor.getText(), 'A long comment')
  assert.deepEqual(JSON.parse(store.getItem(STORED)!), doc('A long comment'))

  await t.test('and is gone once it has been sent', async () => {
    first.editor.commands.clearContent(true)
    await saved()
    await first.close()
    assert.equal(store.getItem(STORED) ?? null, null)

    const second = await load()
    assert.equal(second.editor.getText(), '')
    await second.close()
  })
})

test('a draft gets no link preview until it changes', { skip }, async (t) => {
  const fetched = t.mock.method(api, 'api', async () => null).mock
  const { store, load } = browser()
  store.setItem(STORED, JSON.stringify(doc('See https://example.com/a now')))
  const { editor, close } = await load()
  assert.equal(fetched.callCount(), 0)

  editor.commands.insertContent('!')
  await saved()
  assert.equal(fetched.callCount(), 1)
  await close()
})

test('a box opened on a text shows that, not a draft', { skip }, async () => {
  const { store, load } = browser()
  store.setItem(STORED, JSON.stringify(doc('An unsaved edit')))
  const { editor, close } = await load(doc('The comment itself'))
  assert.equal(editor.getText(), 'The comment itself')
  await close()
})

test('a box starts empty without a readable draft', { skip }, async () => {
  const { store, load } = browser()
  for (const stored of [null, '{"type":', '5', '{"type":"doc","content":5}']) {
    if (stored !== null) store.setItem(STORED, stored)
    const { editor, close } = await load()
    assert.equal(editor.getText(), '', `stored: ${stored}`)
    await close()
    assert.equal(store.getItem(STORED) ?? null, null)
  }
})
