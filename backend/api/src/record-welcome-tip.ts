import { WELCOME_EXPERIMENT } from 'common/onboarding'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUpdatedPrivateUser } from 'shared/websockets/helpers'
import { APIHandler } from './helpers/endpoint'
import { rateLimitByUser } from './helpers/rate-limit'

// A tip belongs to the first tab to claim it. Keep progress monotone even if
// an old device wakes up after the user opted out elsewhere.
export const recordWelcomeTip: APIHandler<'record-welcome-tip'> =
  rateLimitByUser<'record-welcome-tip'>(async ({ event }, auth) => {
    const row = await createSupabaseDirectClient().oneOrNone(
      `update private_users
       set data = jsonb_set(data, '{welcomeTips}',
         coalesce(data->'welcomeTips', '[]'::jsonb) || jsonb_build_array($2::text))
       where id = $1
         and data->'welcomeGuide'->>'experiment' = $3
         and not coalesce(data->'welcomeTips' ?| array[$2, 'skip'], false)
         and ($2 = 'start' or data->'welcomeTips' ? 'start')
       returning id`,
      [auth.uid, event, WELCOME_EXPERIMENT]
    )
    if (row) broadcastUpdatedPrivateUser(auth.uid)
    return { recorded: !!row }
  })
