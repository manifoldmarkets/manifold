import {
  AUTH_COOKIE_NAME,
  FIREBASE_CONFIG,
  PROJECT_ID,
} from 'common/envs/constants'
import { getCookiesFromString } from 'web/lib/util/cookie'
import {
  GetServerSideProps,
  GetServerSidePropsContext,
  GetServerSidePropsResult,
} from 'next'

import { getVerifiedCredentials, ServerCredentials } from './id-token'

// Who is signed in, going by the request's auth cookie. The uid comes from an
// ID token that Google issued for the cookie's refresh token and that passed
// verification (see id-token.ts), never from what the cookie says about
// itself, so it is safe to load that user's private data with it.
export const authenticateOnServer = async (
  cookie: string | null | undefined
) => {
  const creds = await getVerifiedCredentials(cookie, {
    apiKey: FIREBASE_CONFIG.apiKey,
    projectId: PROJECT_ID,
  })
  if (!creds) console.debug('User is unauthenticated.')
  return creds
}

// note that we might want to define these types more generically if we want better
// type safety on next.js stuff... see the definition of GetServerSideProps

type GetServerSidePropsAuthed<P> = (
  context: GetServerSidePropsContext,
  creds: ServerCredentials
) => Promise<GetServerSidePropsResult<P>>

export const redirectIfLoggedIn = <P extends { [k: string]: any }>(
  dest: string,
  fn?: GetServerSideProps<P>
) => {
  return async (ctx: GetServerSidePropsContext) => {
    const creds = await authenticateOnServer(
      getCookiesFromString(ctx.req.headers.cookie ?? '')[AUTH_COOKIE_NAME]
    )
    if (creds == null) {
      if (fn == null) {
        return { props: {} }
      } else {
        const props = await fn(ctx)
        console.debug('Finished getting initial props for rendering.')
        return props
      }
    } else {
      const { nativePlatform, ...restQuery } = ctx.query ?? {}
      if (nativePlatform) {
        const nativeDest = '/sign-in-waiting'
        console.debug(`Redirecting native platform to ${nativeDest}.`)
        return { redirect: { destination: nativeDest, permanent: false } }
      }
      // Preserve query params when redirecting (e.g., for iDenfy verification results)
      const queryString =
        Object.keys(restQuery).length > 0
          ? '?' +
            Object.entries(restQuery)
              .map(([key, value]) => {
                if (Array.isArray(value)) {
                  return value
                    .map(
                      (v) =>
                        `${encodeURIComponent(key)}=${encodeURIComponent(v)}`
                    )
                    .join('&')
                }
                return `${encodeURIComponent(key)}=${encodeURIComponent(
                  value ?? ''
                )}`
              })
              .join('&')
          : ''
      const finalDest = dest + queryString
      console.debug(`Redirecting to ${finalDest}.`)
      return { redirect: { destination: finalDest, permanent: false } }
    }
  }
}

export const redirectIfLoggedOut = <P extends { [k: string]: any }>(
  dest: string,
  fn?: GetServerSidePropsAuthed<P>
) => {
  return async (ctx: GetServerSidePropsContext) => {
    const creds = await authenticateOnServer(
      getCookiesFromString(ctx.req.headers.cookie ?? '')[AUTH_COOKIE_NAME]
    )
    if (creds == null) {
      console.debug(`Redirecting to ${dest}.`)
      return { redirect: { destination: dest, permanent: false } }
    } else {
      if (fn == null) {
        return { props: {} }
      } else {
        const props = await fn(ctx, creds)
        console.debug('Finished getting initial props for rendering.')
        return props
      }
    }
  }
}
