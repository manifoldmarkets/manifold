import { APIHandler } from 'api/helpers/endpoint'
import { convertTxn } from 'common/supabase/txns'
import { toPublicTxn } from 'common/public-txn'
import { millisToTs } from 'common/supabase/utils'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  from,
  limit,
  orderBy,
  renderSql,
  select,
  where,
} from 'shared/supabase/sql-builder'

export const getTxns: APIHandler<'txns'> = async (props) => {
  return await getTxnsMain(props)
}

type TxnsProps = {
  token?: string
  offset: number
  limit: number
  before?: number
  after?: number
  toId?: string
  fromId?: string
  category?: string
  ignoreCategories?: string[]
}

export const getTxnsMain = async (props: TxnsProps) => {
  const pg = createSupabaseDirectClient()
  return await pg.map(getTxnsSql(props), undefined, (row) =>
    toPublicTxn(convertTxn(row))
  )
}

// Newest first, whatever the filters. An index that ends in created_time
// gives that order without a sort: one each by sender, by recipient and by
// category (txns_category_created_time), and created_time alone for a time
// window with no other filter (txns_created_time).
export const getTxnsSql = (props: TxnsProps) => {
  const {
    token,
    offset,
    limit: limitValue,
    before,
    after,
    toId,
    fromId,
    category,
    ignoreCategories,
  } = props

  return renderSql(
    select('*'),
    from('txns'),

    token && where('token = ${token}', { token }),
    before && where('created_time < ${before}', { before: millisToTs(before) }),
    after && where('created_time > ${after}', { after: millisToTs(after) }),
    toId && where('to_id = ${toId}', { toId }),
    fromId && where('from_id = ${fromId}', { fromId }),
    category && where('category = ${category}', { category }),
    ignoreCategories && where('category not in ($1:list)', [ignoreCategories]),
    orderBy('created_time desc'),
    limit(limitValue, offset)
  )
}
