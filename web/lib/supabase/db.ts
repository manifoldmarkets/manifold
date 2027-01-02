import { createClient } from 'common/supabase/utils'
import { ENV_CONFIG } from 'common/envs/constants'
import { createValueStore, useValueStore } from 'web/hooks/use-value-store'

type AuthClaims = { sub: string; exp?: number }
let currentToken: string | undefined
const auth = createValueStore<AuthClaims | undefined>(undefined)

// A sleeping tab can outlive its JWT, so check expiry on each read.
function activeSubject(claims?: AuthClaims) {
  if (claims?.exp !== undefined && claims.exp * 1000 <= Date.now())
    return undefined
  return claims?.sub
}

export const useSupabaseAuthUserId = () => activeSubject(useValueStore(auth))

export function getSupabaseAuthUserId() {
  const subject = activeSubject(auth.get())
  // If the JWT expired since render, let a same-user refresh retrigger the effect.
  if (!subject) auth.set(undefined)
  return subject
}

// A readiness hint only. Supabase verifies the JWT and firebase_uid() reads sub.
function tokenClaims(token?: string): AuthClaims | undefined {
  if (!token) return undefined
  const parts = token.split('.')
  if (parts.length !== 3 || !parts.every((part) => /^[\w-]+$/.test(part)))
    return undefined
  try {
    const raw = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0))
    const { sub, exp }: { sub?: unknown; exp?: unknown } = JSON.parse(
      new TextDecoder().decode(bytes)
    )
    if (typeof sub !== 'string' || sub === '') return undefined
    return {
      sub,
      exp: typeof exp === 'number' && Number.isFinite(exp) ? exp : undefined,
    }
  } catch {
    return undefined
  }
}

export function getSupabaseInstanceId() {
  return ENV_CONFIG.supabaseInstanceId
}

export function initSupabaseClient() {
  // LOCAL_ONLY mode: use local Supabase URL and key from env
  const localUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  const localKey =
    process.env.NEXT_PUBLIC_SUPABASE_KEY || process.env.SUPABASE_KEY
  if (
    process.env.LOCAL_ONLY === 'true' ||
    process.env.NEXT_PUBLIC_LOCAL_ONLY === 'true'
  ) {
    if (localUrl && localKey) {
      return createClient(localUrl, localKey)
    } else {
      throw new Error(
        'LOCAL_ONLY mode requires NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_KEY to be set'
      )
    }
  }

  const instanceId = getSupabaseInstanceId()
  return createClient(instanceId, ENV_CONFIG.supabaseAnonKey)
}

export function updateSupabaseAuth(token?: string) {
  if (currentToken != token) {
    currentToken = token
    if (token == null) {
      delete db['rest'].headers['Authorization']
      db['realtime'].setAuth(null)
    } else {
      db['rest'].headers['Authorization'] = `Bearer ${token}`
      db['realtime'].setAuth(token)
    }
    auth.set(tokenClaims(token))
  }
}

export const db = initSupabaseClient()
