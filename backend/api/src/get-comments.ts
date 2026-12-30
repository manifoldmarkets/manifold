import { APIError, type APIHandler } from './helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getContractIdFromSlug } from 'shared/supabase/contracts'
import {
  getCommentsDirect,
  getPostAndContractComments,
} from 'shared/supabase/contract-comments'

export const getComments: APIHandler<'comments'> = async (props) => {
  const { userId, contractSlug } = props

  if (!props.contractId && !contractSlug && !userId) {
    throw new APIError(400, 'You must specify a contract or user')
  }
  const pg = createSupabaseDirectClient()
  const contractId =
    props.contractId ?? (await getContractIdFromSlug(pg, contractSlug))

  return await getCommentsDirect(pg, {
    ...props,
    contractId,
  })
}

export const getUserComments: APIHandler<'user-comments'> = async (props) => {
  const pg = createSupabaseDirectClient()

  return await getPostAndContractComments(pg, props)
}
