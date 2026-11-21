import { APIHandler } from 'api/helpers/endpoint'
import {
  canListUnlistedMarketsOf,
  keepSignedInAnswerOutOfSharedCache,
} from 'api/helpers/unlisted-markets'
import { convertContract } from 'common/supabase/contracts'
import { MAX_WATCHED_MARKETS } from 'common/watched-markets'
import { createSupabaseDirectClient } from 'shared/supabase/init'

export const getWatchedMarkets: APIHandler<'get-watched-markets'> = async (
  props,
  auth,
  req
) => {
  const { userId, term, limit, offset } = props
  const pg = createSupabaseDirectClient()
  // Anyone can ask for any user's watchlist. Only that user (and admins) get
  // the unlisted markets on it; the count follows the same rule.
  keepSignedInAnswerOutOfSharedCache(req, auth)
  const publicOnlySql = canListUnlistedMarketsOf(auth, userId)
    ? ''
    : `and c.visibility = 'public'`

  const cleanTerm = term?.trim()
  const { total_count: totalCount } = cleanTerm
    ? await pg.one<{ total_count: number }>(
        `select count(*)::int as total_count
         from (
           select 1
           from contract_follows cf
           join contracts c on c.id = cf.contract_id
           where cf.follow_id = $1
             and c.question ilike '%' || $2 || '%'
             ${publicOnlySql}
           limit $3
         ) t`,
        [userId, cleanTerm, MAX_WATCHED_MARKETS]
      )
    : publicOnlySql
    ? await pg.one<{ total_count: number }>(
        `select count(*)::int as total_count
         from contract_follows cf
         join contracts c on c.id = cf.contract_id
         where cf.follow_id = $1
           ${publicOnlySql}`,
        [userId]
      )
    : await pg.one<{ total_count: number }>(
        `select count(*)::int as total_count
         from contract_follows
         where follow_id = $1`,
        [userId]
      )

  if (offset >= MAX_WATCHED_MARKETS || limit === 0) {
    return { contracts: [], totalCount }
  }

  const effectiveLimit = Math.min(limit, MAX_WATCHED_MARKETS - offset)
  const contracts = await pg.map(
    `select c.data
     from contract_follows cf
     join contracts c on c.id = cf.contract_id
     where cf.follow_id = $1
       and ($2 is null or c.question ilike '%' || $2 || '%')
       ${publicOnlySql}
     order by cf.created_time desc
     limit $3 offset $4`,
    [userId, cleanTerm || null, effectiveLimit, offset],
    convertContract
  )

  return { contracts, totalCount }
}
