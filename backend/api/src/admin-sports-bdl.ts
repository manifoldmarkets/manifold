import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import {
  creationSettings,
  saveCreationSetting,
} from 'shared/bdl/major-settings'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIError, APIHandler } from './helpers/endpoint'

function requireSportsOperator(uid: string) {
  throwErrorIfNotAdmin(uid)
  if (!isSportsBdlEnabled()) throw new APIError(404, 'Sports BDL disabled')
}

export const adminSportsCreationSettings: APIHandler<
  'admin-sports-creation-settings'
> = async (_props, auth) => {
  requireSportsOperator(auth.uid)
  return { settings: await creationSettings(createSupabaseDirectClient()) }
}

export const adminSetSportsCreationBudget: APIHandler<
  'admin-sports-set-creation-budget'
> = async (props, auth) => {
  requireSportsOperator(auth.uid)
  const row =
    'league' in props
      ? {
          scope: props.league,
          cap: props.cap,
          baseAnte: props.baseAnte,
          startsOn: props.startsOn,
          groupSlugs: [...new Set(props.groupSlugs)],
        }
      : {
          scope: props.scope,
          cap: props.cap,
          baseAnte: null,
          startsOn: null,
          groupSlugs: null,
        }
  await saveCreationSetting(
    createSupabaseDirectClient(),
    row,
    auth.uid,
    props.expected ?? null
  )
  return { saved: true }
}

export const adminCreateBdlMarkets: APIHandler<
  'admin-sports-create-bdl-markets'
> = async (_props, auth) => {
  requireSportsOperator(auth.uid)
  throw new APIError(410, 'League markets are created automatically.')
}
