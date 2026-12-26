// The editor loader, tried in a real ProseMirror view: what it hands the
// editor can be drawn and typed into, where the stored document could not.
//
// A view needs a DOM. The only one in this repo is the jsdom that the script
// tests use (backend/scripts/tests/runtime). CI installs it before
// `yarn test`. Without it these tests are skipped. To install it:
//   npm ci --prefix backend/scripts/tests/runtime --ignore-scripts
//
// Import the site's extensions before installing a window so its modules
// don't start their browser clients.
//
// Run: `yarn test:editor` at the repo root or in web/. For this file alone,
// from web/:
//   node -r ./test-register.cjs --test components/editor/editor-mount.test.ts
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getSchema } from '@tiptap/core'
import type { Content, Editor, Extensions, JSONContent } from '@tiptap/core'
import CharacterCount from '@tiptap/extension-character-count'
import { editorExtensions } from 'web/components/widgets/editor'

const jsdomPath = join(
  __dirname,
  '../../../backend/scripts/tests/runtime/node_modules/jsdom'
)
const skip = existsSync(jsdomPath)
  ? false
  : 'needs the jsdom in backend/scripts/tests/runtime (see the top of this file)'

type Dom = { window: Window & typeof globalThis }
type Jsdom = { JSDOM: new (html: string, options?: object) => Dom }

// ProseMirror needs these globals to mount an editor view.
const DOM_GLOBALS = [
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
]

const setUp = (activeExtensions?: Extensions) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { JSDOM } = require(jsdomPath) as Jsdom
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
  })
  const globals: [string, unknown][] = [
    ['window', window],
    ...DOM_GLOBALS.map((name): [string, unknown] => [
      name,
      Reflect.get(window, name),
    ]),
  ]
  for (const [name, value] of globals)
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    })

  /* eslint-disable @typescript-eslint/no-require-imports */
  const core = require('@tiptap/core') as typeof import('@tiptap/core')
  const starterKit =
    require('@tiptap/starter-kit') as typeof import('@tiptap/starter-kit')
  const image =
    require('@tiptap/extension-image') as typeof import('@tiptap/extension-image')
  const { cleanStoredDoc, linkifyEnd, toEditorContent } =
    require('./utils') as typeof import('./utils')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const extensions = activeExtensions ?? [starterKit.default, image.Image]

  // Mounts an editor on the content, hands it to `run`, and takes it down.
  const withEditor = <T>(
    content: unknown,
    run: (editor: Editor, element: HTMLElement) => T
  ) => {
    const element = window.document.createElement('div')
    window.document.body.appendChild(element)
    const editor = new core.Editor({
      element,
      extensions,
      content: content as JSONContent,
    })
    try {
      return run(editor, element)
    } finally {
      editor.destroy()
      element.remove()
    }
  }
  const load = (stored: unknown) => cleanStoredDoc(stored, extensions)
  // what the site's editor is started with
  const enter = (stored: unknown) =>
    toEditorContent(stored as Content, extensions)
  return { withEditor, load, enter, linkifyEnd, close: () => window.close() }
}

const doc = (...content: unknown[]) => ({ type: 'doc', content })
const text = (value: string) => ({ type: 'text', text: value })
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })

for (const [format, heading] of Object.entries({
  Markdown: {
    type: 'heading',
    attrs: { level: 2 },
    content: [text('Forecast')],
  },
  API: { type: 'heading', text: 'Forecast' },
})) {
  test(
    `a small editor without headings saves a ${format} one as a paragraph`,
    { skip },
    (t) => {
      const { withEditor, enter, close } = setUp(editorExtensions(true))
      t.after(close)
      const stored = doc(heading, paragraph(text('Expect rain')))
      const saved = withEditor(enter(stored), (editor) => {
        const end = editor.state.doc.content.size - 1
        editor.view.dispatch(
          editor.state.tr.insertText('snow', end - 'rain'.length, end)
        )
        return editor.getJSON()
      })
      assert.deepEqual(
        saved,
        doc(paragraph(text('Forecast')), paragraph(text('Expect snow')))
      )
    }
  )
}

test('getting a comment ready to send keeps every character', { skip }, (t) => {
  const url = 'https://example.com'
  const { withEditor, linkifyEnd, close } = setUp([
    ...editorExtensions(true),
    CharacterCount.configure({ limit: 4 + url.length }),
  ])
  t.after(close)
  const send = (value: string) =>
    withEditor(doc(paragraph(text(value))), (editor) => {
      linkifyEnd(editor)
      return {
        text: editor.getText(),
        links: JSON.stringify(editor.getJSON()).includes('"type":"link"'),
      }
    })
  // With room for a space, a URL at the end becomes a link.
  assert.deepEqual(send(`at ${url}`), { text: `at ${url}`, links: true })
  // With no room left, the last character is not the added space.
  for (const full of [`x at${' '.repeat(url.length)}`, `see ${url}`])
    assert.deepEqual(send(full), { text: full, links: false })
  // A comment stored over the limit can be opened, and is kept whole too.
  const long = 'a'.repeat(100)
  assert.equal(send(long).text, long)
})

// Types one letter at the start of every paragraph, heading and code block.
const typeEverywhere = (editor: Editor) => {
  const starts: number[] = []
  editor.state.doc.descendants((node, position) => {
    if (node.isTextblock) starts.push(position + 1)
  })
  // last first, so the positions before it stay where they are
  for (const start of starts.reverse())
    editor.view.dispatch(editor.state.tr.insertText('x', start))
  return starts.length
}

test('stored documents in a real editor view', { skip }, async (t) => {
  const { withEditor, load, enter, close } = setUp()
  t.after(close)

  await t.test('content stored as a list of nodes is drawn', () => {
    // As a list, the editor cannot start from it at all: not even from [].
    assert.throws(() => withEditor([], () => undefined))
    for (const empty of [[], [{}], [null, 'x']])
      assert.equal(
        withEditor(enter(empty), (editor) => editor.getText()),
        '',
        JSON.stringify(empty)
      )
    assert.equal(
      withEditor(
        enter([paragraph(text('one')), text('two')]),
        (_editor, element) => element.firstElementChild?.innerHTML
      ),
      '<p>one</p><p>two</p>'
    )
  })

  await t.test('saving a bare-paragraph post keeps its image', () => {
    const src = 'https://example.com/a.png'
    const post = paragraph(text('caption'), { type: 'image', attrs: { src } })
    // Saving only the title sends what the editor holds as the post's body.
    const sent = withEditor(enter(post), (editor) =>
      JSON.stringify(editor.getJSON())
    )
    assert.deepEqual(
      JSON.parse(sent),
      doc(paragraph(text('caption')), {
        type: 'image',
        attrs: { src, alt: null, title: null },
      })
    )
  })

  await t.test('a post that holds a whole document is drawn', () => {
    // what an importer leaves when it appends a document to a post
    const post = doc(
      paragraph(text('intro')),
      doc(paragraph(text('imported one')), paragraph(text('imported two'))),
      paragraph(text('outro'))
    )
    // As stored, the view cannot draw it: opening the post fails.
    assert.throws(() => withEditor(post, () => undefined), TypeError)
    // Through the loader it is four paragraphs.
    assert.equal(
      withEditor(
        load(post),
        (_editor, element) => element.firstElementChild?.innerHTML
      ),
      '<p>intro</p><p>imported one</p><p>imported two</p><p>outro</p>'
    )
  })

  await t.test('a loaded document can be typed into everywhere', () => {
    const nested = paragraph(text('a'), paragraph(text('inner')), text('c'))
    // As stored, typing into the paragraph that holds a paragraph throws.
    assert.throws(
      () => withEditor(doc(nested), typeEverywhere),
      /Invalid content for node paragraph/
    )
    const stored = doc(
      nested,
      {
        type: 'bulletList',
        content: [
          paragraph(text('stray')),
          {
            type: 'listItem',
            content: [text('bare'), { type: 'horizontalRule' }],
          },
        ],
      },
      text('loose')
    )
    const typed = withEditor(load(stored), (editor) => {
      const count = typeEverywhere(editor)
      return { count, text: editor.getText({ blockSeparator: '|' }) }
    })
    assert.equal(typed.count, 6)
    for (const kept of ['xa', 'xinner', 'xc', 'xstray', 'xbare', 'xloose'])
      assert.ok(typed.text.includes(kept), `${kept} in ${typed.text}`)
  })

  await t.test('a document nested past the limit is drawn whole', () => {
    let quotes: unknown = paragraph(text('bottom'))
    for (let i = 0; i < 5000; i++)
      quotes = { type: 'blockquote', content: [paragraph(text('q')), quotes] }
    const shown = withEditor(load(doc(quotes)), (editor, element) => {
      typeEverywhere(editor)
      return {
        lines: element.querySelectorAll('p').length,
        text: element.textContent ?? '',
      }
    })
    // every line is there: 5,000 quoted ones and the last
    assert.equal(shown.lines, 5001)
    assert.ok(shown.text.endsWith('xbottom'), shown.text.slice(-40))
  })
})

test(
  'an edit box keeps the headings and rules of its comment',
  { skip },
  (t) => {
    const stored = doc(
      { type: 'heading', attrs: { level: 2 }, content: [text('Forecast')] },
      paragraph(text('Expect rain')),
      { type: 'horizontalRule' },
      {
        type: 'blockquote',
        content: [{ type: 'heading', attrs: { level: 3 } }],
      }
    )
    const { withEditor, enter, close } = setUp(
      editorExtensions(true, undefined, stored as Content)
    )
    t.after(close)
    // saved as it was opened
    const saved = withEditor(enter(stored), (editor) => editor.getJSON())
    assert.equal(JSON.stringify(saved), JSON.stringify(stored))

    const names = (content: unknown) =>
      getSchema(editorExtensions(true, undefined, content as Content)).nodes
    // Other comments still have neither.
    for (const plain of [undefined, '', doc(paragraph(text('heading')))]) {
      assert.ok(!names(plain).heading)
      assert.ok(!names(plain).horizontalRule)
    }
  }
)
