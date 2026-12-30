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
