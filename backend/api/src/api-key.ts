import { createApiKey, getApiKeyCreatedTime } from 'shared/api-keys'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIHandler, requireSignedInSession } from './helpers/endpoint'

export const getApiKeyStatus: APIHandler<'me/api-key'> = async (_, auth) => {
  const pg = createSupabaseDirectClient()
  const createdTime = await getApiKeyCreatedTime(pg, auth.uid, 'personal')
  return createdTime === undefined ? {} : { createdTime }
}

// A key can only be made from a signed-in session. Otherwise anyone holding a
// stolen key could swap in a key of their own and keep access after the owner
// notices.
export const createPersonalApiKey: APIHandler<'me/api-key/create'> = async (
  _,
  auth
) => {
  requireSignedInSession(auth, 'create an API key')
  const pg = createSupabaseDirectClient()
  const apiKey = await createApiKey(pg, auth.uid, 'personal')
  return { apiKey }
}
