import { NextFunction, Request, Response } from 'express'
import * as admin from 'firebase-admin'
import { z } from 'zod'

import { APIError } from 'common//api/utils'
import {
  API,
  APIPath,
  APIResponseOptionalContinue,
  APISchema,
  ValidatedAPIParams,
} from 'common/api/schema'
import {
  HOUSE_API_KEY_LIFETIME_HOURS,
  isAdminId,
  isHouseApiKeyAccountId,
  isModId,
} from 'common/envs/constants'
import { describeTokenError } from 'shared/monitoring/redact'
import {
  getUnbannedPrivateUserByKey,
  isApiKeyFresh,
  log,
  LOCAL_ONLY,
} from 'shared/utils'
import { createApiKeyCache } from './api-key-cache'
import { MissingProfileError, requireProfile } from './require-profile'
export { APIError } from 'common//api/utils'

export type Json = Record<string, unknown> | Json[]
export type JsonHandler<T extends Json> = (
  req: Request,
  res: Response
) => Promise<T>
export type AuthedHandler<T extends Json> = (
  req: Request,
  user: AuthedUser,
  res: Response
) => Promise<T>
export type MaybeAuthedHandler<T extends Json> = (
  req: Request,
  user: AuthedUser | undefined,
  res: Response
) => Promise<T>

export type AuthedUser = {
  uid: string
  creds: JwtCredentials | KeyCredentials
}

// An API key is an ordinary key, whoever holds it. Admins and mods can use one
// to trade, create markets and comment like anyone else, but it carries none
// of their powers: staff overrides and money actions need a signed-in website
// session. Keys sit in bots and scripts and can leak.
export const requireSignedInSession = (auth: AuthedUser, action: string) => {
  if (auth.creds.kind !== 'jwt') {
    throw new APIError(403, `Sign in on the website to ${action}.`)
  }
}

// When the same action has a narrower creator or member path, keys take it.
export const hasModeratorSession = (auth: AuthedUser) =>
  auth.creds.kind === 'jwt' && (isAdminId(auth.uid) || isModId(auth.uid))

// For something only staff set up (an official topic, a note a mod put on
// someone else's chart): the admin or mod who owns it changes it from a
// session too. An ordinary account's key is not affected.
export const requireSessionIfStaff = (auth: AuthedUser, action: string) => {
  if (isAdminId(auth.uid) || isModId(auth.uid))
    requireSignedInSession(auth, action)
}

// Routes no key can call, a fresh house key included: staff routes and
// sensitive account routes. Handlers still check roles. Mixed routes, where
// staff can do more than the creator or member, check the session at the
// override with requireSignedInSession or hasModeratorSession.
export const requiresSignedInSession = (name: APIPath) =>
  name.startsWith('admin-') || SIGNED_IN_SESSION_ONLY.has(name)

const SIGNED_IN_SESSION_ONLY: ReadonlySet<APIPath> = new Set<APIPath>([
  // Other users' emails, IPs, device ids, purchases
  'get-user-info',
  'get-user-private-data',
  'get-ticket-orders',
  'unclaim-trophy',
  // Account deletion and push delivery
  'me/delete',
  'set-push-token',
  // Moderation and site-wide curation
  'ban-user',
  'set-news',
  'delete-spam-comments',
  'get-suspected-spam-comments',
  'dismiss-user-report',
  'group/by-id/:topId/group/:bottomId',
  'hide-perp-suggestion',
  'get-openrouter-lab-classifications',
  'update-post-comment',
  // Prize selection and payouts
  'select-charity-giveaway-winner',
  'select-sweepstakes-winners',
  'complete-cashout-session-gidx',
  // Destinations, identity and eligibility
  'shop-purchase-merch',
  'recover-user',
  'create-idenfy-session',
  'get-verification-status-gidx',
  'get-monitor-status-gidx',
  'get-checkout-session-gidx',
  'get-verification-documents-gidx',
  'upload-document-gidx',
  // Site-wide switches and cascades
  'toggle-system-trading-status',
  'super-ban-user',
  // Other admin-only routes without the admin- prefix. create-perp and
  // get-known-oracle-feeds stay open to keys: the perp creation scripts call
  // them with a short-lived key for the official Manifold account.
  'anonymize-user',
  'manalink',
  'internal-write-oracle-price',
  'get-merch-orders',
  'cancel-merch-order',
  'toggle-merch-stock',
  'refresh-all-clients',
  'remove-boost',
  'get-surface-funnels',
  'get-model-classifications',
  // Admin/mod setters that feed perp oracle prices, and the admin/mod shop
  // reset (refunds the caller from the bank).
  'set-model-classification',
  'set-openrouter-lab-classification',
  'shop-reset-all',
  // Reports name the reporter and carry mod notes.
  'get-user-reports',
  'get-mod-reports',
  // Mod report updates pay the mod from the bank.
  'update-mod-report',
])

// The admin routes the perp creation scripts call with a key. Only a house
// account's short-lived key gets in. Any other admin's key is refused here,
// as on every other admin route.
const HOUSE_KEY_ROUTES: ReadonlySet<APIPath> = new Set<APIPath>([
  'create-perp',
  'get-known-oracle-feeds',
])

export const keyRefusedOnRoute = (name: APIPath, uid: string) =>
  requiresSignedInSession(name) ||
  (HOUSE_KEY_ROUTES.has(name) && !isHouseApiKeyAccountId(uid))

const HOUSE_KEY_EXPIRED = `House account API keys work for ${HOUSE_API_KEY_LIFETIME_HOURS} hours. Make a new one in settings.`

// Optional routes still refuse an expired house key, the one valid credential
// lookupUser throws 403 for, rather than quietly answering as signed out.
// Missing or unknown credentials stay anonymous there, and a Firebase session
// that hasn't finished signup can read them as a signed-out visitor.
const isRefusedCredential = (e: unknown) =>
  e instanceof APIError && e.code === 403 && !(e instanceof MissingProfileError)

type JwtCredentials = { kind: 'jwt'; data: admin.auth.DecodedIdToken }
type KeyCredentials = { kind: 'key'; data: string }
type Credentials = JwtCredentials | KeyCredentials

export const parseCredentials = async (
  req: Request,
  checkRevoked = false
): Promise<Credentials> => {
  // LOCAL_ONLY mode: accept X-Local-User header as trusted auth
  // Never fall through to Firebase — it isn't initialized.
  if (LOCAL_ONLY) {
    const localUserId = req.get('X-Local-User')
    if (localUserId) {
      return {
        kind: 'jwt',
        data: { user_id: localUserId } as unknown as admin.auth.DecodedIdToken,
      }
    }
    throw new APIError(401, 'Missing X-Local-User header (LOCAL_ONLY mode).')
  }

  const auth = admin.auth()
  const authHeader = req.get('Authorization')
  if (!authHeader) {
    throw new APIError(401, 'Missing Authorization header.')
  }
  const authParts = authHeader.split(' ')
  if (authParts.length !== 2) {
    throw new APIError(401, 'Invalid Authorization header.')
  }

  const [scheme, payload] = authParts
  switch (scheme) {
    case 'Bearer':
      if (payload === 'undefined') {
        throw new APIError(401, 'Firebase JWT payload undefined.')
      }
      try {
        return {
          kind: 'jwt',
          data: await auth.verifyIdToken(payload, checkRevoked),
        }
      } catch (err) {
        // This is somewhat suspicious, so get it into the firebase console.
        log.error('Error verifying Firebase JWT.', {
          ...describeTokenError(err),
          scheme,
        })
        throw new APIError(500, 'Error validating token.')
      }
    case 'Key':
      return { kind: 'key', data: payload }
    default:
      throw new APIError(401, 'Invalid auth scheme; must be "Key" or "Bearer".')
  }
}

export const lookupUser = async (creds: Credentials): Promise<AuthedUser> => {
  const authedUser = await lookupUserInner(creds)
  // Request logs don't otherwise record who made a call. Admin calls are rare
  // and powerful, so name the caller and how they authenticated. Filter in GCP
  // with jsonPayload.adminUid / jsonPayload.authKind.
  if (isAdminId(authedUser.uid)) {
    log.info('Admin request', {
      adminUid: authedUser.uid,
      authKind: authedUser.creds.kind,
    })
  }
  return authedUser
}

// A key's account is remembered for a minute, so a key authenticates as fast
// as a website session (see api-key-cache.ts). House key expiry below still
// reads the database on every request.
const apiKeyCache = createApiKeyCache(
  async (key) => (await getUnbannedPrivateUserByKey(key))?.id ?? null
)

const lookupUserInner = async (creds: Credentials): Promise<AuthedUser> => {
  switch (creds.kind) {
    case 'jwt': {
      if (typeof creds.data.user_id !== 'string') {
        throw new APIError(401, 'JWT must contain Manifold user ID.')
      }
      return { uid: creds.data.user_id, creds }
    }
    case 'key': {
      const key = creds.data
      const uid = await apiKeyCache.get(key)
      if (!uid) {
        throw new APIError(
          401,
          'No private user exists with the provided API key.'
        )
      }
      // A house key reaches the perp creation routes, so it lasts a day. It
      // expires whether or not the account is still an admin. Name the
      // account in the log, never the key.
      if (
        isHouseApiKeyAccountId(uid) &&
        !(await isApiKeyFresh(key, HOUSE_API_KEY_LIFETIME_HOURS))
      ) {
        log.warn('Refused an expired house account API key', {
          uid,
        })
        throw new APIError(403, HOUSE_KEY_EXPIRED)
      }
      return { uid, creds }
    }
    default:
      throw new APIError(401, 'Invalid credential type.')
  }
}

export const validate = <T extends z.ZodTypeAny>(schema: T, val: unknown) => {
  const result = schema.safeParse(val)
  if (!result.success) {
    const issues = result.error.issues.map((i) => {
      return {
        field: i.path.join('.') || null,
        error: i.message,
      }
    })
    if (issues.length > 0) {
      log.warn(
        `Validation issues: ${issues
          .map((i) => `${i.field}: ${i.error}`)
          .join(', ')}`
      )
    }
    throw new APIError(400, 'Error validating request.', issues)
  } else {
    return result.data as z.infer<T>
  }
}

export const jsonEndpoint = <T extends Json>(fn: JsonHandler<T>) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json(await fn(req, res))
    } catch (e) {
      next(e)
    }
  }
}

type AuthOptions = {
  allowWithoutProfile?: boolean
  checkRevoked?: boolean
}

const getEndpointUser = async (req: Request, options: AuthOptions = {}) => {
  const creds = await parseCredentials(req, options.checkRevoked)
  const user = await lookupUser(creds)
  // API keys already belong to a Manifold account.
  if (user.creds.kind === 'jwt' && !options.allowWithoutProfile) {
    await requireProfile(user.uid)
  }
  return user
}

export const authEndpoint = <T extends Json>(
  fn: AuthedHandler<T>,
  options?: AuthOptions
) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authedUser = await getEndpointUser(req, options)
      res.status(200).json(await fn(req, authedUser, res))
    } catch (e) {
      next(e)
    }
  }
}

export const MaybeAuthedEndpoint = <T extends Json>(
  fn: MaybeAuthedHandler<T>
) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    let authUser: AuthedUser | undefined = undefined
    try {
      authUser = await getEndpointUser(req)
    } catch (e) {
      if (isRefusedCredential(e)) return next(e)
      // otherwise it's treated as an anon request
    }

    try {
      res.status(200).json(await fn(req, authUser, res))
    } catch (e) {
      next(e)
    }
  }
}

export type APIHandler<N extends APIPath> = (
  props: ValidatedAPIParams<N>,
  auth: APISchema<N> extends { authed: true }
    ? AuthedUser
    : AuthedUser | undefined,
  req: Request
) => Promise<APIResponseOptionalContinue<N>>

export const typedEndpoint = <N extends APIPath>(
  name: N,
  handler: APIHandler<N>
) => {
  const route = API[name]
  const { props: propSchema, authed: authRequired, method } = route
  const allowWithoutProfile =
    'allowWithoutProfile' in route && route.allowWithoutProfile

  return async (req: Request, res: Response, next: NextFunction) => {
    let authUser: AuthedUser | undefined = undefined
    try {
      authUser = await getEndpointUser(req, { allowWithoutProfile })
    } catch (e) {
      if (authRequired || isRefusedCredential(e)) return next(e)
    }
    if (
      authUser?.creds.kind === 'key' &&
      keyRefusedOnRoute(name, authUser.uid)
    ) {
      return next(
        new APIError(403, 'Sign in on the website to do this. API keys cannot.')
      )
    }

    const props = {
      ...(method === 'GET' ? req.query : req.body),
      ...req.params,
    }

    try {
      const resultOptionalContinue = await handler(
        validate(propSchema, props),
        authUser as AuthedUser,
        req
      )

      const hasContinue =
        resultOptionalContinue &&
        'continue' in resultOptionalContinue &&
        'result' in resultOptionalContinue
      const result = hasContinue
        ? resultOptionalContinue.result
        : resultOptionalContinue

      if (!res.headersSent) {
        // Convert bigint to number, b/c JSON doesn't support bigint.
        const convertedResult = deepConvertBigIntToNumber(result)

        res.status(200).json(convertedResult ?? { success: true })
      }

      if (hasContinue) {
        await resultOptionalContinue.continue()
      }
    } catch (error) {
      next(error)
    }
  }
}

const deepConvertBigIntToNumber = (obj: any): any => {
  if (typeof obj === 'bigint') {
    return Number(obj)
  } else if (obj && typeof obj === 'object') {
    for (const [key, value] of Object.entries(obj)) {
      obj[key] = deepConvertBigIntToNumber(value)
    }
  }
  return obj
}
