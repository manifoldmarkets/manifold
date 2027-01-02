import { getWebsocketUrl } from 'common/api/utils'

// Server-side only. Never accept a URL parameter or client flag as a
// production override. Local fixtures require the isolated development app.
export function canPreview() {
  if (process.env.VERCEL_ENV === 'production') return false
  return (
    process.env.VERCEL_ENV === 'preview' ||
    (process.env.NODE_ENV === 'development' &&
      process.env.NEXT_PUBLIC_FIREBASE_ENV === 'DEV' &&
      process.env.NEXT_PUBLIC_LOCAL_ONLY === 'true' &&
      process.env.NEXT_PUBLIC_NEW_DEMO === 'true')
  )
}

// Keep the app's subscription socket (WebKit throws synchronously if it
// can't initialize) and the public GET endpoints for discovery and quotes.
// Native ticket analytics and HTTP writes aren't on the allowlist.
export function previewPolicy() {
  const origins = [
    'https://api.manifold.markets',
    'https://api.dev.manifold.markets',
  ]
  const paths = [
    'search-markets-full',
    'markets-by-ids',
    'v0/bet-points',
    'search-users',
    'search-groups',
    'v0/get-posts',
    'v0/bets',
    'users/by-id/balance',
  ]
  if (
    process.env.NODE_ENV === 'development' &&
    process.env.NEXT_PUBLIC_LOCAL_ONLY === 'true'
  )
    origins.push('http://127.0.0.1:8762')
  const reads = origins.flatMap((origin) =>
    paths.map((path) => origin + '/' + path)
  )
  return `connect-src 'self' ${getWebsocketUrl()} ${reads.join(
    ' '
  )}; form-action 'none'`
}
