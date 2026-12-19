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
      const finalDest = getSignedInRedirect(dest, ctx.query ?? {})
      return { redirect: { destination: finalDest, permanent: false } }
    }
  }
}

// The page the app waits on for its shell to hand over the signed-in user.
export const NATIVE_WAITING_PAGE = '/sign-in-waiting'

/**
 * Where a signed-in visitor to a signed-out page (the landing page) is sent:
 * `dest`, with the query they arrived with (the iDenfy result, for one).
 *
 * ?nativePlatform= on the address says the request comes from the app, which
 * waits on a page of its own for the shell's hand-off. Anybody can write that
 * into a link and the server cannot tell, so it does not decide: such a
 * request goes to the waiting page with the rest of its query, and that page,
 * which can look for the app's bridge, sends a browser straight on (see
 * pages/sign-in-waiting.tsx).
 */
export const getSignedInRedirect = (
  dest: string,
  query: GetServerSidePropsContext['query']
) => {
  const { nativePlatform, ...restQuery } = query
  const queryString =
    Object.keys(restQuery).length > 0
      ? '?' +
        Object.entries(restQuery)
          .map(([key, value]) => {
            if (Array.isArray(value)) {
              return value
                .map(
                  (v) => `${encodeURIComponent(key)}=${encodeURIComponent(v)}`
                )
                .join('&')
            }
            return `${encodeURIComponent(key)}=${encodeURIComponent(
              value ?? ''
            )}`
          })
          .join('&')
      : ''
  const path = nativePlatform ? NATIVE_WAITING_PAGE : dest
  // The path only. The query can carry a preview token or a verification
  // result, and those do not belong in the server's log.
  console.debug(`Redirecting to ${path}.`)
  return path + queryString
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
