import { LEARN_STEPS_ENABLED } from 'common/learn-steps'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUpdatedPrivateUser } from 'shared/websockets/helpers'
import { APIHandler } from './helpers/endpoint'
import { rateLimitByUser } from './helpers/rate-limit'

// These opens are private, self-reported progress. They never enter the
// claim, prize or profile pin paths. The conditional update serializes taps.
export const recordLearnStep: APIHandler<'record-learn-step'> =
  rateLimitByUser<'record-learn-step'>(
    async ({ step }, auth) => {
      if (!LEARN_STEPS_ENABLED) return
      const changed = await createSupabaseDirectClient().oneOrNone(
        `update private_users
       set data = jsonb_set(data, '{learnSteps}',
         coalesce(data->'learnSteps', '[]'::jsonb) || jsonb_build_array($2::text))
       where id = $1 and not coalesce(data->'learnSteps' ? $2::text, false)
       returning id`,
        [auth.uid, step]
      )
      if (changed) broadcastUpdatedPrivateUser(auth.uid)
    },
    { maxCalls: 10 }
  )
