// The "@name" that pressing Reply puts in the comment box, in the site's own
// box and editor, mounted in jsdom.
//
// Run: `yarn test:editor` at the repo root or in web/. The jsdom is the one
// editor-mount.test.ts uses, and without it these tests are skipped too.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import * as React from 'react'
import type { Editor } from '@tiptap/react'
// Loaded before there is a window, so no module starts its browser client.
import { CommentInputTextArea } from 'web/components/comments/comment-input'
import { useTextEditor } from 'web/components/widgets/editor'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath) ? false : 'needs jsdom'

// React 19 keeps act on 'react'; the installed type package predates that.
const { act } = React as unknown as {
  act: (run: () => Promise<void>) => Promise<void>
}

const openBox = async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { window } = new (require(jsdomPath).JSDOM)('<body></body>', {
    pretendToBeVisual: true,
  })
  const page: Record<string, unknown> = {
    window,
    self: window,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const name of [
    'document',
    'navigator',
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
  ])
    page[name] = window[name]
  for (const [name, value] of Object.entries(page))
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    })

  const { createRoot } = (await import('react-dom/client')) as unknown as {
    createRoot: (at: unknown) => {
      render: (node: React.ReactNode) => void
      unmount: () => void
    }
  }
  const at = window.document.body.appendChild(
    window.document.createElement('div')
  )
  const root = createRoot(at)
  let editor: Editor | null = null
  const Box = (props: { replyTo?: { id: string; username: string } }) => {
    editor = useTextEditor({ size: 'sm' })
    return (
      <CommentInputTextArea
        user={null}
        editor={editor}
        isSubmitting={false}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={false}
        replyTo={props.replyTo}
      />
    )
  }
  const reply = (username: string) =>
    act(async () =>
      root.render(<Box replyTo={{ id: `id of ${username}`, username }} />)
    )
  const type = (text: string) =>
    act(async () => void editor?.commands.insertContent(text))
  // every tag in the box, then its text
  const holds = () => {
    const tags: string[] = []
    editor?.state.doc.descendants((node) => {
      if (node.type.name === 'mention')
        tags.push(`${node.attrs.label}, ${node.attrs.id}`)
    })
    return { tags, text: editor?.state.doc.textContent }
  }
  const close = async () => {
    await act(async () => root.unmount())
    window.close()
  }
  return { reply, type, holds, close }
}

test('replying to someone else replaces the name', { skip }, async (t) => {
  const { reply, type, holds, close } = await openBox()
  t.after(close)

  await reply('ann')
  assert.deepEqual(holds(), { tags: ['ann, id of ann'], text: ' ' })
  await reply('bob')
  assert.deepEqual(holds(), { tags: ['bob, id of bob'], text: ' ' })

  // Once something is written, the box is left alone.
  await type('good point')
  await reply('cat')
  assert.deepEqual(holds(), { tags: ['bob, id of bob'], text: ' good point' })
})
