import { mergeAttributes } from '@tiptap/core'
import { Image } from '@tiptap/extension-image'
import { ExpandableImage } from 'web/components/widgets/expandable-image'
import { toImageSrc } from './utils'

// What a stored image node carries. All of it is data from the document: the
// components below read these three and nothing else.
type ImageAttrs = { src?: unknown; alt?: unknown; title?: unknown }

// A pasted alt="2026" is stored as the number, and shown as it always was.
const text = (value: unknown) =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined

// What the editor draws before its node views load, and what it puts on the
// clipboard: the same image sources as the components below, no others.
const StoredImage = Image.extend({
  renderHTML({ HTMLAttributes }) {
    return [
      'img',
      mergeAttributes(this.options.HTMLAttributes, {
        ...HTMLAttributes,
        src: toImageSrc(HTMLAttributes.src),
      }),
    ]
  },
})

export const BasicImage = StoredImage.extend({
  renderReact: (attrs: ImageAttrs) => {
    const src = toImageSrc(attrs.src)
    if (!src) return null
    return (
      <img
        loading="lazy"
        src={src}
        alt={text(attrs.alt) ?? ''}
        title={text(attrs.title)}
      />
    )
  },
})

export const DisplayImage = StoredImage.extend({
  renderReact: (attrs: ImageAttrs) => <StoredExpandableImage attrs={attrs} />,
})

export const MediumDisplayImage = StoredImage.extend({
  renderReact: (attrs: ImageAttrs) => (
    <StoredExpandableImage size={'md'} attrs={attrs} />
  ),
})

// The expandable image widget, given the three things read from the stored
// node and nothing else: the widget passes every other prop on to its <img>.
function StoredExpandableImage(props: { attrs: ImageAttrs; size?: 'md' }) {
  const { size, attrs } = props
  const src = toImageSrc(attrs.src)
  if (!src) return null
  return (
    <ExpandableImage
      src={src}
      alt={text(attrs.alt)}
      title={text(attrs.title)}
      height={size === 'md' ? 400 : 128}
      className={
        size === 'md'
          ? 'max-h-[400px] object-contain'
          : 'h-[128px] object-contain'
      }
    />
  )
}
