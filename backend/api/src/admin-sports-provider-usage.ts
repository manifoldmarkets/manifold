import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { getBdlRequestUsage } from 'shared/bdl/provider-usage-queries'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIError, type APIHandler } from './helpers/endpoint'

// BALLDONTLIE requests against the key's per-minute limit, for the top of
// the BALLDONTLIE tab on /admin/sports.
export const adminSportsProviderUsage: APIHandler<
  'admin-sports-provider-usage'
> = async (_props, auth) => {
  throwErrorIfNotAdmin(auth.uid)
  if (!isSportsBdlEnabled()) throw new APIError(404, 'Sports BDL disabled')
  return getBdlRequestUsage(createSupabaseDirectClient())
}
