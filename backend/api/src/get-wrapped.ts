import { createSupabaseDirectClient } from 'shared/supabase/init'
import { withCurrentMarkets } from 'shared/supabase/wrapped-markets'
import { withWrappedPeers } from 'shared/supabase/wrapped-peers'
import { getStoredWrapped } from 'shared/supabase/wrapped-store'
import {
  APIError,
  APIHandler,
  requireSignedInSession,
} from './helpers/endpoint'

export const getWrapped: APIHandler<'get-wrapped'> = async ({ year }, auth) => {
  requireSignedInSession(auth, 'see your Wrapped')
  const pg = createSupabaseDirectClient()
  const job = getStoredWrapped(pg, auth.uid, year)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), 8000)
  })
  const result = await Promise.race([job, deadline]).finally(() =>
    clearTimeout(timer)
  )
  if (!result) {
    // typedEndpoint sends the response before awaiting this continuation.
    return {
      result: { status: 'pending' as const },
      continue: async () => {
        const outcome = await job
        if ('status' in outcome && outcome.status === 'failed')
          throw outcome.error
      },
    }
  }
  if ('status' in result && result.status === 'failed')
    throw new APIError(503, 'Couldn’t prepare Wrapped. Try again in a moment.')
  if ('status' in result) return result
  return withWrappedPeers(pg, auth.uid, await withCurrentMarkets(pg, result))
}
