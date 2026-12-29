// How stored rich text (TipTap JSON) turns into DOM: it renders what the editor
// can produce and nothing else a stored document asks for.
//
// Run: `yarn test:editor` at the repo root or in web/ (CI runs it as part of
// `yarn test`). For this file alone, from web/:
//   node -r ./test-register.cjs --test components/editor/rich-content-render.test.tsx
// It loads the real <Content>, so the first test takes ~10s.
//
// rich-content-render.golden.json is the HTML the renderer produced for
// `everydayDoc` before stored attributes were filtered: it was generated with
// the editor components as they are on main at 6d964c2bd. The golden test
// keeps ordinary content rendering byte for byte the same. Regenerate it only
// for an intended change to how ordinary content looks: add UPDATE_GOLDEN=1.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  Extension,
  getSchema,
  Mark,
  Node,
  type JSONContent,
} from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Node as ProseMirrorNode } from 'prosemirror-model'
import { renderToStaticMarkup } from 'react-dom/server'
import Iframe from 'common/util/tiptap-iframe'
import { JSONEmpty } from 'web/components/contract/contract-description'
import { NativeContext } from 'web/components/native-message-provider'
import { Content, editorExtensions } from 'web/components/widgets/editor'
import {
  cleanStoredDoc,
  generateReact,
  isSitePath,
  pickStoredAttrs,
  toEditorContent,
  toHttpUrl,
  toImageSrc,
  toLinkHref,
  toPageUrl,
} from './utils'

type Size = 'sm' | 'md' | 'lg'
const sizes: Size[] = ['sm', 'md', 'lg']

// Test documents are deliberately not valid JSONContent: they are what a
// client could send, not what the editor would write.
//
// <Content> catches an error from the renderer and shows nothing, which would
// let a test pass on an empty page. So every render also checks that the
// renderer did not throw.
const render = (content: unknown, size: Size = 'md') => {
  const logged: unknown[][] = []
  const consoleError = console.error
  console.error = (...args: unknown[]) => logged.push(args)
  try {
    return renderToStaticMarkup(
      <Content content={content as JSONContent} size={size} />
    )
  } finally {
    console.error = consoleError
    const thrown = logged.filter((args) =>
      String(args[0]).includes('Error generating react')
    )
    assert.deepEqual(thrown, [], 'the renderer threw')
  }
}

const doc = (...content: unknown[]) => ({ type: 'doc', content })
const text = (value: string, ...marks: unknown[]) =>
  marks.length
    ? { type: 'text', text: value, marks }
    : { type: 'text', text: value }
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })
// A valid node to put after a bad one: it has to survive.
const after = paragraph(text('after'))

const MARKER = '<i data-probe="1">probe</i>'

// The class the editor has stored on every link since 2023.
const storedLinkClass =
  'break-anywhere hover:underline hover:decoration-primary-400 hover:decoration-2 active:underline active:decoration-primary-400'
const link = (href: string) => ({
  type: 'link',
  attrs: { href, target: '_blank', class: storedLinkClass },
})

// One of everything the editor writes today, plus the iframe attributes older
// editor versions wrote (frameborder, allowfullscreen, height) and the ones
// embeds written through the API carry (width, allow).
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
  // an embed written through the API, with a size and media permissions
  {
    type: 'iframe',
    attrs: {
      src: 'https://player.vimeo.com/video/123',
      width: 640,
      height: 360,
      allow: 'fullscreen; picture-in-picture',
      allowfullscreen: true,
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
  for (const value of [{ a: 1 }, ['a'], { toString: 'x' }]) {
    assert.equal(
      render(
        doc({
          type: 'image',
          attrs: { src: 'https://example.com/a.png', alt: value, title: value },
        })
      ),
      render(
        doc({ type: 'image', attrs: { src: 'https://example.com/a.png' } })
      )
    )
    assert.equal(
      render(doc({ type: 'image', attrs: { src: value } }, after)),
      render(doc(after))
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

test('a code block language is one class token', () => {
  const block = (language: unknown) =>
    render(
      doc({ type: 'codeBlock', attrs: { language }, content: [text('x')] })
    )
  for (const language of ['js', 'c++', 'c#', 'objective-c', 'text/x-sql', 'λ'])
    assert.ok(
      block(language).includes(`<code class="language-${language}">`),
      language
    )
  for (const language of [
    'js fixed inset-0 z-50',
    'js\tfixed',
    'js\nfixed',
    'js fixed',
    'js\u0001',
    '',
    7,
    true,
  ]) {
    assert.equal(block(language), block(null), JSON.stringify(language))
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
        allow: 'camera; microphone; geolocation',
        srcdoc: MARKER,
        srcDoc: MARKER,
        width: '100vw',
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

test('embeds written through the API keep a size and media permissions', () => {
  const embed = (attrs: object) =>
    render(
      doc({ type: 'iframe', attrs: { src: 'https://example.com/v', ...attrs } })
    ).match(/<iframe [^>]*>/)?.[0]
  const plain = embed({})
  assert.ok(embed({ width: 640 })?.includes(' width="640"'))
  assert.ok(embed({ width: '100%' })?.includes(' width="100%"'))
  for (const width of ['100vw', '640 onload=x', -1, true])
    assert.equal(embed({ width }), plain, String(width))

  const allowOf = (allow: unknown) =>
    embed({ allow })?.match(/ allow="([^"]*)"/)?.[1]
  assert.equal(allowOf('fullscreen'), 'fullscreen')
  assert.equal(
    allowOf(
      'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share'
    ),
    'autoplay; encrypted-media; picture-in-picture'
  )
  // the first directive for a feature is the one that counts
  assert.equal(allowOf("Fullscreen *; fullscreen 'none'"), 'fullscreen *')
  assert.equal(
    allowOf('fullscreen https://Example.com/path'),
    'fullscreen https://example.com'
  )
  // nothing about the viewer's device is granted
  for (const allow of [
    'camera; microphone',
    'display-capture; clipboard-read; payment',
    '',
    5,
    true,
  ])
    assert.equal(embed({ allow }), plain, String(allow).slice(0, 40))

  // A restriction is never dropped: without it the frame would get more than
  // the document gave it.
  assert.equal(allowOf("fullscreen 'none'"), 'fullscreen &#x27;none&#x27;')
  assert.equal(
    allowOf("camera 'none'; microphone; autoplay"),
    'camera &#x27;none&#x27;; autoplay'
  )
  assert.equal(
    allowOf('fullscreen javascript:alert(1)'),
    'fullscreen &#x27;none&#x27;'
  )
  const denied = embed({ allowFullScreen: true, allow: "fullscreen 'none'" })
  assert.ok(denied?.includes(' allow="fullscreen &#x27;none&#x27;"'), denied)

  // A value too long to read may hold a restriction. It grants nothing, also
  // next to the fullscreen flag older embeds carry.
  const nothing = [
    'fullscreen',
    'picture-in-picture',
    'encrypted-media',
    'autoplay',
  ]
    .map((feature) => `${feature} &#x27;none&#x27;`)
    .join('; ')
  const padded = "fullscreen 'none'; " + 'x; '.repeat(1000)
  assert.equal(allowOf(padded), nothing)
  assert.equal(allowOf('fullscreen; ' + 'x'.repeat(5000)), nothing)
  const paddedWithFlag = embed({ allowFullScreen: true, allow: padded })
  assert.ok(paddedWithFlag?.includes(` allow="${nothing}"`), paddedWithFlag)
})

test('same-origin iframes deny explicit non-media allowlists', () => {
  const none = '&#x27;none&#x27;'
  for (const [allow, expected] of [
    ['geolocation https://other.example', `geolocation ${none}`],
    [
      "geolocation 'none'; gamepad 'none'",
      `geolocation ${none}; gamepad ${none}`,
    ],
    ['geolocation *', `geolocation ${none}`],
    ["gamepad 'self'", `gamepad ${none}`],
    ["gamepad 'src'; gamepad 'none'", `gamepad ${none}`],
  ]) {
    const html = render(
      doc({ type: 'iframe', attrs: { src: '/embed', allow } })
    )
    assert.equal(
      html.match(/<iframe [^>]*? allow="([^"]*)"/)?.[1],
      expected,
      allow
    )
  }
})

test('unknown node types render nothing and unknown marks render their text', () => {
  assert.equal(
    render(doc({ type: 'script', content: [text('x')] }, after)),
    render(doc(after))
  )
  for (const type of [
    'constructor',
    '__proto__',
    'toString',
    'hasOwnProperty',
  ]) {
    assert.equal(
      render(doc({ type, attrs: undeclared }, after)),
      render(doc(after)),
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
    render(doc({ type: 'bold', content: [text('x')] }, after)),
    render(doc(after))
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

// What a malformed node costs: itself. Everything around it still renders,
// and the renderer never throws (render() checks that on every call).
test('a malformed node is skipped and the rest of the document renders', () => {
  const nodes: Record<string, unknown> = {
    'text is an object': paragraph({ type: 'text', text: { a: 1 } }),
    'typeless text is an object': paragraph({ text: { a: 1 } }),
    'content is a string': { type: 'paragraph', content: 'x' },
    'content is an object': { type: 'blockquote', content: { a: 1 } },
    'children are not nodes': paragraph(null, 1, 'x', ['y'], undefined),
    'marks is an object': paragraph({ ...text('x'), marks: { a: 1 } }),
    'marks are not marks': paragraph(text('x', null, 1, 'bold', ['bold'], {})),
    'mark type is an object': paragraph(text('x', { type: { a: 1 } })),
    'attrs is a string': { type: 'heading', attrs: 'x', content: [text('h')] },
    'attrs is an array': { type: 'image', attrs: ['x'] },
    'mark attrs is a string': paragraph(
      text('x', { type: 'link', attrs: 'x' })
    ),
    'type is an object': { type: { a: 1 } },
    'type is a number': { type: 1 },
    'a number': 5,
    'a string': 'x',
    null: null,
    'an array': [paragraph(text('x'))],
    'link without attrs': paragraph(text('x', { type: 'link' })),
    'heading without attrs': { type: 'heading', content: [text('h')] },
    'ordered list without attrs': { type: 'orderedList' },
    'code block without attrs': { type: 'codeBlock', content: [text('x')] },
    'image without attrs': { type: 'image' },
    'iframe without attrs': { type: 'iframe' },
    'mention without attrs': paragraph({ type: 'mention' }),
    'contract mention without attrs': paragraph({ type: 'contract-mention' }),
    'grid without attrs': { type: 'gridCardsComponent' },
    'grid with a number': {
      type: 'gridCardsComponent',
      attrs: { contractIds: 5 },
    },
    'tweet without attrs': { type: 'tiptapTweet' },
    'tweet with a number': { type: 'tiptapTweet', attrs: { tweetId: 5 } },
    'link preview without attrs': { type: 'linkPreview' },
    'link preview with numbers': {
      type: 'linkPreview',
      attrs: { url: 5, title: 5, description: 5, image: 5, id: 5 },
    },
  }
  for (const [name, node] of Object.entries(nodes)) {
    for (const size of sizes) {
      const html = render(doc(node, after), size)
      assert.ok(html.endsWith('<p>after</p></div>'), `${name}: ${html}`)
      assert.ok(!html.includes('[object Object]'), `${name}: ${html}`)
    }
  }
  assert.match(render(doc(paragraph(text('x', { type: 'link' })))), /href="#"/)
  assert.match(
    render(doc({ type: 'heading', content: [text('h')] })),
    /<h1>h<\/h1>/
  )
})

test('a document that is not a document renders nothing, without failing', () => {
  for (const content of [
    5,
    true,
    [paragraph(text('x'))],
    { type: 'doc', content: 'x' },
    { type: 'doc', content: { a: 1 } },
    { type: { a: 1 } },
    {},
  ]) {
    for (const size of sizes)
      assert.equal(render(content, size), render(doc(), size))
  }
})

test('a text node is its text and marks, whatever else it carries', () => {
  assert.equal(
    render(
      doc(
        paragraph({
          type: 'text',
          text: 'kept',
          marks: [{ type: 'bold' }],
          content: [paragraph(text('inner')), { type: 'horizontalRule' }],
          attrs: undeclared,
        })
      )
    ),
    render(doc(paragraph(text('kept', { type: 'bold' }))))
  )
})

test('nothing block-level is rendered inside a paragraph, heading or code block', () => {
  const blocks: unknown[] = [
    paragraph(text('inner')),
    { type: 'heading', attrs: { level: 2 }, content: [text('inner')] },
    { type: 'blockquote', content: [paragraph(text('inner'))] },
    { type: 'bulletList', content: [{ type: 'listItem' }] },
    { type: 'orderedList', attrs: { start: 1 } },
    { type: 'listItem', content: [paragraph(text('inner'))] },
    { type: 'codeBlock', content: [text('inner')] },
    { type: 'horizontalRule' },
    // drawn as a <div> around the frame
    nodeSamples['manifold embed'],
    { type: 'iframe', attrs: { src: 'javascript:alert(1)' } },
    nodeSamples.linkPreview,
    nodeSamples.tiptapTweet,
    nodeSamples.gridCardsComponent,
    // a document inside a paragraph is still inside a paragraph
    doc(paragraph(text('inner'))),
  ]
  const containers = [
    (...content: unknown[]) => paragraph(...content),
    (...content: unknown[]) => ({
      type: 'heading',
      attrs: { level: 2 },
      content,
    }),
    (...content: unknown[]) => ({ type: 'codeBlock', content }),
  ]
  for (const container of containers) {
    const expected = render(doc(container(text('before'), text('after'))))
    for (const block of blocks) {
      assert.equal(
        render(doc(container(text('before'), block, text('after')))),
        expected,
        JSON.stringify(block)
      )
    }
  }
  // What a line of text can hold still renders there.
  const inLine = render(
    doc(
      paragraph(
        text('a'),
        { type: 'hardBreak' },
        nodeSamples.mention,
        nodeSamples['contract-mention'],
        nodeSamples.image,
        nodeSamples.iframe
      )
    )
  )
  for (const expected of [
    '<br/>',
    '@alice',
    '/alice/will-it-rain',
    '<img ',
    '<iframe ',
  ])
    assert.ok(inLine.includes(expected), expected)
  // And blocks render inside blocks as before.
  assert.ok(
    render(
      doc({
        type: 'blockquote',
        content: [nodeSamples.bulletList, nodeSamples.linkPreview],
      })
    ).includes('<blockquote><ul><li><p>hi</p></li></ul><div ')
  )
})

test('a list item straight inside a list item is not rendered', () => {
  const item = (...content: unknown[]) => ({ type: 'listItem', content })
  const list = (...content: unknown[]) => ({ type: 'bulletList', content })
  assert.equal(
    render(doc(list(item(paragraph(text('a')), item(paragraph(text('b'))))))),
    render(doc(list(item(paragraph(text('a'))))))
  )
  // also with a document in between, which draws no element of its own
  assert.equal(
    render(
      doc(list(item(paragraph(text('a')), doc(item(paragraph(text('b')))))))
    ),
    render(doc(list(item(paragraph(text('a')), doc()))))
  )
  // a nested list is the ordinary way to nest items
  assert.ok(
    render(
      doc(list(item(paragraph(text('a')), list(item(paragraph(text('b')))))))
    ).includes('<li><p>a</p><ul><li><p>b</p></li></ul></li>')
  )
})

test('marks go around text only', () => {
  const marks = [{ type: 'bold' }, link('https://example.com/')]
  assert.equal(
    render(doc({ ...paragraph(text('a'), nodeSamples.mention), marks })),
    render(doc(paragraph(text('a'), nodeSamples.mention)))
  )
  assert.equal(
    render(
      doc(
        paragraph(
          { ...nodeSamples.mention, marks },
          { type: 'hardBreak', marks }
        )
      )
    ),
    render(doc(paragraph(nodeSamples.mention, { type: 'hardBreak' })))
  )
})

test('one mark of each type, and marks count toward the depth limit', () => {
  const many = Array.from({ length: 5000 }, () => ({ type: 'bold' }))
  assert.equal(
    render(doc(paragraph(text('x', ...many, { type: 'italic' }, ...many)))),
    render(doc(paragraph(text('x', { type: 'bold' }, { type: 'italic' }))))
  )
  assert.equal(
    render(
      doc(
        paragraph(
          text(
            'x',
            link('https://example.com/first'),
            link('https://example.com/second')
          )
        )
      )
    ),
    render(doc(paragraph(text('x', link('https://example.com/first')))))
  )

  // doc 0 > blockquote 1..97 > paragraph 98 > text 99: room for one mark
  const nest = (inner: unknown, levels: number) => {
    let node = inner
    for (let i = 0; i < levels; i++)
      node = { type: 'blockquote', content: [node] }
    return doc(node)
  }
  const marked = text(
    'x',
    { type: 'bold' },
    { type: 'italic' },
    { type: 'code' }
  )
  assert.ok(
    render(nest(paragraph(marked), 97)).includes('<p><strong>x</strong></p>')
  )
  assert.ok(
    render(nest(paragraph(marked), 90)).includes(
      '<p><strong><em><code>x</code></em></strong></p>'
    )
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

test('a document stored inside a document renders what it holds, in place', () => {
  // what an importer leaves when it appends a whole document to a post
  const imported = doc(
    paragraph(text('imported one')),
    paragraph(text('imported two'))
  )
  const post = doc(
    paragraph(text('intro')),
    imported,
    { type: 'blockquote', content: [doc(paragraph(text('quoted')))] },
    paragraph(text('outro'))
  )
  for (const size of sizes) {
    assert.ok(
      render(post, size).includes(
        '<p>intro</p><p>imported one</p><p>imported two</p>' +
          '<blockquote><p>quoted</p></blockquote><p>outro</p>'
      ),
      size
    )
  }
  // a paragraph still holds no paragraph, whatever sits between them
  assert.equal(
    render(doc(paragraph(text('a'), imported, text('b')), after)),
    render(doc(paragraph(text('a'), text('b')), after))
  )
})

test('every slot of a content array counts toward the node limit', () => {
  // 20,001 things that are not nodes, then a paragraph
  const filler = (length: number): unknown[] =>
    Array.from({ length }, (_, i) => [5, 'x', null, true, [], 0][i % 6])
  const shown = { type: 'doc', content: [...filler(15_000), after] }
  assert.ok(render(shown).includes('<p>after</p>'))
  assert.equal(render(shown), render(doc(after)))
  const cut = { type: 'doc', content: [...filler(20_001), after] }
  assert.ok(!render(cut).includes('<p>after</p>'))
  // spread over many arrays, nested, or inside a paragraph: the same count
  const spread = doc(
    ...Array.from({ length: 21 }, () => ({
      type: 'blockquote',
      content: filler(1000),
    })),
    after
  )
  assert.ok(!render(spread).includes('<p>after</p>'))
  const inline = doc({ type: 'paragraph', content: filler(20_001) }, after)
  assert.ok(!render(inline).includes('<p>after</p>'))
})

test('a very wide document renders up to the node limit, and the rest is cut', () => {
  // More siblings than can be passed as arguments to one call.
  const breaks = Array.from({ length: 300_000 }, () => ({ type: 'hardBreak' }))
  const html = render(
    doc({ type: 'paragraph', content: [text('first'), ...breaks] }, after)
  )
  assert.ok(html.includes('<p>first<br/><br/>'), html.slice(0, 300))
  const rendered = html.split('<br/>').length - 1
  assert.ok(rendered > 10_000 && rendered < 20_000, String(rendered))
  assert.ok(!html.includes('<p>after</p>'))

  // An ordinary long document is nowhere near it.
  const long = doc(
    ...Array.from({ length: 2000 }, (_, i) => paragraph(text(`line ${i}`)))
  )
  assert.ok(render(long).endsWith('<p>line 1999</p></div>'))
})

test('link marks only ever point at http(s), a site path or an anchor', () => {
  const hrefOf = (href: unknown) =>
    render(doc(paragraph(text('x', { type: 'link', attrs: { href } })))).match(
      /<a [^>]*href="([^"]*)"/
    )?.[1]
  assert.equal(hrefOf('https://example.com/a'), 'https://example.com/a')
  assert.equal(hrefOf('HTTPS://Example.com/a b'), 'HTTPS://Example.com/a b')
  assert.equal(hrefOf('/browse'), '/browse')
  assert.equal(hrefOf('#section'), '#section')
  for (const href of [
    // where these lead depends on the page they are read from, so they are
    // not links: a link is used exactly as stored, or not at all
    'https:example.com',
    'https:/example.com',
    'https:\\\\example.com',
    'http:example.com/a',
    ' https://example.com/a',
    '\nhttps://example.com/a',
    'ht\ttps://example.com/a',
    'javascript:alert(1)',
    ' JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:x',
    'mailto:a@example.com',
    '//example.com',
    '/\\example.com',
    '/\t/example.com',
    '/\n/example.com',
    '/\r\\example.com',
    '\t//example.com',
    'example.com/a',
    '',
    5,
    true,
    null,
    { a: 1 },
    ['https://example.com'],
  ]) {
    assert.equal(hrefOf(href), '#', JSON.stringify(href))
  }
  // a path on this site is an internal link, an http(s) one elsewhere is not
  const anchor = (href: string) =>
    render(doc(paragraph(text('x', link(href))))).match(/<a [^>]*>/)?.[0]
  assert.ok(!anchor('/browse')?.includes('target='))
  assert.ok(!anchor('https://manifold.markets/browse')?.includes('target='))
  // a file on this site is not a page, so it opens like an outside link
  for (const file of ['/maniperp.pdf', 'https://manifold.markets/a.PDF?x=1#p2'])
    assert.ok(anchor(file)?.includes('target="_blank"'), file)
  assert.ok(!anchor('/browse?q=a.pdf#b.pdf')?.includes('target='))
  // except in the app, which ignores new windows for our own site
  const inApp = (href: string) => {
    const content = doc(paragraph(text('x', link(href)))) as JSONContent
    return renderToStaticMarkup(
      <NativeContext.Provider
        value={{ isNative: true, platform: 'ios', version: '1', isIOS: true }}
      >
        <Content content={content} size="md" />
      </NativeContext.Provider>
    )
  }
  assert.match(inApp('/maniperp.pdf'), /target="_self"/)
  assert.match(inApp('https://manifold.markets/a.pdf'), /target="_self"/)
  assert.match(inApp('https://example.com/a.pdf'), /target="_blank"/)
  assert.ok(anchor('https://example.com/')?.includes('target="_blank"'))
  assert.ok(anchor('https://example.com/')?.includes('rel="noopener ugc"'))
})

test('link previews link to, and load images from, http(s) or this site only', () => {
  const preview = (attrs: object) =>
    render(doc({ type: 'linkPreview', attrs: { title: 'T', ...attrs } }))
  const none = render(doc())
  assert.match(
    preview({ url: 'https://example.com/a' }),
    /href="https:\/\/example.com\/a"/
  )
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'vbscript:x',
    'ms-msdt:x',
    'www.example.com/a',
    '//example.com/a',
    '/\\example.com/a',
    '/\t/example.com/a',
    'https:example.com',
    ' https://example.com/a',
    '#top',
    'a',
    5,
    true,
    null,
    undefined,
    { a: 1 },
  ]) {
    assert.equal(preview({ url }), none, String(url))
  }
  // a page on this site, with a picture from this site
  const onSite = preview({ url: '/browse', image: '/3d-coins/basic.png' })
  assert.match(onSite, /<a [^>]*href="\/browse"/)
  assert.match(onSite, /<img [^>]*src="\/3d-coins\/basic.png"/)

  // A bad image costs the image. The card, its text and its link stay.
  const withImage = (image: unknown) =>
    preview({ url: 'https://example.com/a', description: 'D', image })
  const noImage = withImage(null)
  assert.ok(noImage.includes('>T</div>') && noImage.includes('>D</div>'))
  assert.ok(
    withImage('https://example.com/i.png').includes(
      'src="https://example.com/i.png"'
    )
  )
  for (const image of [
    'cid:chart',
    'javascript:alert(1)',
    'data:image/png;base64,iVBORw0KGgo=',
    'i.png',
    '//example.com/i.png',
    '/\\example.com/i.png',
    'https:example.com/i.png',
    'hasOwnProperty',
    5,
    true,
  ]) {
    assert.equal(withImage(image), noImage, String(image))
  }
})

test('an image named like a built-in does not fail the rest of the page', () => {
  // React keeps a server-side table of the images it preloads, keyed by src.
  // A preview image is one of those. An ordinary image is lazy and is not.
  const preview = (image: unknown) => ({
    type: 'linkPreview',
    attrs: { url: 'https://example.com/a', title: 'T', image },
  })
  for (const name of [
    'hasOwnProperty',
    'constructor',
    '__proto__',
    'toString',
  ]) {
    const html = render(
      doc(
        preview(name),
        preview('https://example.com/one.png'),
        preview('https://example.com/two.png')
      ),
      'lg'
    )
    assert.ok(html.includes('src="https://example.com/one.png"'), name)
    assert.ok(html.includes('src="https://example.com/two.png"'), name)
    assert.ok(!html.includes(`"${name}"`), name)

    for (const size of sizes) {
      const withImage = render(
        doc(
          { type: 'image', attrs: { src: name } },
          preview('https://example.com/one.png'),
          preview('https://example.com/two.png')
        ),
        size
      )
      assert.ok(withImage.includes('src="https://example.com/two.png"'), name)
    }
  }
})

test('images load over http(s) or as an inline bitmap, nothing else', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  for (const size of sizes) {
    const srcOf = (src: unknown) =>
      render(
        doc({ type: 'image', attrs: { src, alt: 'a' } }, after),
        size
      ).match(/<img [^>]*src="([^"]*)"/)?.[1]
    for (const src of [
      'https://example.com/a.png',
      '/a.png',
      '//cdn.example.com/a.png',
      './chart.png',
      'chart.png',
      png,
    ])
      assert.equal(srcOf(src), src, `${size} ${src}`)
    // read the way a browser reads it
    assert.equal(
      srcOf(' https://example.com/a.png\n'),
      'https://example.com/a.png'
    )
    assert.equal(srcOf('/\t/example.com/a.png'), '//example.com/a.png')
    assert.equal(srcOf(123), '123')

    const none = render(doc(after), size)
    for (const src of [
      'cid:chart',
      'javascript:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<b>x</b>',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'blob:https://example.com/1',
      'file:///a.png',
      'mailto:a@example.com',
      '',
      ' \n',
      true,
      null,
    ]) {
      assert.equal(
        render(doc({ type: 'image', attrs: { src, alt: 'a' } }, after), size),
        none,
        `${size} ${String(src)}`
      )
    }
  }
  // alt and title pasted as numbers show as they always did
  assert.ok(
    render(
      doc({
        type: 'image',
        attrs: { src: 'https://example.com/a.png', alt: 2026, title: 7 },
      }),
      'lg'
    ).includes('alt="2026" title="7"')
  )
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
    render(
      doc(paragraph({ type: 'contract-mention', attrs: { id: 'c', label } }))
    )
  assert.deepEqual(hrefs(market('/alice/will-it-rain')), [
    '/alice/will-it-rain',
  ])
  // the full address of a market on this site links to its path, and keeps
  // pointing at the comment or tab it named
  for (const [label, path] of [
    ['https://manifold.markets/alice/will-it-rain', '/alice/will-it-rain'],
    [
      'https://manifold.markets/alice/will-it-rain?play=true#comments',
      '/alice/will-it-rain?play=true#comments',
    ],
    [
      'https://manifold.markets/alice/will-it-rain#k3Jx9aBcD2',
      '/alice/will-it-rain#k3Jx9aBcD2',
    ],
    [
      ' https://manifold.markets/alice/will-it-rain?tab=trades ',
      '/alice/will-it-rain?tab=trades',
    ],
    ['http://localhost:3000/alice/will-it-rain', '/alice/will-it-rain'],
    [
      'https://dev.manifold.markets/embed/alice/will-it-rain#x',
      '/alice/will-it-rain#x',
    ],
  ]) {
    assert.deepEqual(hrefs(market(label)), [path], label)
    assert.ok(market(label).includes('>' + label + '</a>'))
  }
  for (const label of [
    'javascript:alert(1)',
    'https://example.com/alice/will-it-rain',
    'https://manifold.markets.example.com/alice/will-it-rain',
    'https://manifold.markets/alice',
    '//example.com/a',
    '/\\example.com/a',
    '/\t/example.com/a',
    'data:text/html,x',
    5,
    true,
    { pathname: '/a' },
  ]) {
    assert.deepEqual(hrefs(market(label)), [], String(label))
  }
  // text that is not a link is still shown
  assert.ok(market('https://example.com/a').includes('https://example.com/a'))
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
const standIns = [
  StarterKit,
  Iframe,
  DeclaresRiskyNode,
  DeclaresRiskyMark,
  EmitsRiskyNode,
  TextAlign,
]
const renderWith = (content: unknown) =>
  renderToStaticMarkup(<>{generateReact(content as JSONContent, standIns)}</>)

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

test('generateReact itself never throws', () => {
  const awkward: unknown[] = [
    undefined,
    null,
    5,
    'x',
    [],
    {},
    { type: 'doc', content: 'x' },
    doc(null, 5, 'x', [], {}, { type: 5 }, { type: 'text', text: {} }),
    doc(paragraph({ type: 'text', text: 'x', marks: 'bold' })),
    doc(paragraph(text('x', { type: 'declaresRiskyMark', attrs: 5 }))),
    doc({
      type: 'iframe',
      attrs: { src: { toString: 1 }, width: {}, allow: [] },
    }),
    doc({ type: 'codeBlock', attrs: { language: { toString: 1 } } }),
    doc({ type: 'heading', attrs: { level: { valueOf: 1 } } }),
    doc({ type: 'orderedList', attrs: { start: [] } }),
    JSON.parse(
      '{"type":"doc","__proto__":{"type":"paragraph"},"content":[{"__proto__":[]}]}'
    ),
  ]
  for (const content of awkward) {
    assert.doesNotThrow(
      () => renderWith(content),
      JSON.stringify(content) ?? 'undefined'
    )
  }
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

test('URLs are read the way a browser reads them', () => {
  for (const path of ['/', '/alice', '/alice/will-it-rain?play=true#x']) {
    assert.ok(isSitePath(path), path)
    assert.equal(toLinkHref(path), path)
    assert.equal(toPageUrl(path), path)
    assert.equal(toImageSrc(path), path)
    assert.equal(toHttpUrl(path), undefined)
  }
  for (const notPath of [
    '',
    'alice',
    '//example.com',
    '/\\example.com',
    '/\t/example.com',
    '/\n/example.com',
    '/\r\\example.com',
    ' /alice',
    'javascript:alert(1)',
    5,
    null,
    undefined,
    { pathname: '/' },
  ]) {
    assert.ok(!isSitePath(notPath), String(notPath))
    assert.equal(toLinkHref(notPath), undefined, String(notPath))
    assert.equal(toPageUrl(notPath), undefined, String(notPath))
  }

  // kept as stored when plainly http(s)
  for (const url of [
    'https://example.com',
    'HTTP://example.com/A?b=c#d',
    'https://example.com/a b',
    'https://user@example.com:8080/a',
  ]) {
    assert.equal(toHttpUrl(url), url)
    assert.equal(toLinkHref(url), url)
    assert.equal(toPageUrl(url), url)
    assert.equal(toImageSrc(url), url)
  }
  for (const notUrl of [
    // Never turned into another URL. On an https page a browser reads
    // `https:example.com` as a path under the page it is on.
    'https:example.com',
    'https:/example.com',
    'http:example.com',
    'https:\\\\example.com\\a',
    ' https://example.com/a ',
    '\thttps://example.com/a',
    'ht\ntps://example.com/a',
    '',
    'example.com',
    'www.example.com',
    '//example.com',
    '/alice',
    'javascript:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    'mailto:a@example.com',
    'cid:chart',
    'https://',
    'https://exa mple.com',
    5,
    null,
    undefined,
    { href: 'https://example.com' },
  ]) {
    assert.equal(toHttpUrl(notUrl), undefined, String(notUrl))
  }

  assert.equal(toLinkHref('#section'), '#section')
  assert.equal(toLinkHref('#a\nb'), undefined)
  assert.equal(toPageUrl('#section'), undefined)

  // an image may also be relative to the page, or an inline bitmap
  const png = 'data:image/png;base64,iVBORw0KGgo='
  for (const src of ['a.png', './a.png', '//example.com/a.png', '#x', png])
    assert.equal(toImageSrc(src), src)
  assert.equal(toImageSrc(' a.png\t'), 'a.png')
  assert.equal(toImageSrc('/\t/example.com/a.png'), '//example.com/a.png')
  assert.equal(toImageSrc(5), '5')
  assert.equal(toLinkHref(png), undefined)
  for (const notImage of [
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,iVBOR"onerror="x',
    'data:image/png,<svg onload=x>',
    'data:text/html;base64,PGI+',
    'javascript:alert(1)',
    'java\nscript:alert(1)',
    'cid:chart',
    'blob:https://example.com/1',
    '',
    ' ',
    true,
    null,
    undefined,
    { src: 'a.png' },
  ]) {
    assert.equal(toImageSrc(notImage), undefined, String(notImage))
  }
})

// ---------------------------------------------------------------------------
// Loading a stored document into an editor. These build the editor's real
// schema and check documents against it. They do not mount an editor: there
// is no DOM here.

// Comments use the simple editor, descriptions and posts the full one.
const editors = [false, true].map((simple) => {
  const extensions = editorExtensions(simple)
  const schema = getSchema(extensions)
  const clean = (content: unknown) =>
    cleanStoredDoc(content, extensions, schema)
  return { name: simple ? 'simple editor' : 'full editor', schema, clean }
})
const fullEditor = editors[0]

// The editor draws a node where its schema allows that node, and only there.
// check() is ProseMirror's own test of that, for the whole document.
const assertLoads = (
  { schema }: typeof fullEditor,
  cleaned: JSONContent | undefined,
  message?: string
) => {
  assert.ok(cleaned, message)
  try {
    ProseMirrorNode.fromJSON(schema, cleaned).check()
  } catch (error) {
    assert.fail(`${error} in ${JSON.stringify(cleaned)} (${message})`)
  }
  const documentsBelowRoot = (node: JSONContent): number =>
    (node.content ?? []).reduce(
      (count, child) =>
        count +
        (child.type === schema.topNodeType.name ? 1 : 0) +
        documentsBelowRoot(child),
      0
    )
  assert.equal(documentsBelowRoot(cleaned), 0, message)
}
const depthOf = (node: JSONContent): number =>
  1 + Math.max(0, ...(node.content ?? []).map(depthOf))

const item = (...content: unknown[]) => ({ type: 'listItem', content })
const bullets = (...content: unknown[]) => ({ type: 'bulletList', content })
const quote = (...content: unknown[]) => ({ type: 'blockquote', content })
const rule = { type: 'horizontalRule' }
const picture = { type: 'image', attrs: { src: 'https://example.com/a.png' } }

test('the editor can draw every node it is handed', () => {
  // The document itself and text are the only types without a way to draw
  // them, so a stored document must never put a document below the root.
  for (const { name, schema } of editors) {
    for (const [type, { spec }] of Object.entries(schema.nodes)) {
      const drawn = typeof spec.toDOM === 'function'
      assert.equal(
        drawn,
        type !== schema.topNodeType.name && type !== 'text',
        `${name}: ${type}`
      )
    }
  }
})

test('what the editor writes loads exactly as it is', () => {
  const mainAttrs: Record<string, object> = {
    image: { src: 'https://example.com/a.png' },
    iframe: { src: 'https://www.youtube.com/embed/abc123' },
    mention: { id: 'user-1', label: 'alice' },
    'contract-mention': { id: 'contract-1', label: '/alice/will-it-rain' },
    gridCardsComponent: { contractIds: 'contract-1,contract-2' },
    tiptapTweet: { tweetId: 't1234567890123456789' },
    linkPreview: { url: 'https://example.com/article' },
    link: { href: 'https://example.com/' },
  }
  for (const editor of editors) {
    const { name, schema, clean } = editor
    const { nodes, marks } = schema
    const has = (type: string) => type in nodes
    const marked = (value: string, ...names: string[]) =>
      schema.text(
        value,
        names.map((mark) => marks[mark].create(mainAttrs[mark]))
      )
    const para = (...content: ProseMirrorNode[]) =>
      nodes.paragraph.create(null, content)
    const listItem = (...content: ProseMirrorNode[]) =>
      nodes.listItem.create(null, content)
    const leaf = (type: string, attrs?: object) =>
      nodes[type].create({ ...mainAttrs[type], ...attrs })

    const written = nodes.doc.create(null, [
      ...(has('heading')
        ? [nodes.heading.create({ level: 2 }, [marked('Heading')])]
        : []),
      para(
        marked('Plain, '),
        marked('bold', 'bold'),
        marked('italic', 'italic'),
        marked('struck', 'strike'),
        marked('code', 'code'),
        marked('bold italic link', 'bold', 'italic', 'link'),
        marked('spoiler', 'spoiler'),
        nodes.hardBreak.create(null, null, [marks.bold.create()]),
        leaf('mention'),
        leaf('contract-mention')
      ),
      nodes.bulletList.create(null, [
        listItem(
          para(marked('One')),
          nodes.bulletList.create(null, [listItem(para(marked('Nested')))])
        ),
      ]),
      nodes.orderedList.create({ start: 3 }, [listItem(para(marked('Three')))]),
      nodes.blockquote.create(null, [para(marked('Quoted'))]),
      nodes.codeBlock.create({ language: 'text/x-sql' }, [marked('select 1')]),
      nodes.codeBlock.create(),
      ...(has('horizontalRule') ? [nodes.horizontalRule.create()] : []),
      leaf('image'),
      leaf('image', { alt: 2026, title: 'Photo title' }),
      leaf('image', { src: '//cdn.example.org/chart.png' }),
      leaf('iframe'),
      leaf('gridCardsComponent'),
      leaf('tiptapTweet'),
      leaf('linkPreview', {
        id: 'preview-1',
        title: 'An article',
        description: 'What the article says',
        image: 'https://example.com/card.png',
        inputKey: 'comment-input',
        hideCloseButton: false,
      }),
      para(),
    ])
    written.check()
    const json = written.toJSON()
    const cleaned = clean(json)
    assertLoads(editor, cleaned, name)
    // (a link's class is the editor's own: it is not read from the document)
    assert.deepEqual(
      ProseMirrorNode.fromJSON(schema, cleaned).toJSON(),
      json,
      name
    )
  }
})

test('a document stored inside a document loads as its paragraphs', () => {
  // What an importer leaves when it appends a whole document to a post. The
  // post page loads a post into an editor for every reader.
  const imported = doc(
    paragraph(text('imported one')),
    paragraph(text('imported two'))
  )
  const post = doc(paragraph(text('intro')), imported, paragraph(text('outro')))
  const loaded = doc(
    paragraph(text('intro')),
    paragraph(text('imported one')),
    paragraph(text('imported two')),
    paragraph(text('outro'))
  )
  for (const editor of editors) {
    const { name, schema, clean } = editor
    assert.deepEqual(clean(post), loaded, name)
    assertLoads(editor, clean(post), name)
    // as it was stored, the editor could not have drawn it
    assert.throws(() => ProseMirrorNode.fromJSON(schema, post).check())

    // wherever the document sits, and however many there are
    for (const [stored, expected] of [
      [doc(doc(doc(paragraph(text('a'))))), doc(paragraph(text('a')))],
      [doc(quote(imported)), doc(quote(...imported.content))],
      [
        doc(bullets(item(paragraph(text('a')), imported))),
        doc(bullets(item(paragraph(text('a')), ...imported.content))),
      ],
      [
        doc(paragraph(text('a'), imported, text('b'))),
        doc(paragraph(text('a')), ...imported.content, paragraph(text('b'))),
      ],
      [doc(doc()), doc({ type: 'paragraph' })],
    ]) {
      assert.deepEqual(clean(stored), expected, JSON.stringify(stored))
      assertLoads(editor, clean(stored), name)
    }
  }
  // the editor is handed the same thing
  assert.deepEqual(
    toEditorContent(post as JSONContent, editorExtensions(false)),
    loaded
  )
  // a list of nodes goes inside a document: a document in it gives its nodes
  assert.deepEqual(
    toEditorContent(
      [paragraph(text('a')), imported, { type: 'table' }] as JSONContent[],
      editorExtensions(false)
    ),
    doc(paragraph(text('a')), ...imported.content)
  )
})

test('the editor is handed one document, whatever shape was stored', () => {
  const extensions = editorExtensions(false)
  const enter = (stored: unknown) =>
    toEditorContent(stored as JSONContent, extensions) as JSONContent
  // A post stored as a bare paragraph with a caption and an image. A
  // paragraph may not hold the image, and on its own it has nowhere to put it.
  const caption = text('caption')
  assert.deepEqual(
    enter(paragraph(caption, picture)),
    doc(paragraph(caption), picture)
  )
  // a list of nodes
  assert.deepEqual(
    enter([paragraph(text('a')), text('b'), picture]),
    doc(paragraph(text('a')), paragraph(text('b')), picture)
  )
  // nothing usable is an empty document, never an empty list
  for (const empty of [[], [{}], [null, 5], {}, { type: 'table' }])
    assert.deepEqual(enter(empty), doc({ type: 'paragraph' }))
  // a document is handed over as it is
  const whole = doc(paragraph(caption), picture)
  assert.deepEqual(enter(whole), whole)
  for (const stored of [paragraph(caption, picture), [], [text('b')], whole])
    assertLoads(fullEditor, enter(stored), JSON.stringify(stored))
})

test('a node the schema does not allow where it is stored is moved, not lost', () => {
  const { clean } = fullEditor
  const p = (value: string) => paragraph(text(value))
  const cases: [string, unknown, unknown][] = [
    [
      'a paragraph in a paragraph',
      doc(paragraph(text('a'), p('b'), text('c'))),
      doc(p('a'), p('b'), p('c')),
    ],
    [
      'a rule in a heading',
      doc({
        type: 'heading',
        attrs: { level: 2 },
        content: [text('a'), rule, text('b')],
      }),
      doc(
        { type: 'heading', attrs: { level: 2 }, content: [text('a')] },
        rule,
        p('b')
      ),
    ],
    [
      'an image in a paragraph',
      doc(paragraph(text('a'), picture, text('b'))),
      doc(p('a'), picture, p('b')),
    ],
    [
      'text straight in the document',
      doc(text('a'), text('b', { type: 'bold' }), p('c'), text('d')),
      doc(paragraph(text('a'), text('b', { type: 'bold' })), p('c'), p('d')),
    ],
    [
      'list items without a list',
      doc(item(p('a')), item(p('b'))),
      doc(bullets(item(p('a')), item(p('b')))),
    ],
    [
      'a list item straight in a list item',
      doc(bullets(item(p('a'), item(p('b'))))),
      doc(bullets(item(p('a')), item(p('b')))),
    ],
    [
      'a paragraph straight in a list',
      doc(bullets(p('a'), item(p('b')))),
      doc(p('a'), bullets(item(p('b')))),
    ],
    [
      'a quote in a code block',
      doc({ type: 'codeBlock', content: [text('a'), quote(p('b'))] }),
      doc({ type: 'codeBlock', content: [text('a')] }, quote(p('b'))),
    ],
    [
      'a list with no items, an empty quote and an empty item',
      doc(bullets(), quote(), bullets(item()), p('kept')),
      doc(p('kept')),
    ],
    ['nothing at all', doc(), doc({ type: 'paragraph' })],
    ['a document without content', { type: 'doc' }, doc({ type: 'paragraph' })],
    [
      'text carried by a node that is not text, as the page shows it',
      doc({ type: 'paragraph', text: 'carried' }, paragraph({ text: 'bare' })),
      doc(p('carried'), p('bare')),
    ],
    [
      'marks where the schema has none: on a block, and in a code block',
      doc(
        { ...p('a'), marks: [{ type: 'bold' }] },
        { type: 'codeBlock', content: [text('b', { type: 'bold' })] }
      ),
      doc(p('a'), { type: 'codeBlock', content: [text('b')] }),
    ],
    [
      'code takes no other mark, in the order they were stored',
      doc(
        paragraph(
          text('a', { type: 'bold' }, { type: 'code' }),
          text('b', { type: 'code' }, { type: 'italic' })
        )
      ),
      doc(paragraph(text('a', { type: 'code' }), text('b', { type: 'code' }))),
    ],
  ]
  for (const [name, stored, expected] of cases) {
    assert.deepEqual(clean(stored), expected, name)
    assertLoads(fullEditor, clean(stored), name)
    // and what the editor would then save is left alone
    assert.deepEqual(clean(expected), expected, name)
  }

  // not a document: the node itself, holding what it can
  assert.deepEqual(
    clean(paragraph(text('a'), quote(p('b')), text('c'))),
    paragraph(text('a'), text('b'), text('c'))
  )
  assert.deepEqual(
    clean(text('a', { type: 'bold' })),
    text('a', { type: 'bold' })
  )
  assert.equal(clean(text('')), undefined)
})

test('a stored document is cleaned before an editor loads it', () => {
  const extensions = [StarterKit, Iframe]
  const schema = getSchema(extensions)
  const clean = (content: unknown) => cleanStoredDoc(content, extensions)

  // What the editor writes loads as it is.
  const written = doc(
    { type: 'heading', attrs: { level: 2 }, content: [text('Title')] },
    paragraph(text('plain '), text('bold', { type: 'bold' }), {
      type: 'hardBreak',
      marks: [{ type: 'bold' }],
    }),
    {
      type: 'orderedList',
      attrs: { start: 3 },
      content: [{ type: 'listItem', content: [paragraph(text('three'))] }],
    },
    {
      type: 'codeBlock',
      attrs: { language: 'text/x-sql' },
      content: [text('select 1')],
    },
    { type: 'codeBlock', attrs: { language: null } },
    {
      type: 'iframe',
      attrs: { src: 'https://example.com/v', title: 'T', frameBorder: 0 },
    },
    { type: 'paragraph' }
  )
  assert.deepEqual(clean(written), written)
  assert.deepEqual(
    ProseMirrorNode.fromJSON(schema, clean(written)).toJSON(),
    ProseMirrorNode.fromJSON(schema, written).toJSON()
  )

  // A language with a space would become a second class name in the editor,
  // and an object that can't be turned into a string would fail it.
  for (const language of [
    'plain sample',
    'js\tfixed',
    { toString: 1 },
    {},
    7,
  ]) {
    assert.deepEqual(
      clean(doc({ type: 'codeBlock', attrs: { language } })),
      doc({ type: 'codeBlock' }),
      JSON.stringify(language)
    )
  }
  assert.deepEqual(
    clean(
      doc(
        {
          type: 'heading',
          attrs: { level: { toString: 1 }, onClick: 'x', style: {} },
          content: [
            text('h', { type: 'bold' }, { type: 'bold' }, { type: 'glow' }),
            { type: 'text', text: '' },
            { type: 'text' },
            { ...text('kept'), content: [paragraph(text('inner'))] },
          ],
        },
        {
          type: 'table',
          content: [paragraph(text('row one')), paragraph(text('row two'))],
        },
        { type: 'bold', content: [text('unwrapped')] },
        { type: 'orderedList', attrs: { start: { valueOf: 1 } } },
        { type: 'horizontalRule', content: [paragraph(text('gone'))] },
        null,
        'x'
      )
    ),
    doc(
      {
        type: 'heading',
        content: [text('h', { type: 'bold' }), text('kept')],
      },
      paragraph(text('row one')),
      paragraph(text('row two')),
      paragraph(text('unwrapped')),
      { type: 'horizontalRule' }
    )
  )
  // every attribute value the editor's own DOM code will see is plain
  const plainValues = (node: JSONContent): boolean =>
    Object.values(node.attrs ?? {}).every(
      (value) => value === null || typeof value !== 'object'
    ) && (node.content ?? []).every(plainValues)
  const loaded = ProseMirrorNode.fromJSON(
    schema,
    clean(
      doc({
        type: 'codeBlock',
        attrs: { language: { toString: 1 } },
        content: [text('x')],
      })
    )
  )
  assert.ok(plainValues(loaded.toJSON()))
  assert.equal(loaded.firstChild?.attrs.language, null)

  assert.equal(clean(5), undefined)
  assert.equal(clean({ type: 'table' }), undefined)

  // HTML and nothing go to the editor as they are; documents are cleaned
  assert.equal(toEditorContent('<p>hi</p>', extensions), '<p>hi</p>')
  assert.equal(toEditorContent(null, extensions), null)
  assert.deepEqual(
    toEditorContent(
      doc({ type: 'codeBlock', attrs: { language: 'a b' } }) as JSONContent,
      extensions
    ),
    doc({ type: 'codeBlock' })
  )
  assert.deepEqual(
    toEditorContent(
      [paragraph(text('a')), { type: 'table' }] as JSONContent[],
      extensions
    ),
    doc(paragraph(text('a')))
  )
  assert.deepEqual(
    toEditorContent({ type: 'table' }, extensions),
    doc({ type: 'paragraph' })
  )
})

test('the editor holds only image sources the page shows', () => {
  const { clean } = fullEditor
  const image = (src: unknown) => ({ type: 'image', attrs: { src, alt: 'a' } })
  for (const src of [
    'https://example.com/a.png',
    '/a.png',
    'chart.png',
    'data:image/png;base64,iVBORw0KGgo=',
  ])
    assert.deepEqual(clean(doc(image(src))), doc(image(src)), src)
  for (const src of [
    'cid:chart',
    'javascript:alert(1)',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:text/html,<b>x</b>',
    'blob:https://example.com/1',
    true,
  ]) {
    assert.deepEqual(
      clean(doc(image(src))),
      doc({ type: 'image', attrs: { alt: 'a' } }),
      String(src)
    )
  }
  // What the editor puts on the clipboard, and draws before its node views
  // load, goes through the same rule: also for an image pasted into it.
  for (const simple of [false, true]) {
    const { nodes } = getSchema(editorExtensions(simple))
    const drawn = (src: string) => {
      const node = nodes.image.create({ src, alt: 'a' })
      return JSON.stringify(nodes.image.spec.toDOM?.(node))
    }
    assert.ok(drawn('https://example.com/a.png').includes('example.com/a.png'))
    assert.ok(!drawn('cid:chart').includes('cid:'))
    assert.ok(!drawn('javascript:alert(1)').includes('javascript'))
  }
})

test('a document nested past the limit loads whole, flattened', () => {
  const { clean } = fullEditor
  const texts = (node: JSONContent): string[] =>
    node.type === 'text'
      ? [node.text ?? '']
      : (node.content ?? []).flatMap(texts)

  // 150 quotes in each other, a line in each
  let quotes: unknown = paragraph(text('bottom'))
  for (let i = 0; i < 150; i++) quotes = quote(paragraph(text(`q${i}`)), quotes)
  const loaded = clean(doc(paragraph(text('first')), quotes))
  assertLoads(fullEditor, loaded)
  assert.ok(loaded)
  assert.deepEqual(texts(loaded), [
    'first',
    ...Array.from({ length: 150 }, (_, i) => `q${149 - i}`),
    'bottom',
  ])
  assert.ok(depthOf(loaded) <= 100, String(depthOf(loaded)))
  // The page shows every line of what the editor would now save. As it was
  // stored, the page stopped at its own limit.
  const html = render(loaded)
  assert.ok(html.includes('first') && html.includes('bottom'))
  assert.ok(html.includes('<p>q0</p>') && html.includes('<p>q149</p>'))
  assert.ok(!render(doc(quotes)).includes('bottom'))
  // loading it again changes nothing
  assert.deepEqual(clean(loaded), loaded)

  // 80 lists in each other: two levels each
  let lists: unknown = paragraph(text('bottom'))
  for (let i = 0; i < 80; i++)
    lists = bullets(item(paragraph(text(`i${i}`)), lists))
  const list = clean(doc(lists))
  assertLoads(fullEditor, list)
  assert.ok(list)
  assert.deepEqual(texts(list), [
    ...Array.from({ length: 80 }, (_, i) => `i${79 - i}`),
    'bottom',
  ])
  assert.ok(depthOf(list) <= 100, String(depthOf(list)))
  assert.ok(render(list).includes('bottom'))

  // ordinary nesting is far below the limit and loads as it is
  let shallow: unknown = paragraph(text('bottom'))
  for (let i = 0; i < 40; i++) shallow = quote(shallow)
  assert.deepEqual(clean(doc(shallow)), doc(shallow))

  // Deeper than a call stack: read all the same, with nothing lost.
  let abyss: unknown = paragraph(text('bottom'))
  for (let i = 0; i < 100_000; i++)
    abyss = { type: 'blockquote', content: [abyss] }
  const surfaced = clean(doc(abyss, after))
  assertLoads(fullEditor, surfaced)
  assert.ok(surfaced)
  assert.deepEqual(texts(surfaced), ['bottom', 'after'])
  assert.ok(depthOf(surfaced) <= 100)
})

test('a very long document loads whole', () => {
  const { clean } = fullEditor
  // Nothing is cut for size: whatever were left out here, the next save
  // would delete. Slots that are not nodes cost nothing.
  const content: unknown[] = []
  for (let i = 0; i < 60_000; i++)
    content.push(i % 2 ? [5, 'x', null][i % 3] : paragraph(text(`line ${i}`)))
  const loaded = clean({ type: 'doc', content })
  assert.equal(loaded?.content?.length, 30_000)
  assert.deepEqual(loaded?.content?.[29_999], paragraph(text('line 59998')))
})

test('any stored document loads into the editor, with all its text', () => {
  // Documents made of everything the editor has and a few things it does not,
  // put together without regard for the schema.
  let seed = 20261121
  const random = (below: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return seed % below
  }
  const pick = <T,>(values: readonly T[]) => values[random(values.length)]

  for (const editor of editors) {
    const { name, schema, clean } = editor
    const nodeTypes = Object.keys(schema.nodes)
    const leaves = new Set(
      nodeTypes.filter((type) => schema.nodes[type].isLeaf && type !== 'text')
    )
    const typeNames = [...nodeTypes, ...nodeTypes, 'table', 'bold', undefined]
    const markNames = [...Object.keys(schema.marks), 'glow']
    let made = 0

    const someMarks = () =>
      random(3) === 0
        ? Array.from({ length: 1 + random(3) }, () => ({
            type: pick(markNames),
            attrs: random(2) ? { href: 'https://example.com/' } : undefined,
          }))
        : undefined
    const make = (depth: number): unknown => {
      if (random(12) === 0) return pick([5, 'x', null, true, [], {}])
      const type = pick(typeNames)
      const node: Record<string, unknown> = {}
      if (type !== undefined) node.type = type
      if (type === 'text' || type === undefined || random(8) === 0)
        node.text = random(10) === 0 ? '' : `t${made++}`
      const marks = someMarks()
      if (marks) node.marks = marks
      if (random(3) === 0)
        node.attrs = { src: 'https://example.com/a.png', level: 2, x: {} }
      if (depth < 7 && random(4) !== 0)
        node.content = Array.from({ length: random(4) }, () => make(depth + 1))
      return node
    }

    // Keep text and known leaves in order, even inside unknown nodes.
    const atomsOf = (stored: unknown): string[] => {
      if (typeof stored !== 'object' || !stored || Array.isArray(stored))
        return []
      const node = stored as JSONContent
      const type =
        node.type ?? (typeof node.text === 'string' ? 'text' : undefined)
      if (type === 'text') return node.text ? [node.text] : []
      if (type && leaves.has(type)) return [`<${type}>`]
      const held = Array.isArray(node.content)
        ? node.content
        : typeof node.text === 'string'
        ? [{ type: 'text', text: node.text }]
        : []
      return held.flatMap(atomsOf)
    }
    const atomsIn = (node: JSONContent): string[] =>
      node.type === 'text'
        ? [node.text ?? '']
        : leaves.has(node.type ?? '')
        ? [`<${node.type}>`]
        : (node.content ?? []).flatMap(atomsIn)

    for (let i = 0; i < 400; i++) {
      const stored = {
        type: 'doc',
        content: Array.from({ length: 1 + random(5) }, () => make(1)),
      }
      const label = `${name} #${i}: ${JSON.stringify(stored).slice(0, 400)}`
      const loaded = clean(stored)
      assertLoads(editor, loaded, label)
      assert.ok(loaded, label)
      assert.deepEqual(atomsIn(loaded), atomsOf(stored), label)
      // what the editor would save loads as it is
      assert.deepEqual(clean(loaded), loaded, label)
      // and the page renders it without failing
      render(loaded)
    }
  }
})

test('JSONEmpty reads any stored value without failing', () => {
  assert.equal(JSONEmpty(''), true)
  assert.equal(JSONEmpty('  '), true)
  assert.equal(JSONEmpty('text'), false)
  assert.equal(JSONEmpty(doc() as JSONContent), true)
  assert.equal(JSONEmpty(doc({ type: 'paragraph' }) as JSONContent), true)
  assert.equal(JSONEmpty(doc(paragraph(text('x'))) as JSONContent), false)
  assert.equal(JSONEmpty(doc(nodeSamples.image) as JSONContent), false)
  for (const odd of [
    5,
    true,
    [],
    {},
    { content: 'x' },
    { content: { length: 1 } },
    { content: [null, 5, 'x'] },
  ]) {
    assert.equal(JSONEmpty(odd as unknown as JSONContent), true)
  }
})
