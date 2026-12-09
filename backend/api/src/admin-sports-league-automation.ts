import { isSportsBdlEnabled } from 'common/bdl/rollout'
import {
  readLeagueAutomation,
  saveLeagueAutomation,
} from 'shared/bdl/league-automation'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIError, APIHandler } from './helpers/endpoint'

function requireOperator(uid: string) {
  throwErrorIfNotAdmin(uid)
  if (!isSportsBdlEnabled()) throw new APIError(404, 'Sports BDL disabled')
}
export const adminSportsLeagueAutomation: APIHandler<
  'admin-sports-league-automation'
> = async (_props, auth) => {
  requireOperator(auth.uid)
  return { rows: await readLeagueAutomation(createSupabaseDirectClient()) }
}
export const adminSetSportsLeagueAutomation: APIHandler<
  'admin-set-sports-league-automation'
> = async ({ changes }, auth) => {
  requireOperator(auth.uid)
  await saveLeagueAutomation(createSupabaseDirectClient(), changes, auth.uid)
  return { saved: true }
}
