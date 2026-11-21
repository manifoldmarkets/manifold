import {
  Editor,
  Content,
  JSONContent,
  Extensions,
  getExtensionField,
  AnyExtension,
  GlobalAttributes,
} from '@tiptap/react'
import { isPlainObject, omitBy } from 'lodash'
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

// Attributes older versions of an extension declared, so content written with
// them keeps rendering the way it always has.
const LEGACY_ATTRS: Record<string, string[]> = {
  iframe: ['frameborder', 'height', 'allowfullscreen', 'allowFullScreen'],
}

// Declared attributes that an extension turns into something stricter than
// text. A value that doesn't fit is dropped.
const ATTR_VALUE_RULES = new Map<
  string,
  Record<string, (value: StoredAttrValue) => boolean>
>([
  // becomes a class name on <code>
  [
    'codeBlock',
    {
      language: (value) =>
        typeof value === 'string' && /^[\w+#.-]{1,50}$/.test(value),
    },
  ],
])

/** True for http(s) and relative URLs. False for javascript:, data: and the rest. */
export const isWebUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value) return false
  try {
    const { protocol } = new URL(value, 'https://placeholder.invalid')
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * True for a path on this site (`/alice/some-market`). False for `//host` and
 * `/\host`, which browsers read as another site, also when a tab or newline
 * (which browsers skip) hides the second slash.
 */
export const isSitePath = (value: unknown): value is string =>
  typeof value === 'string' && /^\/(?![/\\])[^\t\n\r]*$/.test(value)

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
    if (Array.isArray(children)) {
      // wrap in fragment to stop missing key warnings
      return createElement(Fragment, {}, ...children)
    }
    return children
  } else {
    return dom
  }
}

export function getField(extension: AnyExtension, field: string) {
  const { name, options, storage } = extension
  return getExtensionField(extension, field, { name, options, storage })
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

// Far deeper than the editor nests anything. Stops a crafted document from
// exhausting the stack.
const MAX_RENDER_DEPTH = 100

/**
 * Generate jsx from the json content without an Editor.
 * If you want to render an actual text editor you should probably use Editor instead. This is for ssr.
 *
 * We can't use prosemirror node views (this is what tiptap `generateHTML` does) because it uses document which is on the client.
 *
 * The content is stored user input and there is no schema here to check it,
 * so this renders only what the extensions declare: known node and mark
 * types, their declared attributes, plain values. Everything else is skipped.
 */
export const generateReact = (doc: JSONContent, extensions: Extensions) => {
  const extensionsIncludingStarterKit = extensions.flatMap(
    (e) => getField(e, 'addExtensions')?.() ?? e
  )

  const exts = new Map(
    extensionsIncludingStarterKit.map((e): [string, AnyExtension] => [
      e.name,
      e,
    ])
  )
  const declaredAttrNames = getDeclaredAttrNames(extensionsIncludingStarterKit)

  const getExtension = (type: unknown, kind: 'node' | 'mark') => {
    const extension = typeof type === 'string' ? exts.get(type) : undefined
    return extension?.type === kind ? extension : undefined
  }

  const getAttrs = (extension: AnyExtension, attrs: unknown): StoredAttrs => {
    const picked = pickStoredAttrs(attrs, declaredAttrNames.get(extension.name))
    const rules = ATTR_VALUE_RULES.get(extension.name)
    if (!rules) return picked
    return omitBy(picked, (value, name) => rules[name]?.(value) === false)
  }

  const recurse = (content: JSONContent, depth: number): ReactNode => {
    if (!isPlainObject(content) || depth > MAX_RENDER_DEPTH) return null
    const text = typeof content.text === 'string' ? content.text : undefined
    if (!content.type) {
      return text
    }
    const extension = getExtension(content.type, 'node')
    if (!extension) {
      return ''
      // throw new Error(`No extension for type "${content.type}" exists.`)
    }

    let children: ReactNode = Array.isArray(content.content)
      ? content.content.map((child) => recurse(child, depth + 1))
      : text

    // TODO: collapse adjacent marks of the same type
    if (Array.isArray(content.marks)) {
      const reversedMarks = [...content.marks].reverse()
      reversedMarks.forEach((m) => {
        const e = isPlainObject(m) ? getExtension(m.type, 'mark') : undefined
        // A mark we don't know leaves the text as it is.
        if (!e) return
        const attrs = getAttrs(e, m.attrs)
        const renderReact = getField(e, 'renderReact')
        if (renderReact) {
          children = renderReact(attrs, children)
        } else {
          const renderHTML = getField(e, 'renderHTML')
          children = pmdToJSX(
            renderHTML?.({ HTMLAttributes: attrs }) ?? 0,
            children
          )
        }
      })
    }

    const attrs = getAttrs(extension, content.attrs)

    const renderReact = getField(extension, 'renderReact')
    if (renderReact) {
      return renderReact(attrs)
    }

    const renderHTML = getField(extension, 'renderHTML')

    return pmdToJSX(
      renderHTML?.({ node: { attrs }, HTMLAttributes: attrs }) ?? 0,
      children
    )
  }

  return recurse(doc, 0)
}
