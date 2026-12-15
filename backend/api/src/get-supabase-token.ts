import { sign } from 'jsonwebtoken'
import { authEndpoint, APIError, AuthedHandler } from './helpers/endpoint'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { isProd } from 'shared/utils'

const signSupabaseToken: AuthedHandler<{ jwt: string }> = async (
  _req,
  auth
) => {
  // The token lets its holder read the user's private_users row (RLS checks
  // its sub), which includes their API key. Minting one from an API key would
  // let a stolen key outlive a key reset by a day and read the new key.
  if (auth.creds.kind !== 'jwt') {
    throw new APIError(403, 'Supabase tokens require a signed-in session.')
  }
  const jwtSecret = process.env.SUPABASE_JWT_SECRET
  if (jwtSecret == null) {
    throw new APIError(500, "No SUPABASE_JWT_SECRET; couldn't sign token.")
  }
  const instanceId = isProd()
    ? PROD_CONFIG.supabaseInstanceId
    : DEV_CONFIG.supabaseInstanceId
  if (!instanceId) {
    throw new APIError(500, 'No Supabase instance ID in config.')
  }
  const payload = { role: 'anon' } // postgres role
  return {
    jwt: sign(payload, jwtSecret, {
      algorithm: 'HS256', // same as what supabase uses for its auth tokens
      expiresIn: '1d',
      audience: instanceId,
      issuer: isProd()
        ? PROD_CONFIG.firebaseConfig.projectId
        : DEV_CONFIG.firebaseConfig.projectId,
      subject: auth.uid,
    }),
  }
}

export const getsupabasetoken = authEndpoint(signSupabaseToken, {
  checkRevoked: true,
})
