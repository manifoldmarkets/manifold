import { APIError } from 'common/api/utils'
import { HOUR_MS } from 'common/util/time'
import { createSingleFlightCache } from 'shared/helpers/single-flight-cache'
import { createSupabaseDirectClient } from 'shared/supabase/init'

export class MissingProfileError extends APIError {}

// Only remember successful reads. A signup must work on the very next request.
const profiles = createSingleFlightCache<void>({
  maxEntries: 100_000,
  ttlMs: HOUR_MS,
})

export const requireProfile = (uid: string) =>
  profiles.get(uid, async () => {
    const pg = createSupabaseDirectClient()
    const row = await pg.oneOrNone('select 1 from users where id = $1', [uid])
    if (!row) {
      throw new MissingProfileError(403, 'Finish creating your account first.')
    }
  })
