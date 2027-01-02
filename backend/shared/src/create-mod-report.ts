import { createSupabaseDirectClient } from './supabase/init'
import type { ContractComment } from 'common/src/comment'
import { getContract } from './utils'
import { APIError } from 'common/api/utils'

export const insertModReport = async (comment: ContractComment) => {
  const { id: comment_id, contractId: contract_id, userId: user_id } = comment

  const pg = createSupabaseDirectClient()
  const contract = await getContract(pg, contract_id)
  const creator_username = contract?.creatorUsername

  if (!creator_username) {
    throw new APIError(
      404,
      `Creator username not found for contract: ${contract_id}`
    )
  }

  // Written with the direct client: mod_reports is closed to the REST roles.
  await pg.none(
    `insert into mod_reports (comment_id, contract_id, user_id, status, mod_note)
    values ($1, $2, $3, 'new', '')`,
    [comment_id, contract_id, user_id]
  )
}
