import { LOAN_CHEST_AGE_MS } from 'common/learn-steps'
import { starterTrophiesLaunched } from 'common/trophy-launch'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUpdatedPrivateUser } from 'shared/websockets/helpers'
import { APIHandler } from './helpers/endpoint'
import { rateLimitByUser } from './helpers/rate-limit'

// Only the owner sees these opens. Publishing the badge requires a separate
// claim-trophy call. The conditional update serializes repeat opens.
export const recordLearnStep: APIHandler<'record-learn-step'> =
  rateLimitByUser<'record-learn-step'>(
    async ({ step }, auth) => {
      if (!starterTrophiesLaunched()) return
      const changed = await createSupabaseDirectClient().oneOrNone(
        `update private_users
         set data = jsonb_set(data, '{learnSteps}',
           coalesce(data->'learnSteps', '[]'::jsonb) || jsonb_build_array($2::text))
         where id = $1 and not coalesce(data->'learnSteps' ? $2::text, false)
           and ($2::text <> 'loan-chest' or exists (
             select 1 from users where id = $1
               and created_time <= now() - $3::int * interval '1 millisecond'
           ))
         returning id`,
        [auth.uid, step, LOAN_CHEST_AGE_MS]
      )
      if (changed) broadcastUpdatedPrivateUser(auth.uid)
    },
    { maxCalls: 10 }
  )
