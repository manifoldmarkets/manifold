// Sending a comment while its picture is still uploading, in the site's own
// comment box and editor, mounted in jsdom.
//
// Run: `yarn test:editor` at the repo root or in web/. The jsdom is the one
// editor-mount.test.ts uses, and without it these tests are skipped too.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import * as React from 'react'
import type { Editor } from '@tiptap/react'
// Loaded before there is a window, so no module starts its browser client.
import { CommentInputTextArea } from 'web/components/comments/comment-input'
import { useTextEditor } from 'web/components/widgets/editor'
import * as storage from 'web/lib/firebase/storage'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath) ? false : 'needs jsdom'

// React 19 keeps act on 'react'; the installed type package predates that.
const { act } = React as unknown as {
  act: (run: () => Promise<void>) => Promise<void>
}

const openBox = async (t: { after: (run: () => unknown) => void }) => {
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

  // Each upload waits here for the test to end it.
  const uploads: { done: (url: string) => void; fail: (e: Error) => void }[] =
    []
  mock.method(
    storage,
    'uploadPublicImage',
    () =>
      new Promise((done, fail) => {
        uploads.push({ done, fail })
      })
  )

  const { createRoot } = (await import('react-dom/client')) as unknown as {
    createRoot: (at: unknown) => {
      render: (node: React.ReactNode) => void
      unmount: () => void
    }
  }
  const root = createRoot(
    window.document.body.appendChild(window.document.createElement('div'))
  )
  t.after(async () => {
    await act(async () => root.unmount())
    mock.restoreAll()
    window.close()
  })
  let editor: Editor | null = null
  const sent: string[][] = []
  const Box = () => {
    editor = useTextEditor({ size: 'sm' })
    return (
      <CommentInputTextArea
        user={null}
        editor={editor}
        submit={() => {
          const { content } = editor?.getJSON() ?? {}
          sent.push(content?.map((node) => node.type ?? '') ?? [])
        }}
        isSubmitting={false}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={false}
      />
    )
  }
  await act(async () => root.render(<Box />))
  await act(async () => void editor?.commands.insertContent('look'))

  return {
    sent,
    addPicture: () =>
      act(async () => {
        editor?.storage.upload.mutation.mutate([new File(['x'], 'x.png')])
      }),
    // ends the oldest upload that is still going
    end: (how: 'done' | 'fail') =>
      act(async () => {
        const upload = uploads.shift()
        if (how === 'done') upload?.done('https://example.com/x.png')
        else upload?.fail(new Error('refused'))
      }),
    // the spinner stands where the send button was
    isWaiting: () => !!window.document.querySelector('[role="status"]'),
    pressCtrlEnter: () =>
      act(async () => {
        editor?.view.dom.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Enter',
            ctrlKey: true,
            bubbles: true,
          })
        )
      }),
  }
}

test('sending waits until the picture is in the text', { skip }, async (t) => {
  const box = await openBox(t)
  assert.equal(box.isWaiting(), false)
  await box.addPicture()
  assert.equal(box.isWaiting(), true)
  await box.pressCtrlEnter()
  assert.equal(box.sent.length, 0)

  await box.end('done')
  assert.equal(box.isWaiting(), false)
  await box.pressCtrlEnter()
  assert.equal(box.sent.length, 1)
  assert.ok(box.sent[0].includes('image'), box.sent[0].join())
})

test('it waits for the second picture too', { skip }, async (t) => {
  const box = await openBox(t)
  await box.addPicture()
  await box.addPicture()
  await box.end('done')
  assert.equal(box.isWaiting(), true)
  await box.end('done')
  assert.equal(box.isWaiting(), false)
})

test('a failed upload gives the send button back', { skip }, async (t) => {
  const box = await openBox(t)
  await box.addPicture()
  await box.end('fail')
  assert.equal(box.isWaiting(), false)
  await box.pressCtrlEnter()
  assert.deepEqual(box.sent, [['paragraph']])
})
