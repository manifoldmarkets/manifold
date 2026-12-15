import { mergeAttributes } from '@tiptap/core'
import { Link as TiptapLink } from '@tiptap/extension-link'
import NextLink from 'next/link'
import { ReactNode } from 'react'
import { linkClass, LinkFavicon } from 'web/components/widgets/site-link'
import { toLinkHref } from './utils'

const LinkComponent = (props: { href: unknown; children: ReactNode }) => {
  const { href: rawHref, children } = props
  const href = safeHref(rawHref)

  if (isInternal(href)) {
    return (
      <NextLink href={href} className={linkClass} prefetch={false}>
        {children}
      </NextLink>
    )
  }

  return (
    <a href={href} target="_blank" rel="noopener ugc" className={linkClass}>
      <LinkFavicon href={href} />
      {children}
    </a>
  )
}

export const DisplayLink = TiptapLink.extend({
  renderHTML({ HTMLAttributes }) {
    HTMLAttributes.href = safeHref(HTMLAttributes.href)

    // This is used for SSR and copy/paste
    HTMLAttributes.target = isInternal(HTMLAttributes.href) ? '_self' : '_blank'
    delete HTMLAttributes.class // only use our classes (don't duplicate on paste)

    return [
      'a',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
      0,
    ]
  },

  renderReact(attrs: { href?: unknown }, children: ReactNode) {
    return <LinkComponent href={attrs.href}>{children}</LinkComponent>
  },
}).configure({
  openOnClick: false, // stop link opening twice (browser still opens)
  HTMLAttributes: {
    rel: 'noopener ugc',
    class: linkClass,
  },
})

// A link goes to an http(s) URL, a path on this site or an anchor on the
// page. Anything else (`//host`, `/\host`, javascript:, data:, a bare name,
// not a string) becomes '#'. toLinkHref reads the URL the way a browser does,
// so a tab or newline can't make an off-site link look like a site path.
const safeHref = (href: unknown): string => toLinkHref(href) ?? '#'

const INTERNAL_HOSTS = new Set([
  'manifold.markets',
  'manifold.love',
  'localhost',
])

// Expects a href from safeHref: without a scheme it is a site path or anchor.
const isInternal = (href: string) => {
  if (!/^https?:/i.test(href)) return true
  try {
    const { hostname } = new URL(href)
    return (
      INTERNAL_HOSTS.has(hostname) ||
      hostname.endsWith('.manifold.markets') ||
      hostname.endsWith('.manifold.love')
    )
  } catch {
    return false
  }
}
