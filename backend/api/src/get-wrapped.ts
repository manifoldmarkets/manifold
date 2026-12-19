import { APIHandler, requireSignedInSession } from './helpers/endpoint'
import { EPSILON } from 'common/util/math'
import { tradingCalendar, wrappedPeriod } from 'common/wrapped'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { WrappedRow, WRAPPED_QUERY } from 'shared/supabase/wrapped'

export const getWrapped: APIHandler<'get-wrapped'> = async ({ year }, auth) => {
  requireSignedInSession(auth, 'see your Wrapped')
  const period = wrappedPeriod(year)
  const pg = createSupabaseDirectClient()
  const { daily, ...stats } = await pg.one<WrappedRow>(WRAPPED_QUERY, {
    user: auth.uid,
    ...period,
    epsilon: EPSILON,
  })
  return { ...stats, ...tradingCalendar(daily), year, end: period.end }
}
