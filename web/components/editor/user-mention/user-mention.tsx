import Link from 'next/link'
import { linkClass } from 'web/components/widgets/site-link'

export const UserMention = (props: { userName: string }) => {
  const { userName } = props
  // userName can be a stored mention label. Whatever it holds, the link stays
  // on this site: `//host` and `/\host` would leave it, and browsers skip tabs
  // and newlines when they read a URL.
  const name = String(userName ?? '')
    .replace(/[\t\n\r]/g, '')
    .replace(/^[/\\]+/, '')
  return (
    <Link href={`/${name}`} className={linkClass}>
      @{userName}
    </Link>
  )
}
