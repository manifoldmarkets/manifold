// What a link's preview does to the text and the cursor when the answer comes
// while the writer is already doing something else. A real editor, in jsdom.
//
// Run: `yarn test:editor` at the repo root or in web/. The jsdom is the one
// editor-mount.test.ts uses, and without it these tests are skipped too.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { mock, test } from 'node:test'
// Loaded before there is a window, so no module starts its browser client.
import { Editor } from '@tiptap/react'
import * as apiModule from 'web/lib/api/api'
import { editorExtensions } from 'web/components/widgets/editor'
import { insertLinkPreviews } from 'web/components/editor/link-preview-node-view'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath) ? false : 'needs jsdom'

const setUp = (t: { after: (run: () => unknown) => void }) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { window } = new (require(jsdomPath).JSDOM)(
    '<body><input id="title"></body>',
    { pretendToBeVisual: true }
  )
  const page: Record<string, unknown> = { window }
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

  const editor = new Editor({
    element: window.document.body.appendChild(
      window.document.createElement('div')
    ),
    extensions: editorExtensions(true),
  })
  t.after(() => {
    mock.restoreAll()
    editor.destroy()
    window.close()
  })
  const type = (text: string) =>
    editor.view.dispatch(editor.state.tr.insertText(text))
  // Asks for the link's preview, does `meanwhile`, and lets the answer come.
  const preview = async (
    link: string,
    answer: unknown,
    meanwhile: () => void
  ) => {
    mock.method(apiModule, 'api', async () => {
      meanwhile()
      return answer
    })
    await insertLinkPreviews(editor, [link], 'test')
    // the editor takes the focus a frame later
    await new Promise((done) => setTimeout(done, 50))
  }
  const blocks = () =>
    editor.state.doc.content.toJSON().map((node: { type: string }) => node.type)
  return { editor, type, preview, blocks, document: window.document }
}

const page = { title: 'A page', description: '', image: '' }

test(
  'typing on while the card is fetched stays one sentence',
  { skip },
  async (t) => {
    const { editor, type, preview, blocks } = setUp(t)
    const link = 'https://example.org/on'
    type(`See ${link}`)
    await preview(link, page, () => type(' because'))
    type(' it matters')
    assert.equal(
      editor.state.doc.firstChild?.textContent,
      `See ${link} because it matters`
    )
    assert.deepEqual(blocks(), ['paragraph', 'linkPreview'])
  }
)

test('no card in a box whose text was sent', { skip }, async (t) => {
  const { editor, type, preview, blocks } = setUp(t)
  const link = 'https://example.org/sent'
  type(link)
  await preview(link, page, () => editor.commands.clearContent(true))
  assert.deepEqual(blocks(), ['paragraph'])
  assert.equal(editor.isEmpty, true)
})

test('the focus stays in another field', { skip }, async (t) => {
  const { type, preview, blocks, document } = setUp(t)
  const link = 'https://en.wikipedia.org/wiki/Focus'
  type(link)
  const title = document.getElementById('title')
  await preview(link, page, () => title.focus())
  assert.deepEqual(blocks(), ['paragraph', 'linkPreview'])
  assert.equal(document.activeElement?.id, 'title')
})

for (const [what, link, answer] of [
  ["a page's title", 'https://en.wikipedia.org/wiki/Title', page],
  [
    'a market',
    'https://manifold.markets/ann/will-it',
    { id: 'c', slug: 'will-it', creatorUsername: 'ann' },
  ],
] as const)
  test(
    `the cursor stays put when a link becomes ${what}`,
    { skip },
    async (t) => {
      const { editor, type, preview } = setUp(t)
      type(`See ${link}`)
      await preview(link, answer, () => type(', which'))
      type(' matters')
      const text = editor.state.doc.firstChild?.textContent ?? ''
      assert.ok(!text.includes('https'), text)
      assert.ok(text.endsWith(', which matters'), text)
    }
  )
