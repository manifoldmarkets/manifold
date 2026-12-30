import { mergeAttributes } from '@tiptap/core'
import { Link as TiptapLink } from '@tiptap/extension-link'
import NextLink from 'next/link'
import { ReactNode, useContext } from 'react'
import { NativeContext } from 'web/components/native-message-provider'
import { getLinkTarget } from 'web/components/widgets/linkify'
import { linkClass, LinkFavicon } from 'web/components/widgets/site-link'
import { toLinkHref } from './utils'

const LinkComponent = (props: { href: unknown; children: ReactNode }) => {
  const { href: rawHref, children } = props
  const href = safeHref(rawHref)
  const isNative = useContext(NativeContext)?.isNative ?? false

  if (isInternal(href)) {
    return (
      <NextLink href={href} className={linkClass} prefetch={false}>
        {children}
      </NextLink>
    )
  }

  // The app ignores a link to our own site that asks for a new window, so a
  // file of ours opens in place there.
  return (
    <a
      href={href}
      target={getLinkTarget(href, true, isNative)}
      rel="noopener ugc"
      className={linkClass}
    >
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

// A file in web/public, such as /maniperp.pdf, not a page of the app. The
// router would open it as the profile of a user with that name: a 404.
const FILE_PATH = /\.(pdf|html|xml|txt|json|png|jpe?g|gif|webp|svg|mp3)$/i

// Whether the app's router can open the link. Expects a href from safeHref:
// without a scheme it is a site path or anchor.
const isInternal = (href: string) => {
  try {
    const { hostname, pathname } = new URL(href, 'https://manifold.markets')
    if (FILE_PATH.test(pathname)) return false
    return (
      INTERNAL_HOSTS.has(hostname) ||
      hostname.endsWith('.manifold.markets') ||
      hostname.endsWith('.manifold.love')
    )
  } catch {
    return false
  }
}
