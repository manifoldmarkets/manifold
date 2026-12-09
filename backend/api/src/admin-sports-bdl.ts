import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import {
  LeagueSwitchedOffError,
  runManualCreation,
} from 'shared/bdl/manual-creation'
import {
  creationSettings,
  saveCreationSetting,
} from 'shared/bdl/major-settings'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { isProd, log } from 'shared/utils'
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

// A preview creates nothing and works while the league is off. Creating
// selected games works on or off, at no more than the previewed ante;
// creating without a selection is the league's automatic run, so it needs
// the league on. Both create through the same code as the hourly job, with
// the API's provider budget.
export const adminCreateBdlMarkets: APIHandler<
  'admin-sports-create-bdl-markets'
> = async ({ league, dryRun, keys, maxAnte }, auth) => {
  requireSportsOperator(auth.uid)
  const role = isProd() ? 'api' : 'dev'
  if (!dryRun)
    log('[sports-bdl-admin] manual creation', {
      league,
      keys: keys ?? 'all eligible',
      maxAnte,
      userId: auth.uid,
    })
  try {
    return await runManualCreation({ league, dryRun, keys, maxAnte, role })
  } catch (error) {
    if (error instanceof LeagueSwitchedOffError)
      throw new APIError(
        409,
        'This league is switched off. Switch it on, or tick games to create just those.'
      )
    throw error
  }
}
