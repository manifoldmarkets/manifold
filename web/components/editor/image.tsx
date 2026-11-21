import { mergeAttributes } from '@tiptap/core'
import { Image } from '@tiptap/extension-image'
import clsx from 'clsx'
import { useState } from 'react'
import { createPortal } from 'react-dom'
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
  renderReact: (attrs: ImageAttrs) => <ExpandingImage attrs={attrs} />,
})

export const MediumDisplayImage = StoredImage.extend({
  renderReact: (attrs: ImageAttrs) => (
    <ExpandingImage size={'md'} attrs={attrs} />
  ),
})

function ExpandingImage(props: { attrs: ImageAttrs; size?: 'md' }) {
  const [expanded, setExpanded] = useState(false)
  const { size, attrs } = props
  const src = toImageSrc(attrs.src)
  const alt = text(attrs.alt) ?? ''
  const title = text(attrs.title)
  if (!src) return null

  // Click to enlarge, click again to close: mouse only, as it has always been.
  // Making it keyboard reachable would change the markup of every stored image.
  return (
    <>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions */}
      <img
        loading="lazy"
        alt={alt}
        src={src}
        title={title}
        onClick={() => setExpanded(true)}
        className={clsx(
          'cursor-pointer object-contain',
          size === 'md' ? 'max-h-[400px]' : 'h-[128px]'
        )}
        height={size === 'md' ? 400 : 128}
      />
      {expanded &&
        createPortal(
          // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
            onClick={() => setExpanded(false)}
          >
            <img
              alt={alt}
              src={src}
              title={title}
              className="max-h-full cursor-pointer object-contain"
            />
          </div>,
          document.body
        )}
    </>
  )
}
