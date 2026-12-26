import {
  Editor,
  Content,
  JSONContent,
  Extensions,
  getExtensionField,
  AnyExtension,
  GlobalAttributes,
  getSchema,
} from '@tiptap/react'
import type { Editor as CoreEditor } from '@tiptap/core'
import { isEmpty, isPlainObject, omitBy } from 'lodash'
import { createElement, Fragment, ReactNode } from 'react'

export function insertContent(editor: Editor | null, ...contents: Content[]) {
  if (!editor) {
    return
  }

  let e = editor.chain()
  for (const content of contents) {
    e = e.createParagraphNear().insertContent(content)
  }
  // If you're getting an "undefined" error here, make sure the editor has a unique key
  e.run()
}

/**
 * Turns a URL at the very end of the text into a link before it is sent. The
 * editor links a URL once a space follows it, so this adds a space and takes
 * it away again. At the character limit the editor refuses the space, and
 * then the last character is the writer's own.
 */
export function linkifyEnd(editor: CoreEditor) {
  editor.commands.focus('end')
  if (!editor.state.selection.empty) return
  const docBefore = editor.state.doc
  editor.commands.insertContent(' ')
  if (editor.state.doc === docBefore) return
  const endPos = editor.state.selection.from
  editor.commands.deleteRange({ from: endPos - 1, to: endPos })
}

// stricter version of DOMOutputSpec from prosemirror-model  TODO: attrs is optional
type ProsemirrorDOM =
  | 0
  | string
  | [tag: string, attrs: Record<string, unknown>, ...content: ProsemirrorDOM[]]

/** What a stored document may hand to an element or a component: plain data. */
export type StoredAttrValue = string | number | boolean | null
export type StoredAttrs = Record<string, StoredAttrValue>

// Props React treats specially, attributes that carry markup or a form target,
// and every `on…` name (event handlers, in either case). Nothing in a stored
// document is ever rendered under these names.
const REACT_ONLY_NAMES = new Set([
  'dangerouslysetinnerhtml',
  'innerhtml',
  'children',
  'ref',
  'key',
  'is',
  'srcdoc',
  'action',
  'formaction',
])
const isReactOnlyName = (name: string) => {
  const lower = name.toLowerCase()
  return lower.startsWith('on') || REACT_ONLY_NAMES.has(lower)
}

// Extensions choose their own classes and styles. A stored document doesn't.
const PRESENTATION_NAMES = new Set(['style', 'class', 'classname'])

const isStoredAttrValue = (value: unknown): value is StoredAttrValue =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value))

/**
 * Attributes of a stored node or mark, as data: plain values only, and never
 * under a name that React or the browser would act on.
 * Pass `allowed` to also keep only the names the node or mark type declares.
 */
export const pickStoredAttrs = (
  attrs: unknown,
  allowed?: ReadonlySet<string>
): StoredAttrs => {
  const picked: StoredAttrs = {}
  if (!isPlainObject(attrs)) return picked
  for (const [name, value] of Object.entries(attrs as object)) {
    if (allowed && !allowed.has(name)) continue
    if (isReactOnlyName(name) || PRESENTATION_NAMES.has(name.toLowerCase()))
      continue
    if (isStoredAttrValue(value)) picked[name] = value
  }
  return picked
}

// ---------------------------------------------------------------------------
// URLs in stored documents. A link is used exactly as stored or not at all:
// nothing here turns one URL into another.

// Browsers drop a tab or newline anywhere in a URL, and spaces and control
// characters around it, before they read it. This is the URL they read. For
// an ordinary URL it is the URL itself.
const tidyUrl = (url: string) => {
  const joined = url.replace(/[\t\n\r]/g, '')
  let start = 0
  let end = joined.length
  while (start < end && joined.charCodeAt(start) <= 0x20) start++
  while (end > start && joined.charCodeAt(end - 1) <= 0x20) end--
  return joined.slice(start, end)
}

const parsesAsUrl = (value: string) => {
  try {
    return Boolean(new URL(value))
  } catch {
    return false
  }
}

/**
 * An absolute http(s) URL, as stored, or undefined for anything else.
 * It has to say what it is: `http://` or `https://` at its very start. Where
 * `https:example.com`, `//example.com` or ` https://…` lead depends on the
 * page they are read from, so they are not links.
 */
export const toHttpUrl = (value: unknown): string | undefined =>
  typeof value === 'string' && /^https?:\/\//i.test(value) && parsesAsUrl(value)
    ? value
    : undefined

/**
 * True for a path on this site (`/alice/some-market`). False for `//host` and
 * `/\host`, which browsers read as another site, also when a tab or newline
 * (which browsers skip) hides the second slash.
 */
export const isSitePath = (value: unknown): value is string =>
  typeof value === 'string' && /^\/(?![/\\])[^\t\n\r]*$/.test(value)

const isAnchor = (value: unknown): value is string =>
  typeof value === 'string' && /^#[^\t\n\r]*$/.test(value)

/** An http(s) URL or a path on this site, as stored. Undefined otherwise. */
export const toPageUrl = (value: unknown): string | undefined =>
  isSitePath(value) ? value : toHttpUrl(value)

/**
 * Where a stored link may point: an http(s) URL, a path on this site or an
 * anchor on the page. Returns the href to use, or undefined for anything else.
 */
export const toLinkHref = (value: unknown): string | undefined =>
  isAnchor(value) ? value : toPageUrl(value)

const isBitmapDataUrl = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^data:image\/(png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]*$/i.test(value)

/**
 * What a stored image may load: anything the browser fetches over http(s)
 * from this page (a full URL, `//host/…`, a path, a relative name) or an
 * inline bitmap. Returns the src to use, or undefined for the rest (cid:,
 * javascript:, data:text/html, …).
 *
 * Only for images drawn with loading="lazy". React keeps a server-side table
 * of the other images keyed by src, and a src of `hasOwnProperty` breaks it:
 * those take toPageUrl.
 */
export const toImageSrc = (value: unknown): string | undefined => {
  // an attribute pasted as "123" is stored as the number
  const src = typeof value === 'number' ? String(value) : value
  if (typeof src !== 'string') return undefined
  if (isBitmapDataUrl(src)) return src
  const tidied = tidyUrl(src)
  if (!tidied) return undefined
  try {
    const { protocol } = new URL(tidied, 'https://placeholder.invalid')
    return protocol === 'https:' || protocol === 'http:' ? tidied : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Which attributes a stored node or mark may carry.

// Attributes today's extension does not declare but stored documents carry,
// so they keep rendering the way they always have. Older versions of the
// editor wrote frameborder, height and allowfullscreen on embeds, and embeds
// written through the API carry width and allow.
const LEGACY_ATTRS: Record<string, string[]> = {
  iframe: [
    'frameborder',
    'height',
    'allowfullscreen',
    'allowFullScreen',
    'width',
    'allow',
  ],
}

/** The value to render for an attribute, or undefined to leave it out. */
type AttrRule = (value: StoredAttrValue) => StoredAttrValue | undefined

// One class token: it becomes `language-…` on <code>. `c++`, `text/x-sql` and
// `λ` are fine. Whitespace would add class names, so it is not.
const isClassToken = (value: string) =>
  value.length > 0 &&
  !/\s/.test(value) &&
  ![...value].some((char) => char < ' ' || char === '\u007f')

// What an embed may be granted through `allow`: playing media. Nothing about
// the viewer's camera, microphone, location or clipboard.
const MEDIA_FEATURES = [
  'fullscreen',
  'picture-in-picture',
  'encrypted-media',
  'autoplay',
]
const OPEN_ALLOWLIST = ['*', "'src'", "'self'"]
const NOBODY = "'none'"
const NO_MEDIA = MEDIA_FEATURES.map((feature) => `${feature} ${NOBODY}`).join(
  '; '
)

// Media features keep readable allowlists. For other features, omit a bare
// grant and deny an explicit list: omission could enable the browser default.
// A value too long to read may hold a restriction, so it grants nothing.
const toEmbedPermissions: AttrRule = (value) => {
  if (typeof value !== 'string') return undefined
  if (value.length > 2000) return NO_MEDIA
  const directives = new Map<string, string>()
  for (const directive of value.split(';')) {
    const [feature, ...allowlist] = directive.trim().toLowerCase().split(/\s+/)
    if (!/^[a-z][a-z0-9-]*$/.test(feature) || directives.has(feature)) continue
    const origins = allowlist.map((token) =>
      OPEN_ALLOWLIST.includes(token) ? token : toHttpOrigin(token)
    )
    if (
      MEDIA_FEATURES.includes(feature) &&
      !allowlist.includes(NOBODY) &&
      !origins.includes(undefined)
    ) {
      directives.set(feature, [feature, ...origins].join(' '))
    } else if (allowlist.length > 0) {
      directives.set(feature, `${feature} ${NOBODY}`)
    }
  }
  return directives.size ? [...directives.values()].join('; ') : undefined
}
const toHttpOrigin = (token: string) => {
  const url = toHttpUrl(token)
  return url ? new URL(url).origin : undefined
}

const toDimension: AttrRule = (value) =>
  (typeof value === 'number' && value >= 0 && value <= 99_999) ||
  (typeof value === 'string' && /^\d{1,5}(px|%)?$/.test(value))
    ? value
    : undefined

// Declared attributes that end up somewhere stricter than text.
const ATTR_RULES = new Map<string, Record<string, AttrRule>>([
  [
    'codeBlock',
    {
      language: (value) =>
        value === null || (typeof value === 'string' && isClassToken(value))
          ? value
          : undefined,
    },
  ],
  ['iframe', { width: toDimension, allow: toEmbedPermissions }],
  // the page and the editor (its DOM, and what it copies out) hold the same
  // image sources
  ['image', { src: toImageSrc }],
])

const applyAttrRules = (type: string, attrs: StoredAttrs): StoredAttrs => {
  const rules = ATTR_RULES.get(type)
  if (!rules) return attrs
  const kept: StoredAttrs = {}
  for (const [name, value] of Object.entries(attrs)) {
    const rule = Object.prototype.hasOwnProperty.call(rules, name)
      ? rules[name]
      : undefined
    const result = rule ? rule(value) : value
    if (result !== undefined) kept[name] = result
  }
  return kept
}

export function getField(extension: AnyExtension, field: string) {
  const { name, options, storage } = extension
  return getExtensionField(extension, field, { name, options, storage })
}

// A setting an extension gives as a value or as a function of its options.
const readField = (extension: AnyExtension, field: string): unknown => {
  const value = getField(extension, field)
  return typeof value === 'function' ? value() : value
}

/** The attribute names each node and mark type declares, keyed by type name. */
const getDeclaredAttrNames = (extensions: Extensions) => {
  const declared = new Map<string, Set<string>>()
  const declare = (type: string, names: string[]) => {
    const known = declared.get(type) ?? new Set<string>()
    names.forEach((name) => known.add(name))
    declared.set(type, known)
  }
  extensions.forEach((extension) => {
    const globals: GlobalAttributes =
      getField(extension, 'addGlobalAttributes')?.() ?? []
    globals.forEach(({ types, attributes }) =>
      types.forEach((type) => declare(type, Object.keys(attributes)))
    )
    if (extension.type !== 'extension') {
      declare(
        extension.name,
        Object.keys(getField(extension, 'addAttributes')?.() ?? {})
      )
    }
  })
  Object.entries(LEGACY_ATTRS).forEach(([type, names]) => declare(type, names))
  return declared
}

type NodeShape = {
  /** Has no content of its own (text, images, mentions, embeds, breaks). */
  leaf: boolean
  /** Sits inside a line of text. */
  inline: boolean
  /** Holds a line of text (paragraphs, headings, code blocks). */
  inlineContent: boolean
}
type StoredMark = { extension: AnyExtension; attrs: StoredAttrs }

/**
 * What a set of extensions allows in a stored document: known node and mark
 * types (a mark name is not a node name), the attributes each declares, and
 * plain values for them. Shared by the page renderer and the editor loader.
 */
const getContentRules = (extensions: Extensions) => {
  const all = extensions.flatMap((e) => getField(e, 'addExtensions')?.() ?? e)
  const byName = new Map(all.map((e): [string, AnyExtension] => [e.name, e]))
  const declaredAttrNames = getDeclaredAttrNames(all)
  const shapes = new Map<string, NodeShape>()

  const getExtension = (type: unknown, kind: 'node' | 'mark') => {
    const extension = typeof type === 'string' ? byName.get(type) : undefined
    return extension?.type === kind ? extension : undefined
  }

  const getAttrs = (extension: AnyExtension, attrs: unknown) =>
    applyAttrRules(
      extension.name,
      pickStoredAttrs(attrs, declaredAttrNames.get(extension.name))
    )

  // Known marks in their stored order, one of each type, as in the editor.
  const getMarks = (marks: unknown): StoredMark[] => {
    if (!Array.isArray(marks)) return []
    const byType = new Map<string, StoredMark>()
    for (const mark of marks) {
      const extension = isPlainObject(mark)
        ? getExtension(mark.type, 'mark')
        : undefined
      if (!extension || byType.has(extension.name)) continue
      byType.set(extension.name, {
        extension,
        attrs: getAttrs(extension, mark.attrs),
      })
    }
    return [...byType.values()]
  }

  const getShape = (extension: AnyExtension): NodeShape => {
    const known = shapes.get(extension.name)
    if (known) return known
    const content = readField(extension, 'content')
    const group = readField(extension, 'group')
    const shape = {
      leaf: typeof content !== 'string' || content.trim() === '',
      inline:
        extension.name === 'text' ||
        readField(extension, 'inline') === true ||
        (typeof group === 'string' && group.split(/\s+/).includes('inline')),
      inlineContent:
        typeof content === 'string' && /^\s*(inline|text)/.test(content),
    }
    shapes.set(extension.name, shape)
    return shape
  }

  return { getExtension, getAttrs, getMarks, getShape }
}

// Far deeper and larger than anything the editor writes. They stop a crafted
// document from exhausting the stack or the renderer.
const MAX_RENDER_DEPTH = 100
const MAX_RENDER_NODES = 20_000

// Elements only get what an extension's renderHTML asked for, minus anything
// React would act on. Extensions may style with an object, as in JSX.
const toElementProps = (attrs: Record<string, unknown>) =>
  omitBy(
    attrs,
    (value, name) =>
      isReactOnlyName(name) ||
      (name.toLowerCase() === 'style' && !isPlainObject(value))
  )

const pmdToJSX = (dom: ProsemirrorDOM, children: ReactNode): ReactNode => {
  if (Array.isArray(dom)) {
    const [tag, attrs, ...content] = dom
    const { class: className, ...rest } = attrs

    return createElement(
      tag,
      { className, ...toElementProps(rest) },
      ...content.map((c) => pmdToJSX(c, children))
    )
  } else if (dom === 0) {
    return children
  } else {
    return dom
  }
}

// A start tag that makes the browser close an open <p> (or heading) first.
// Rendering one inside a paragraph gives the browser a different tree from
// the one React rendered.
const CLOSES_PARAGRAPH = new Set(
  (
    'address article aside blockquote center details dialog dir div dl dd dt ' +
    'fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup ' +
    'hr li listing main menu nav ol p plaintext pre search section summary ' +
    'table ul xmp'
  ).split(' ')
)
// Nodes drawn by a component (renderReact) are blocks unless the node is
// inline. An image is the exception: a block node that is fine in a paragraph.
const PHRASING_COMPONENTS = new Set(['image'])

type RenderContext = {
  /** Inside a paragraph, heading or code block: nothing block-level. */
  phrasingOnly: boolean
  /** Tag of the nearest element drawn around this node. */
  parentTag?: string
}

/**
 * Generate jsx from the json content without an Editor.
 * If you want to render an actual text editor you should probably use Editor instead. This is for ssr.
 *
 * We can't use prosemirror node views (this is what tiptap `generateHTML` does) because it uses document which is on the client.
 *
 * The content is stored user input and there is no schema here to check it,
 * so this renders only what the extensions declare: known node and mark
 * types, their declared attributes, plain values. Everything else is skipped,
 * and so is anything that would not survive as HTML (a block inside a
 * paragraph, a list item straight inside a list item).
 */
export const generateReact = (doc: JSONContent, extensions: Extensions) => {
  const rules = getContentRules(extensions)
  let nodesLeft = MAX_RENDER_NODES

  // Marks go around text only, first mark outermost. Each one is another
  // element, so they count against the depth that is left.
  const renderText = (text: string, marks: unknown, depth: number) =>
    rules
      .getMarks(marks)
      .slice(0, Math.max(MAX_RENDER_DEPTH - depth, 0))
      .reduceRight<ReactNode>((children, { extension, attrs }) => {
        const renderReact = getField(extension, 'renderReact')
        if (renderReact) return renderReact(attrs, children)
        const renderHTML = getField(extension, 'renderHTML')
        return pmdToJSX(renderHTML?.({ HTMLAttributes: attrs }) ?? 0, children)
      }, text)

  // The children as one array, each with a key. However many siblings there
  // are, they are never spread into the arguments of a call.
  const renderChildren = (
    content: unknown[],
    depth: number,
    context: RenderContext
  ) => {
    const children: ReactNode[] = []
    for (let i = 0; i < content.length && nodesLeft > 0; i++) {
      const child = renderNode(content[i], depth + 1, context)
      if (child !== null)
        children.push(createElement(Fragment, { key: i }, child))
    }
    return children
  }

  const renderNode = (
    content: unknown,
    depth: number,
    context: RenderContext
  ): ReactNode => {
    // Every slot that is looked at counts, whatever it holds.
    if (nodesLeft-- <= 0) return null
    if (!isPlainObject(content) || depth > MAX_RENDER_DEPTH) return null
    const node = content as JSONContent
    const text = typeof node.text === 'string' ? node.text : undefined
    if (!node.type) {
      return text
    }
    const extension = rules.getExtension(node.type, 'node')
    if (!extension) {
      return ''
      // throw new Error(`No extension for type "${content.type}" exists.`)
    }
    // A text node is its text and its marks, whatever else it carries.
    if (extension.name === 'text') {
      return text === undefined ? null : renderText(text, node.marks, depth)
    }

    const shape = rules.getShape(extension)
    const attrs = rules.getAttrs(extension, node.attrs)

    const renderReact = getField(extension, 'renderReact')
    if (renderReact) {
      const phrasing = shape.inline || PHRASING_COMPONENTS.has(extension.name)
      return context.phrasingOnly && !phrasing ? null : renderReact(attrs)
    }

    // A type that draws nothing of its own is what it holds. That is the
    // document, also one stored inside another: its paragraphs render in place.
    const renderHTML = getField(extension, 'renderHTML')
    const dom: ProsemirrorDOM =
      renderHTML?.({ node: { attrs }, HTMLAttributes: attrs }) ?? 0
    const tag = Array.isArray(dom) ? String(dom[0]).toLowerCase() : undefined
    if (tag && context.phrasingOnly && CLOSES_PARAGRAPH.has(tag)) return null
    // The browser ends an open <li> when the next one starts.
    if (tag === 'li' && context.parentTag === 'li') return null

    const children = shape.leaf
      ? undefined
      : Array.isArray(node.content)
      ? renderChildren(node.content, depth, {
          phrasingOnly: context.phrasingOnly || shape.inlineContent,
          parentTag: tag ?? context.parentTag,
        })
      : text
    return pmdToJSX(dom, children)
  }

  return renderNode(doc, 0, { phrasingOnly: false })
}

// ---------------------------------------------------------------------------
// Loading a stored document into an editor.

type Schema = Editor['schema']
type NodeType = Schema['nodes'][string]
type ContentMatch = NodeType['contentMatch']
type StoredMarkSet = ReturnType<
  ReturnType<Schema['marks'][string]['create']>['addToSet']
>

// How deep a stored quote or list may sit and still open in the editor: far
// deeper than anything the editor writes. One that sits deeper is not opened,
// and what it holds stays, one level up. A paragraph gets a little further.
// The room left under MAX_RENDER_DEPTH is for the wrapper, the paragraph and
// the text that may still follow, so the page shows all of what is saved.
const MAX_EDITOR_NESTING = MAX_RENDER_DEPTH - 10
const MAX_EDITOR_TEXTBLOCK_NESTING = MAX_RENDER_DEPTH - 5

/** The children of a stored node, and how far they have been read. */
type Reading = { nodes: unknown[]; next: number }
/** A node being built. It is open until what it holds has been read. */
type Building = {
  type: NodeType
  node: JSONContent
  content: JSONContent[]
  /** What the schema allows next inside it. */
  match: ContentMatch
  /** The children that were being read when it was opened. */
  opener: Reading
}

/**
 * A copy of a stored document that an editor with these extensions can load
 * and save again without losing anything it can show.
 *
 * What a node is: known node and mark types, declared attributes, plain
 * values. The editor's own schema keeps declared attributes as they come, so
 * a value with spaces or a nested object would otherwise reach its DOM.
 *
 * Where a node is: only where the schema allows it. The editor does not check
 * that when it loads JSON, and a node in the wrong place fails it: a document
 * inside a document cannot be drawn at all, and typing into a paragraph that
 * holds another paragraph throws. So a node that does not fit is moved, never
 * dropped: wrapped (text in a paragraph, a list item in a list), or put after
 * the node it was in. A document below the root, and a quote or list nested
 * past the limit, give what they hold to the node around them.
 *
 * It walks the document with its own stack, so a document nested ten
 * thousand deep is read like any other. (The editor reads JSON by calling
 * itself for each level: left alone, it runs out of stack on such a document
 * and comes up empty.) Nothing is cut for size or depth: whatever this
 * leaves out would be deleted by the next save.
 *
 * editor-mount.test.ts tries all of this in a real editor view.
 */
export const cleanStoredDoc = (
  doc: unknown,
  extensions: Extensions,
  schema: Schema = getSchema(extensions)
): JSONContent | undefined => {
  const rules = getContentRules(extensions)
  const nothing = schema.topNodeType.create().content

  const typeOf = (node: JSONContent) => {
    // A node with text and no type is text, as it is on the page.
    const name =
      node.type ?? (typeof node.text === 'string' ? 'text' : undefined)
    const extension = rules.getExtension(name, 'node')
    const type = extension ? schema.nodes[extension.name] : undefined
    return extension && type ? { extension, type } : undefined
  }

  // The marks a node keeps where it ends up: known ones, one of each type,
  // only those its parent allows, and never two that rule each other out.
  const withMarks = (node: JSONContent, marks: unknown, parent?: NodeType) => {
    const stored = rules.getMarks(marks)
    if (!stored.length) return node
    const attrsOf = new Map(
      stored.map((mark): [string, StoredAttrs] => [
        mark.extension.name,
        mark.attrs,
      ])
    )
    let kept: StoredMarkSet = []
    for (const { extension, attrs } of stored) {
      const type = schema.marks[extension.name]
      if (!type || (parent && !parent.allowsMarkType(type))) continue
      kept = type.create(attrs).addToSet(kept)
    }
    if (!kept.length) return node
    return {
      ...node,
      marks: kept.map((mark) => {
        const attrs = attrsOf.get(mark.type.name)
        return isEmpty(attrs)
          ? { type: mark.type.name }
          : { type: mark.type.name, attrs }
      }),
    }
  }

  const toNode = (extension: AnyExtension, node: JSONContent): JSONContent => {
    const attrs = rules.getAttrs(extension, node.attrs)
    return isEmpty(attrs)
      ? { type: extension.name }
      : { type: extension.name, attrs }
  }

  // What a stored node holds. One that carries text instead shows that text
  // on the page, so it is kept here too.
  const childrenOf = (node: JSONContent): unknown[] =>
    Array.isArray(node.content)
      ? node.content
      : typeof node.text === 'string'
      ? [{ type: 'text', text: node.text }]
      : []

  const root = isPlainObject(doc) ? (doc as JSONContent) : undefined
  const rootKind = root && typeOf(root)
  if (!root || !rootKind) return undefined
  if (rootKind.type.isText) {
    // ProseMirror refuses an empty text node.
    return typeof root.text === 'string' && root.text
      ? withMarks({ type: 'text', text: root.text }, root.marks)
      : undefined
  }
  const rootNode = withMarks(toNode(rootKind.extension, root), root.marks)
  if (rootKind.type.isLeaf) return rootNode

  let cleaned: JSONContent | undefined
  const open: Building[] = []
  const reading: Reading[] = []

  // A node that needs something it does not have, and holds nothing: a list
  // with no items, an empty quote. There is nothing in it to keep.
  const isHollow = (building: Building) =>
    !building.match.validEnd && !building.content.length

  // Closes the innermost open node and puts it in the one around it.
  const finish = () => {
    const done = open.pop()
    if (!done) return
    const parent = open[open.length - 1]
    if (parent && isHollow(done)) return
    if (!done.match.validEnd) {
      // The least the schema asks for: an empty paragraph, usually.
      done.match
        .fillBefore(nothing, true)
        ?.forEach((node) => done.content.push(node.toJSON()))
    }
    if (done.content.length) done.node.content = done.content
    if (!parent) {
      cleaned = done.node
      return
    }
    parent.content.push(done.node)
    parent.match = parent.match.matchType(done.type) ?? parent.match
  }

  // Makes the innermost open node one that takes a child of this type. Of the
  // open nodes, it goes into the one that needs the least wrapping around it
  // (text in a paragraph, a list item in a list), the innermost when two need
  // the same. The nodes inside that one are closed. This is how ProseMirror
  // places a node when it parses HTML. False when nothing open can take it.
  const place = (type: NodeType, opener: Reading) => {
    let target = -1
    let fewest = Infinity
    // Whether the open node above the one looked at stays when it is closed.
    let childStays = false
    for (let depth = open.length - 1; depth >= 0; depth--) {
      const building = open[depth]
      const child = open[depth + 1]
      const match =
        child && childStays
          ? building.match.matchType(child.type)
          : building.match
      const wrappers = match?.findWrapping(type)
      if (wrappers && wrappers.length < fewest) {
        target = depth
        fewest = wrappers.length
        if (!fewest) break
      }
      childStays = childStays || !isHollow(building)
    }
    if (target < 0) return false
    while (open.length > target + 1) finish()

    const wrappers = open[target].match.findWrapping(type)
    if (!wrappers) return false
    for (const wrapper of wrappers) {
      open.push({
        type: wrapper,
        node: { type: wrapper.name },
        content: [],
        match: wrapper.contentMatch,
        opener,
      })
    }
    return true
  }

  const add = (
    type: NodeType,
    node: JSONContent,
    marks: unknown,
    opener: Reading
  ) => {
    if (!place(type, opener)) return
    const top = open[open.length - 1]
    top.content.push(withMarks(node, marks, top.type))
    top.match = top.match.matchType(type) ?? top.match
  }

  const rootReading: Reading = { nodes: childrenOf(root), next: 0 }
  open.push({
    type: rootKind.type,
    node: rootNode,
    content: [],
    match: rootKind.type.contentMatch,
    opener: rootReading,
  })
  reading.push(rootReading)

  while (reading.length) {
    const current = reading[reading.length - 1]
    if (current.next >= current.nodes.length) {
      // These children are read: close what was opened for them.
      reading.pop()
      const from = open.findIndex((building) => building.opener === current)
      while (from >= 0 && open.length > from) finish()
      continue
    }
    const stored = current.nodes[current.next++]
    if (!isPlainObject(stored)) continue
    const node = stored as JSONContent
    const kind = typeOf(node)
    if (!kind) {
      // Fit an unknown wrapper's children where the wrapper was stored.
      const children = childrenOf(node)
      if (children.length) reading.push({ nodes: children, next: 0 })
      continue
    }
    const { type, extension } = kind

    if (type.isText) {
      if (typeof node.text === 'string' && node.text)
        add(type, { type: 'text', text: node.text }, node.marks, current)
      continue
    }
    if (type.isLeaf) {
      add(type, toNode(extension, node), node.marks, current)
      continue
    }

    const inside: Reading = { nodes: childrenOf(node), next: 0 }
    const limit = type.inlineContent
      ? MAX_EDITOR_TEXTBLOCK_NESTING
      : MAX_EDITOR_NESTING
    // Not opened: a document that is not the root, a node past the limit and
    // one that fits nowhere. What it holds is read all the same, and goes
    // where the node would have.
    if (
      type !== schema.topNodeType &&
      open.length < limit &&
      place(type, current)
    ) {
      const parent = open[open.length - 1]
      open.push({
        type,
        node: withMarks(toNode(extension, node), node.marks, parent.type),
        content: [],
        match: type.contentMatch,
        opener: inside,
      })
    }
    reading.push(inside)
  }
  return cleaned
}

/** Whether stored content holds a node of this type, at any depth. */
export const hasNodeType = (stored: unknown, type: string) => {
  const unread = [stored]
  while (unread.length) {
    const node = unread.pop()
    if (Array.isArray(node)) {
      for (const child of node) unread.push(child)
    } else if (isPlainObject(node)) {
      const { type: nodeType, content } = node as JSONContent
      if (nodeType === type) return true
      unread.push(content)
    }
  }
  return false
}

/**
 * Content to hand to an editor. A stored document (JSON) is cleaned first.
 * HTML goes through the editor's own parser, which already keeps to the schema.
 *
 * The editor holds one document. Stored content that is a list of nodes, or a
 * single node that is not a document (a bare paragraph), is put inside one
 * before it is fitted. The editor cannot start from a list, and a paragraph
 * fitted on its own has nowhere to put an image it may not hold.
 */
export const toEditorContent = (
  content: Content,
  extensions: Extensions,
  schema?: Schema
): Content => {
  if (typeof content === 'string' || content === null || content === undefined)
    return content
  const known = schema ?? getSchema(extensions)
  const top = known.topNodeType.name
  const stored =
    !Array.isArray(content) && content.type === top
      ? content
      : { type: top, content: Array.isArray(content) ? content : [content] }
  return cleanStoredDoc(stored, extensions, known) ?? ''
}

/** Replace what an editor holds with a stored document, cleaned as above. */
export const setStoredContent = (editor: Editor, content: Content) =>
  editor.commands.setContent(
    toEditorContent(content, editor.extensionManager.extensions, editor.schema)
  )
