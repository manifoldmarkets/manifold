import type { APIResponse } from 'common/api/schema'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIError, type APIHandler } from './helpers/endpoint'

export const getMembershipHistory: APIHandler<
  'get-membership-history'
> = async ({ userId }, auth) => {
  if (userId !== auth.uid)
    throw new APIError(403, 'You can only view your own subscription history')

  const pg = createSupabaseDirectClient()
  return pg.manyOrNone<APIResponse<'get-membership-history'>[number]>(
    `select id, tier, kind, rail, amount_mana as "amountMana", status,
            floor(extract(epoch from created_time) * 1000)::float8 as "purchasedTime",
            floor(extract(epoch from period_start) * 1000)::float8 as "periodStart",
            floor(extract(epoch from period_end) * 1000)::float8 as "periodEnd"
       from membership_payments
      where user_id = $1
      order by created_time desc, id desc`,
    [auth.uid]
  )
}
