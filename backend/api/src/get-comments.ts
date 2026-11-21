import { APIError, type APIHandler } from './helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getContractFromSlugSupabase } from 'shared/utils'
import {
  getCommentsDirect,
  getPostAndContractComments,
} from 'shared/supabase/contract-comments'

export const getComments: APIHandler<'comments'> = async (props) => {
  const { userId, contractSlug } = props

  if (!props.contractId && !contractSlug && !userId) {
    throw new APIError(400, 'You must specify a contract or user')
  }
  const contractId =
    props.contractId ?? (await getContractFromSlugSupabase(contractSlug!))?.id
  const pg = createSupabaseDirectClient()

  return await getCommentsDirect(pg, {
    ...props,
    contractId,
    // Asked for by market, the caller has that market's link. Asked for by
    // user alone, the answer is a list, and unlisted markets stay out of it.
    publicMarketsOnly: !contractId,
  })
}

export const getUserComments: APIHandler<'user-comments'> = async (props) => {
  const pg = createSupabaseDirectClient()

  return await getPostAndContractComments(pg, props)
}
