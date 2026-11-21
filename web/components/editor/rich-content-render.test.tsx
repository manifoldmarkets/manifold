// How stored rich text (TipTap JSON) turns into DOM: it renders what the editor
// can produce and nothing else a stored document asks for.
//
// Run from web/ (loads the real <Content>, so the first test takes ~10s):
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test components/editor/rich-content-render.test.tsx
//
// rich-content-render.golden.json is the HTML the renderer produced for
// `everydayDoc` before stored attributes were filtered. The golden test keeps
// ordinary content rendering byte for byte the same. Regenerate it only for an
// intended change to how ordinary content looks: add UPDATE_GOLDEN=1.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Extension, Mark, Node, type JSONContent } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { renderToStaticMarkup } from 'react-dom/server'
import { generateReact, isSitePath, isWebUrl, pickStoredAttrs } from './utils'

// Icons are imported as .svg files, which only the Next build understands.
require.extensions['.svg'] = (module) => {
  module.exports = { __esModule: true, default: () => null }
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Content } = require('web/components/widgets/editor') as Pick<
  typeof import('web/components/widgets/editor'),
  'Content'
>

type Size = 'sm' | 'md' | 'lg'
const sizes: Size[] = ['sm', 'md', 'lg']

// Test documents are deliberately not valid JSONContent: they are what a
// client could send, not what the editor would write.
const render = (content: unknown, size: Size = 'md') =>
  renderToStaticMarkup(<Content content={content as JSONContent} size={size} />)

const doc = (...content: unknown[]) => ({ type: 'doc', content })
const text = (value: string, ...marks: unknown[]) =>
  marks.length
    ? { type: 'text', text: value, marks }
    : { type: 'text', text: value }
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })

const MARKER = '<i data-probe="1">probe</i>'

// The class the editor has stored on every link since 2023.
const storedLinkClass =
  'break-anywhere hover:underline hover:decoration-primary-400 hover:decoration-2 active:underline active:decoration-primary-400'
const link = (href: string) => ({
  type: 'link',
  attrs: { href, target: '_blank', class: storedLinkClass },
})

// One of everything the editor writes today, plus the iframe attributes older
// editor versions wrote (frameborder, allowfullscreen, height).
const everydayDoc = doc(
  { type: 'heading', attrs: { level: 1 }, content: [text('Heading one')] },
  { type: 'heading', attrs: { level: 2 }, content: [text('Heading two')] },
  { type: 'heading', attrs: { level: 3 }, content: [text('Heading three')] },
  { type: 'heading', attrs: { level: 4 }, content: [text('Heading four')] },
  paragraph(
    text('Plain, '),
    text('bold', { type: 'bold' }),
    text(', '),
    text('italic', { type: 'italic' }),
    text(', '),
    text('struck', { type: 'strike' }),
    text(', '),
    text('code', { type: 'code' }),
    text(', '),
    text('bold italic', { type: 'bold' }, { type: 'italic' }),
    text(' & <angle brackets> stay text.')
  ),
  paragraph(
    text('An '),
    text('outside link', link('https://example.com/page?a=1&b=2')),
    text(', a '),
    text(
      'bold site link',
      { type: 'bold' },
      link('https://manifold.markets/home')
    ),
    text(', a '),
    text('path link', link('/browse')),
    text(' and a '),
    text('spoiler', { type: 'spoiler' }),
    { type: 'hardBreak' },
    text('Second line with '),
    { type: 'mention', attrs: { id: 'user-1', label: 'alice' } },
    text(' and '),
    {
      type: 'contract-mention',
      attrs: { id: 'contract-1', label: '/alice/will-it-rain' },
    }
  ),
  {
    type: 'bulletList',
    content: [
      { type: 'listItem', content: [paragraph(text('First bullet'))] },
      {
        type: 'listItem',
        content: [
          paragraph(text('Second bullet')),
          {
            type: 'bulletList',
            content: [
              { type: 'listItem', content: [paragraph(text('Nested'))] },
            ],
          },
        ],
      },
    ],
  },
  {
    type: 'orderedList',
    attrs: { start: 1 },
    content: [{ type: 'listItem', content: [paragraph(text('One'))] }],
  },
  {
    type: 'orderedList',
    attrs: { start: 3 },
    content: [{ type: 'listItem', content: [paragraph(text('Three'))] }],
  },
  { type: 'blockquote', content: [paragraph(text('Quoted'))] },
  {
    type: 'codeBlock',
    attrs: { language: null },
    content: [text('const a = 1')],
  },
  {
    type: 'codeBlock',
    attrs: { language: 'typescriptreact' },
    content: [text('<A b="c" />')],
  },
  { type: 'horizontalRule' },
  {
    type: 'image',
    attrs: { src: 'https://example.com/chart.png', alt: null, title: null },
  },
  {
    type: 'image',
    attrs: {
      src: 'https://example.com/photo.jpg',
      alt: 'A photo',
      title: 'Photo title',
    },
  },
  {
    type: 'iframe',
    attrs: {
      src: 'https://www.youtube.com/embed/abc123',
      title: 'Embedded content',
      frameBorder: 0,
    },
  },
  {
    type: 'iframe',
    attrs: {
      src: 'https://www.metaculus.com/questions/embed/1',
      frameborder: 0,
      allowfullscreen: true,
    },
  },
  {
    type: 'iframe',
    attrs: {
      src: 'https://strawpoll.com/embed/polls/abc',
      frameBorder: 0,
      allowFullScreen: true,
      height: 0,
    },
  },
  {
    type: 'iframe',
    attrs: {
      src: 'https://manifold.markets/embed/alice/will-it-rain',
      title: 'Embedded content',
      frameBorder: 0,
    },
  },
  {
    type: 'gridCardsComponent',
    attrs: { contractIds: 'contract-1,contract-2' },
  },
  { type: 'tiptapTweet', attrs: { tweetId: 't1234567890123456789' } },
  {
    type: 'linkPreview',
    attrs: {
      id: 'preview-1',
      url: 'https://example.com/article',
      title: 'An article',
      description: 'What the article says',
      image: 'https://example.com/card.png',
      deleteCallback: null,
      inputKey: 'comment-input',
      hideCloseButton: false,
      deleteNode: null,
    },
  },
  {
    type: 'linkPreview',
    attrs: {
      id: 'preview-2',
      url: 'https://manifold.markets/about',
      title: 'About',
      description: null,
      image: null,
      deleteCallback: null,
      inputKey: '',
      hideCloseButton: false,
      deleteNode: null,
    },
  },
  { type: 'paragraph' }
)

const goldenPath = join(__dirname, 'rich-content-render.golden.json')

test('ordinary content renders exactly as it did before attributes were filtered', () => {
  const rendered = Object.fromEntries(
    sizes.map((size) => [size, render(everydayDoc, size)])
  )
  if (process.env.UPDATE_GOLDEN) {
    writeFileSync(goldenPath, JSON.stringify(rendered, null, 2) + '\n')
  }
  const golden = JSON.parse(readFileSync(goldenPath, 'utf8'))
  for (const size of sizes) assert.equal(rendered[size], golden[size], size)
})

// Everything below must hold for attributes the type does not declare, so the
// expected output is always "the same document without those attributes".
const undeclared: Record<string, unknown> = {
  dangerouslySetInnerHTML: { __html: MARKER },
  ref: { current: null },
  key: 'k',
  children: MARKER,
  onClick: 'window.probe = 1',
  onclick: 'window.probe = 1',
  onError: 'window.probe = 1',
  onLoad: 'window.probe = 1',
  style: { position: 'fixed', inset: 0, zIndex: 9999 },
  class: 'fixed inset-0 z-50',
  className: 'fixed inset-0 z-50',
  srcDoc: MARKER,
  srcdoc: MARKER,
  formAction: 'https://example.com/collect',
  action: 'https://example.com/collect',
  is: 'x-probe',
  id: 'probe',
  contentEditable: true,
  autoFocus: true,
  tabIndex: 0,
  hidden: true,
  'data-probe': '1',
  sandbox: '',
  allow: 'camera; microphone',
  width: '100vw',
}

const withAttrs = (node: Record<string, unknown>, extra: object) => ({
  ...node,
  attrs: { ...(node.attrs as object | undefined), ...extra },
})

const nodeSamples: Record<string, Record<string, unknown>> = {
  paragraph: paragraph(text('hi')),
  'empty paragraph': { type: 'paragraph' },
  heading: { type: 'heading', attrs: { level: 2 }, content: [text('hi')] },
  blockquote: { type: 'blockquote', content: [paragraph(text('hi'))] },
  bulletList: {
    type: 'bulletList',
    content: [{ type: 'listItem', content: [paragraph(text('hi'))] }],
  },
  orderedList: {
    type: 'orderedList',
    attrs: { start: 2 },
    content: [{ type: 'listItem', content: [paragraph(text('hi'))] }],
  },
  listItem: { type: 'listItem', content: [paragraph(text('hi'))] },
  codeBlock: {
    type: 'codeBlock',
    attrs: { language: 'js' },
    content: [text('hi')],
  },
  hardBreak: { type: 'hardBreak' },
  horizontalRule: { type: 'horizontalRule' },
  image: {
    type: 'image',
    attrs: { src: 'https://example.com/a.png', alt: 'a', title: null },
  },
  iframe: {
    type: 'iframe',
    attrs: { src: 'https://example.com/embed', frameBorder: 0 },
  },
  'manifold embed': {
    type: 'iframe',
    attrs: { src: 'https://manifold.markets/embed/alice/will-it-rain' },
  },
  mention: { type: 'mention', attrs: { id: 'user-1', label: 'alice' } },
  'contract-mention': {
    type: 'contract-mention',
    attrs: { id: 'contract-1', label: '/alice/will-it-rain' },
  },
  gridCardsComponent: {
    type: 'gridCardsComponent',
    attrs: { contractIds: 'contract-1' },
  },
  tiptapTweet: { type: 'tiptapTweet', attrs: { tweetId: 't123' } },
  linkPreview: {
    type: 'linkPreview',
    attrs: {
      id: 'p',
      url: 'https://example.com/a',
      title: 'T',
      description: 'D',
      image: 'https://example.com/i.png',
    },
  },
}

const markSamples: Record<string, Record<string, unknown>> = {
  bold: { type: 'bold' },
  italic: { type: 'italic' },
  strike: { type: 'strike' },
  code: { type: 'code' },
  spoiler: { type: 'spoiler' },
  link: link('https://example.com/'),
}

test('the reported document: an undeclared paragraph attribute is not rendered', () => {
  const html = render(
    doc(paragraph(text('hi')), {
      type: 'paragraph',
      attrs: { dangerouslySetInnerHTML: { __html: MARKER } },
    })
  )
  assert.ok(!html.includes(MARKER), html)
  assert.ok(html.endsWith('<p>hi</p><p></p></div>'), html)
})

for (const size of sizes) {
  for (const [name, node] of Object.entries(nodeSamples)) {
    test(`${name} node (${size}): undeclared attributes change nothing`, () => {
      const expected = render(doc(node), size)
      assert.equal(render(doc(withAttrs(node, undeclared)), size), expected)
      for (const [attr, value] of Object.entries(undeclared)) {
        assert.equal(
          render(doc(withAttrs(node, { [attr]: value })), size),
          expected,
          attr
        )
      }
    })
  }
}

for (const [name, mark] of Object.entries(markSamples)) {
  test(`${name} mark: undeclared attributes change nothing`, () => {
    const expected = render(doc(paragraph(text('hi', mark))))
    assert.equal(
      render(doc(paragraph(text('hi', withAttrs(mark, undeclared))))),
      expected
    )
    for (const [attr, value] of Object.entries(undeclared)) {
      assert.equal(
        render(doc(paragraph(text('hi', withAttrs(mark, { [attr]: value }))))),
        expected,
        attr
      )
    }
  })

  test(`${name} mark on a node without text cannot inject markup`, () => {
    const html = render(
      doc(
        paragraph({
          type: 'text',
          marks: [
            withAttrs(mark, {
              dangerouslySetInnerHTML: { __html: MARKER },
              children: MARKER,
            }),
          ],
        })
      )
    )
    assert.ok(!html.includes(MARKER), html)
  })
}

test('undeclared attributes are dropped at every depth', () => {
  const nest = (extra: object) =>
    doc(
      withAttrs(
        {
          type: 'blockquote',
          content: [
            withAttrs(
              {
                type: 'bulletList',
                content: [
                  withAttrs(
                    {
                      type: 'listItem',
                      content: [
                        withAttrs(
                          paragraph(
                            text(
                              'deep',
                              withAttrs({ type: 'bold' }, extra),
                              withAttrs(link('https://example.com/'), extra)
                            ),
                            withAttrs(
                              {
                                type: 'image',
                                attrs: { src: 'https://example.com/a.png' },
                              },
                              extra
                            )
                          ),
                          extra
                        ),
                      ],
                    },
                    extra
                  ),
                ],
              },
              extra
            ),
          ],
        },
        extra
      )
    )
  assert.equal(render(nest(undeclared)), render(nest({})))
  assert.ok(!render(nest(undeclared)).includes('probe'))
})

test('a declared attribute still has to be a plain value', () => {
  const plain = render(doc({ type: 'image', attrs: {} }))
  for (const value of [{ a: 1 }, ['a'], { toString: 'x' }]) {
    assert.equal(
      render(
        doc({ type: 'image', attrs: { src: value, alt: value, title: value } })
      ),
      plain
    )
  }
  assert.equal(
    render(
      doc({ type: 'heading', attrs: { level: { a: 1 } }, content: [text('h')] })
    ),
    render(doc({ type: 'heading', content: [text('h')] }))
  )
  assert.equal(
    render(doc({ type: 'orderedList', attrs: { start: { a: 1 } } })),
    render(doc({ type: 'orderedList' }))
  )
})

test('a code block language is one token, never extra class names', () => {
  const block = (language: unknown) =>
    render(
      doc({ type: 'codeBlock', attrs: { language }, content: [text('x')] })
    )
  assert.match(block('c++'), /<code class="language-c\+\+">/)
  assert.match(block('objective-c'), /<code class="language-objective-c">/)
  for (const language of ['js fixed inset-0 z-50', 'js\tfixed', '', 7, true]) {
    assert.equal(block(language), block(null), String(language))
  }
})

test('iframes keep their fixed presentation and sandbox', () => {
  const html = render(
    doc({
      type: 'iframe',
      attrs: {
        src: 'https://example.com/embed',
        style: { position: 'fixed', inset: 0 },
        class: 'fixed inset-0',
        sandbox: 'allow-top-navigation',
        allow: 'camera',
        srcdoc: MARKER,
        srcDoc: MARKER,
        width: 9999,
        height: 9999,
      },
    })
  )
  assert.ok(
    html.endsWith(
      '<iframe class="w-full h-80" src="https://example.com/embed" height="320" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"></iframe></div>'
    ),
    html
  )
  for (const src of [
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'vbscript:x',
    null,
    undefined,
  ]) {
    assert.ok(
      render(doc({ type: 'iframe', attrs: { src } })).endsWith(
        '<div class="iframe-blocked"></div></div>'
      ),
      String(src)
    )
  }
})

test('unknown node types render nothing and unknown marks render their text', () => {
  assert.equal(
    render(
      doc({ type: 'script', content: [text('x')] }, paragraph(text('after')))
    ),
    render(doc(paragraph(text('after'))))
  )
  for (const type of [
    'constructor',
    '__proto__',
    'toString',
    'hasOwnProperty',
  ]) {
    assert.equal(
      render(doc({ type, attrs: undeclared }, paragraph(text('after')))),
      render(doc(paragraph(text('after')))),
      type
    )
  }
  for (const type of ['underline', 'textStyle', 'constructor', '__proto__']) {
    assert.equal(
      render(doc(paragraph(text('kept', { type, attrs: undeclared })))),
      render(doc(paragraph(text('kept')))),
      type
    )
  }
  // an unknown mark next to a known one: the known one still applies
  assert.equal(
    render(
      doc(paragraph(text('kept', { type: 'underline' }, { type: 'bold' })))
    ),
    render(doc(paragraph(text('kept', { type: 'bold' }))))
  )
})

test('a mark type is not a node type, nor the other way round', () => {
  assert.equal(
    render(
      doc({ type: 'bold', content: [text('x')] }, paragraph(text('after')))
    ),
    render(doc(paragraph(text('after'))))
  )
  assert.equal(
    render(
      doc(paragraph(text('kept', { type: 'heading', attrs: { level: 1 } })))
    ),
    render(doc(paragraph(text('kept'))))
  )
  assert.equal(
    render(
      doc(
        paragraph(
          text('kept', {
            type: 'iframe',
            attrs: { src: 'https://example.com' },
          })
        )
      )
    ),
    render(doc(paragraph(text('kept'))))
  )
})

test('malformed documents render what they can instead of failing the page', () => {
  const empty = render(doc())
  const cases: Record<string, unknown> = {
    'text is an object': doc(paragraph({ type: 'text', text: { a: 1 } })),
    'typeless text is an object': doc(paragraph({ text: { a: 1 } })),
    'content is a string': { type: 'doc', content: 'x' },
    'content is an object': { type: 'doc', content: { a: 1 } },
    'children are not nodes': doc(null, 1, 'x', ['y'], undefined),
    'marks is an object': doc(
      paragraph({ type: 'text', text: 'x', marks: { a: 1 } })
    ),
    'marks are not marks': doc(
      paragraph(text('x', null, 1, 'bold', ['bold'], {}))
    ),
    'mark type is an object': doc(paragraph(text('x', { type: { a: 1 } }))),
    'attrs is a string': doc({
      type: 'heading',
      attrs: 'x',
      content: [text('h')],
    }),
    'attrs is an array': doc({ type: 'image', attrs: ['x'] }),
    'mark attrs is a string': doc(
      paragraph(text('x', { type: 'link', attrs: 'x' }))
    ),
    'type is an object': doc({ type: { a: 1 } }),
    'type is a number': doc({ type: 1 }),
    'link without attrs': doc(paragraph(text('x', { type: 'link' }))),
    'heading without attrs': doc({ type: 'heading', content: [text('h')] }),
    'ordered list without attrs': doc({ type: 'orderedList' }),
    'image without attrs': doc({ type: 'image' }),
    'iframe without attrs': doc({ type: 'iframe' }),
    'mention without attrs': doc(paragraph({ type: 'mention' })),
    'contract mention without attrs': doc(
      paragraph({ type: 'contract-mention' })
    ),
    'grid without attrs': doc({ type: 'gridCardsComponent' }),
    'grid with a number': doc({
      type: 'gridCardsComponent',
      attrs: { contractIds: 5 },
    }),
    'tweet without attrs': doc({ type: 'tiptapTweet' }),
    'tweet with a number': doc({ type: 'tiptapTweet', attrs: { tweetId: 5 } }),
    'link preview without attrs': doc({ type: 'linkPreview' }),
    'link preview with numbers': doc({
      type: 'linkPreview',
      attrs: { url: 5, title: 5, description: 5, image: 5, id: 5 },
    }),
    'a document that is not an object': 5,
    'a document that is an array': [paragraph(text('x'))],
  }
  for (const [name, content] of Object.entries(cases)) {
    for (const size of sizes) {
      const html = render(content, size)
      assert.ok(!html.includes('[object Object]'), `${name}: ${html}`)
    }
  }
  assert.equal(render({ type: 'doc', content: 'x' }), empty)
  assert.match(render(doc(paragraph(text('x', { type: 'link' })))), /href="#"/)
  assert.match(
    render(doc({ type: 'heading', content: [text('h')] })),
    /<h1>h<\/h1>/
  )
})

test('a very deep document renders its top levels and stops', () => {
  let node: unknown = paragraph(text('bottom'))
  for (let i = 0; i < 5000; i++) node = { type: 'blockquote', content: [node] }
  const html = render(doc(node))
  assert.ok(html.includes('<blockquote>'))
  assert.ok(!html.includes('bottom'))

  // ordinary nesting is far below the limit
  let shallow: unknown = paragraph(text('bottom'))
  for (let i = 0; i < 40; i++)
    shallow = { type: 'blockquote', content: [shallow] }
  assert.ok(render(doc(shallow)).includes('bottom'))
})

test('link marks only ever point at http(s), a site path or an anchor', () => {
  const hrefOf = (href: unknown) =>
    render(doc(paragraph(text('x', { type: 'link', attrs: { href } })))).match(
      /<a [^>]*href="([^"]*)"/
    )?.[1]
  assert.equal(hrefOf('https://example.com/a'), 'https://example.com/a')
  assert.equal(hrefOf('/browse'), '/browse')
  assert.equal(hrefOf('#section'), '#section')
  for (const href of [
    'javascript:alert(1)',
    ' JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:x',
    '//example.com',
    '/\\example.com',
    5,
    true,
    null,
    { a: 1 },
    ['https://example.com'],
  ]) {
    assert.equal(hrefOf(href), '#', String(href))
  }
})

test('link previews only link over http(s)', () => {
  const preview = (attrs: object) =>
    render(doc({ type: 'linkPreview', attrs: { title: 'T', ...attrs } }))
  const none = render(doc())
  assert.match(
    preview({ url: 'https://example.com/a' }),
    /href="https:\/\/example.com\/a"/
  )
  // previews stored without a scheme keep rendering as they always have
  assert.match(
    preview({ url: 'www.example.com/a' }),
    /href="www.example.com\/a"/
  )
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'vbscript:x',
    'ms-msdt:x',
    5,
    true,
    null,
    undefined,
    { a: 1 },
  ]) {
    assert.equal(preview({ url }), none, String(url))
  }
})

test('mention labels stay on the site', () => {
  const hrefs = (html: string) =>
    [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1])
  const user = (label: unknown) =>
    hrefs(
      render(doc(paragraph({ type: 'mention', attrs: { id: 'u', label } })))
    )
  assert.deepEqual(user('alice'), ['/alice'])
  assert.deepEqual(user('/example.com/login'), ['/example.com/login'])
  assert.deepEqual(user('\\example.com'), ['/example.com'])
  assert.deepEqual(user('\t/example.com'), ['/example.com'])
  assert.deepEqual(user('/\n/example.com'), ['/example.com'])
  // labels written before market mentions had their own node type
  assert.deepEqual(user('/alice/will-it-rain'), ['/alice/will-it-rain'])

  const market = (label: unknown) =>
    hrefs(
      render(
        doc(paragraph({ type: 'contract-mention', attrs: { id: 'c', label } }))
      )
    )
  assert.deepEqual(market('/alice/will-it-rain'), ['/alice/will-it-rain'])
  for (const label of [
    'javascript:alert(1)',
    'https://example.com/alice/will-it-rain',
    '//example.com/a',
    '/\\example.com/a',
    '/\t/example.com/a',
    'data:text/html,x',
    5,
    true,
    { pathname: '/a' },
  ]) {
    assert.deepEqual(market(label), [], String(label))
  }
})

// The site's extensions never declare a risky name. These stand-ins do, to
// show the names are refused even then, and that an element only gets what
// React can't act on.
const everyRiskyName = [
  'dangerouslySetInnerHTML',
  'innerHTML',
  'children',
  'ref',
  'key',
  'is',
  'srcDoc',
  'srcdoc',
  'action',
  'formAction',
  'style',
  'class',
  'className',
  'onClick',
  'onclick',
  'ONCLICK',
  'onError',
  'onanything',
]
const riskyAttributes = () =>
  Object.fromEntries(
    [...everyRiskyName, 'safe'].map((name) => [name, { default: null }])
  )
const DeclaresRiskyNode = Node.create({
  name: 'declaresRisky',
  group: 'block',
  content: 'inline*',
  addAttributes: riskyAttributes,
  renderHTML: ({ HTMLAttributes }) => ['risky-element', HTMLAttributes, 0],
})
const DeclaresRiskyMark = Mark.create({
  name: 'declaresRiskyMark',
  addAttributes: riskyAttributes,
  renderHTML: ({ HTMLAttributes }) => ['risky-mark', HTMLAttributes, 0],
})
const EmitsRiskyNode = Node.create({
  name: 'emitsRisky',
  group: 'block',
  content: 'inline*',
  renderHTML: () => [
    'emits-risky',
    {
      class: 'from-extension',
      style: 'color: red',
      onclick: 'window.probe = 1',
      onClick: 'window.probe = 1',
      dangerouslySetInnerHTML: { __html: MARKER },
      srcdoc: MARKER,
      children: MARKER,
      title: 'kept',
    },
    0,
  ],
})
const TextAlign = Extension.create({
  name: 'textAlign',
  addGlobalAttributes: () => [
    { types: ['paragraph'], attributes: { textAlign: { default: null } } },
  ],
})
const renderWith = (content: unknown) =>
  renderToStaticMarkup(
    <>
      {generateReact(content as JSONContent, [
        StarterKit,
        DeclaresRiskyNode,
        DeclaresRiskyMark,
        EmitsRiskyNode,
        TextAlign,
      ])}
    </>
  )

test('a risky name is refused even when an extension declares it', () => {
  const risky = Object.fromEntries(
    everyRiskyName.map((name) => [name, 'window.probe = 1'])
  )
  assert.equal(
    renderWith(
      doc({
        type: 'declaresRisky',
        attrs: {
          ...risky,
          dangerouslySetInnerHTML: { __html: MARKER },
          safe: 'yes',
        },
        content: [
          text('x', {
            type: 'declaresRiskyMark',
            attrs: { ...risky, safe: 1 },
          }),
        ],
      })
    ),
    '<risky-element safe="yes"><risky-mark safe="1">x</risky-mark></risky-element>'
  )
})

test('an element drops what React would act on, whoever asked for it', () => {
  assert.equal(
    renderWith(doc({ type: 'emitsRisky', content: [text('x')] })),
    '<emits-risky class="from-extension" title="kept">x</emits-risky>'
  )
})

test('attributes an extension adds to another type count as declared', () => {
  assert.equal(
    renderWith(
      doc({
        type: 'paragraph',
        attrs: { textAlign: 'center', other: 'x' },
        content: [text('x')],
      })
    ),
    '<p textAlign="center">x</p>'
  )
  assert.equal(
    renderWith(
      doc({ type: 'heading', attrs: { level: 2, textAlign: 'center' } })
    ),
    '<h2 level="2"></h2>'
  )
})

test('pickStoredAttrs keeps plain values under harmless names', () => {
  const attrs = {
    src: 'https://example.com/a.png',
    alt: null,
    count: 2,
    open: false,
    nan: NaN,
    object: { a: 1 },
    list: ['a'],
    missing: undefined,
    onClick: 'x',
    style: 'color: red',
    className: 'x',
    dangerouslySetInnerHTML: { __html: MARKER },
  }
  assert.deepEqual(pickStoredAttrs(attrs), {
    src: 'https://example.com/a.png',
    alt: null,
    count: 2,
    open: false,
  })
  assert.deepEqual(pickStoredAttrs(attrs, new Set(['src', 'onClick'])), {
    src: 'https://example.com/a.png',
  })
  for (const notAttrs of [undefined, null, 'x', 5, ['src'], () => 1]) {
    assert.deepEqual(pickStoredAttrs(notAttrs), {})
  }
  // a stored "__proto__" key is a plain key, not a prototype
  const withProto = JSON.parse('{"__proto__": {"polluted": true}, "a": 1}')
  assert.deepEqual(pickStoredAttrs(withProto), { a: 1 })
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

test('isSitePath and isWebUrl', () => {
  for (const path of ['/', '/alice', '/alice/will-it-rain?play=true#x']) {
    assert.ok(isSitePath(path), path)
  }
  for (const notPath of [
    '',
    'alice',
    '//example.com',
    '/\\example.com',
    '/\t/example.com',
    '/\n/example.com',
    '/\r\\example.com',
    'https://manifold.markets/alice',
    'javascript:alert(1)',
    5,
    null,
    undefined,
    { pathname: '/' },
  ]) {
    assert.ok(!isSitePath(notPath), String(notPath))
  }
  for (const url of [
    'https://example.com',
    'HTTP://example.com',
    '/alice',
    'www.example.com',
    '//example.com',
  ]) {
    assert.ok(isWebUrl(url), url)
  }
  for (const notUrl of [
    '',
    'javascript:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    'mailto:a@example.com',
    5,
    null,
    undefined,
    { href: 'https://example.com' },
  ]) {
    assert.ok(!isWebUrl(notUrl), String(notUrl))
  }
})
