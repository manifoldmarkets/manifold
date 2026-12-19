import { SupabaseTransaction } from './supabase/init'
import { getContract } from './utils'

export async function getConditionalChildren(
  tx: SupabaseTransaction,
  sourceId: string
) {
  const rows = await tx.manyOrNone<{ id: string }>(
    `select id from contracts where data->'condition'->>'contractId' = $1
      order by id for update`,
    [sourceId]
  )
  return Promise.all(rows.map(({ id }) => getContract(tx, id)))
}
