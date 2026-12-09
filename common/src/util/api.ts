import { API, APIParams, APIPath, APIResponse } from 'common/api/schema'
import { APIError, ErrorCode, getApiUrl } from 'common/api/utils'
import { forEach } from 'lodash'
import { removeUndefinedProps } from 'common/util/object'
import { User } from 'firebase/auth'

// LOCAL_ONLY mode: set a user ID that will be sent as X-Local-User header.
// Initialize from env var to avoid race conditions with async auth setup.
let localOnlyUserId: string | null =
  typeof process !== 'undefined' && process.env.NEXT_PUBLIC_LOCAL_TEST_USER_ID
    ? process.env.NEXT_PUBLIC_LOCAL_TEST_USER_ID
    : null
export function setLocalOnlyUserId(userId: string | null) {
  localOnlyUserId = userId
}
export function getLocalOnlyUserId() {
  return localOnlyUserId
}

export function unauthedApi<P extends APIPath>(path: P, params: APIParams<P>) {
  const { url, rest } = formatApiCall(path, params)
  return baseApiCall(url, API[path].method, rest, null) as Promise<
    APIResponse<P>
  >
}

// The URL of a call, with the params that are part of its path (like
// market/:id) put in, and the params that are left to send. The caller's
// params are left as they are: a caller that sends the same object again
// (a refresh) gets the same URL.
export const formatApiCall = (path: APIPath, params: APIParams<APIPath>) => {
  let url = getApiUrl(path)
  const rest: Record<string, unknown> = { ...params }
  forEach(params, (v, k) => {
    if (url.includes(`:${k}`)) {
      url = url.replace(`:${k}`, v + '')
      delete rest[k]
    }
  })
  return { url, rest }
}

export const formatApiUrlWithParams = (
  path: APIPath,
  params: APIParams<APIPath>
) => formatApiCall(path, params).url

function appendQuery(url: string, props: Record<string, any>) {
  const [base, query] = url.split(/\?(.+)/)
  const params = new URLSearchParams(query)
  forEach(removeUndefinedProps(props ?? {}), (v, k) => {
    if (Array.isArray(v)) {
      v.forEach((item) => params.append(k + '[]', item))
    } else {
      params.set(k, v)
    }
  })
  return `${base}?${params.toString()}`
}

export type BaseApiCallOptions = {
  // Browser fetch cache mode. Pass 'no-store' on a refetch that follows a
  // mutation: cached GET endpoints (max-age + stale-while-revalidate) can
  // otherwise legally serve the pre-mutation state for several seconds.
  cache?: RequestCache
  // Lets typeahead and other superseding reads stop obsolete client work.
  signal?: AbortSignal
}

export async function baseApiCall(
  url: string,
  method: 'POST' | 'PUT' | 'GET',
  params: any,
  user: User | null,
  options?: BaseApiCallOptions
) {
  const actualUrl = method === 'POST' ? url : appendQuery(url, params)
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
  }
  if (localOnlyUserId) {
    headers['X-Local-User'] = localOnlyUserId
  } else if (user) {
    const token = await user.getIdToken()
    headers.Authorization = `Bearer ${token}`
  }
  const req = new Request(actualUrl, {
    headers,
    method: method,
    cache: options?.cache,
    signal: options?.signal,
    body:
      params == null || method === 'GET' ? undefined : JSON.stringify(params),
  })
  return fetch(req).then(async (resp) => {
    const json = (await resp.json()) as { [k: string]: any }
    if (!resp.ok) {
      throw new APIError(resp.status as ErrorCode, json?.message, json?.details)
    }
    return json
  })
}
