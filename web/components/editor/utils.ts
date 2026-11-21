import {
  Editor,
  Content,
  JSONContent,
  Extensions,
  getExtensionField,
  AnyExtension,
  GlobalAttributes,
} from '@tiptap/react'
import { compact, isEmpty, isPlainObject, omitBy } from 'lodash'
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
// URLs in stored documents. One reading of each, the same one the browser has.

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

/** An absolute http(s) URL to use, or undefined for anything else. */
export const toHttpUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    // As stored when it plainly is an http(s) URL, so existing links render
    // unchanged. Otherwise as the browser would read it.
    return tidyUrl(value) === value && /^https?:\/\//i.test(value)
      ? value
      : url.href
  } catch {
    return undefined
  }
}

/**
 * True for a path on this site (`/alice/some-market`). False for `//host` and
 * `/\host`, which browsers read as another site, also when a tab or newline
 * (which browsers skip) hides the second slash.
 */
export const isSitePath = (value: unknown): value is string =>
  typeof value === 'string' && /^\/(?![/\\])[^\t\n\r]*$/.test(value)

const isAnchor = (value: unknown): value is string =>
  typeof value === 'string' && /^#[^\t\n\r]*$/.test(value)

/**
 * Where a stored link may point: an http(s) URL, a path on this site or an
 * anchor on the page. Returns the href to use, or undefined for anything else.
 */
export const toLinkHref = (value: unknown): string | undefined =>
  isSitePath(value) || isAnchor(value) ? value : toHttpUrl(value)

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
 * those take toHttpUrl.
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

// The `allow` to render for a stored one. A media feature keeps what the
// document gave it. A grant of anything else is left out. A restriction is
// always kept, or made tighter when its list of origins can't be read:
// dropping one would hand the frame more than the document did.
const toEmbedPermissions: AttrRule = (value) => {
  if (typeof value !== 'string' || value.length > 2000) return undefined
  const directives = new Map<string, string>()
  for (const directive of value.split(';')) {
    const [feature, ...allowlist] = directive.trim().toLowerCase().split(/\s+/)
    if (!/^[a-z][a-z0-9-]*$/.test(feature) || directives.has(feature)) continue
    const origins = allowlist.map((token) =>
      OPEN_ALLOWLIST.includes(token) ? token : toHttpOrigin(token)
    )
    if (allowlist.includes(NOBODY) || origins.includes(undefined)) {
      directives.set(feature, `${feature} ${NOBODY}`)
    } else if (MEDIA_FEATURES.includes(feature)) {
      directives.set(feature, [feature, ...origins].join(' '))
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
      children.push(
        createElement(
          Fragment,
          { key: i },
          renderNode(content[i], depth + 1, context)
        )
      )
    }
    return children
  }

  const renderNode = (
    content: unknown,
    depth: number,
    context: RenderContext
  ): ReactNode => {
    if (!isPlainObject(content) || depth > MAX_RENDER_DEPTH) return null
    if (nodesLeft-- <= 0) return null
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

/**
 * A copy of a stored document that an editor with these extensions can load:
 * known node and mark types, declared attributes, plain values, nothing empty
 * or nested past the limit. The editor's own schema keeps declared attributes
 * as they come, so a value with spaces or a nested object would otherwise
 * reach the editor's DOM.
 */
export const cleanStoredDoc = (
  doc: unknown,
  extensions: Extensions
): JSONContent | undefined => {
  const rules = getContentRules(extensions)
  let nodesLeft = MAX_RENDER_NODES

  const cleanNode = (
    content: unknown,
    depth: number
  ): JSONContent | undefined => {
    if (!isPlainObject(content) || depth > MAX_RENDER_DEPTH) return undefined
    if (nodesLeft-- <= 0) return undefined
    const node = content as JSONContent
    const extension = rules.getExtension(node.type, 'node')
    if (!extension) return undefined

    const marks = rules
      .getMarks(node.marks)
      .map((mark) =>
        isEmpty(mark.attrs)
          ? { type: mark.extension.name }
          : { type: mark.extension.name, attrs: mark.attrs }
      )
    if (extension.name === 'text') {
      // ProseMirror refuses an empty text node.
      if (typeof node.text !== 'string' || !node.text) return undefined
      return marks.length
        ? { type: 'text', text: node.text, marks }
        : { type: 'text', text: node.text }
    }

    const cleaned: JSONContent = { type: extension.name }
    const attrs = rules.getAttrs(extension, node.attrs)
    if (!isEmpty(attrs)) cleaned.attrs = attrs
    if (!rules.getShape(extension).leaf && Array.isArray(node.content)) {
      cleaned.content = compact(
        node.content.map((child) => cleanNode(child, depth + 1))
      )
    }
    if (marks.length) cleaned.marks = marks
    return cleaned
  }

  return cleanNode(doc, 0)
}

/**
 * Content to hand to an editor. A stored document (JSON) is cleaned first.
 * HTML goes through the editor's own parser, which already keeps to the schema.
 */
export const toEditorContent = (
  content: Content,
  extensions: Extensions
): Content => {
  if (typeof content === 'string' || content === null || content === undefined)
    return content
  if (Array.isArray(content))
    return compact(content.map((node) => cleanStoredDoc(node, extensions)))
  return cleanStoredDoc(content, extensions) ?? ''
}

/** Replace what an editor holds with a stored document, cleaned as above. */
export const setStoredContent = (editor: Editor, content: Content) =>
  editor.commands.setContent(
    toEditorContent(content, editor.extensionManager.extensions)
  )
