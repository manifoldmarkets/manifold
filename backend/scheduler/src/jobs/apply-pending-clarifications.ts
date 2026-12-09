import { applyClarificationToContract } from 'shared/apply-clarification'
import { getActionBlock } from 'shared/helpers/action-bans'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getContract, log } from 'shared/utils'

export async function applyPendingClarifications() {
  const pg = createSupabaseDirectClient()

  // Get pending clarifications older than 1 hour
  const pendingClarifications = await pg.manyOrNone<{
    id: number
    contract_id: string
    comment_id: string
    data: { markdown: string }
    older_than_7_days: boolean
  }>(
    `select id, contract_id, comment_id, data,
            created_time < now() - interval '7 days' as older_than_7_days
     from pending_clarifications
     where applied_time is null
       and cancelled_time is null
       and created_time < now() - interval '1 hour'
     order by created_time asc
     limit 500`,
    []
  )

  if (pendingClarifications.length === 0) {
    return
  }

  log(
    `Found ${pendingClarifications.length} pending clarifications to auto-apply`
  )

  for (const clarification of pendingClarifications) {
    try {
      const contract = await getContract(pg, clarification.contract_id)
      if (!contract) {
        log.error(`Contract not found for clarification ${clarification.id}`)
        // Mark as cancelled since contract doesn't exist
        await pg.none(
          `update pending_clarifications
           set cancelled_time = now()
           where id = $1`,
          [clarification.id]
        )
        continue
      }

      // Keep the clarification pending while its creator can't edit the market.
      // Give up once the clarification is more than 7 days old.
      const block = await getActionBlock(pg, contract.creatorId, 'updateMarket')
      if (block) {
        const reason = `creator of ${contract.slug} may not edit it (${block.kind})`
        if (clarification.older_than_7_days) {
          const { rowCount } = await pg.result(
            `update pending_clarifications
             set cancelled_time = now()
             where id = $1 and applied_time is null and cancelled_time is null`,
            [clarification.id]
          )
          if (rowCount)
            log(
              `Clarification ${clarification.id} cancelled after 7 days: ${reason}`
            )
        } else {
          log(`Clarification ${clarification.id} left pending: ${reason}`)
        }
        continue
      }

      // Apply the clarification
      await applyClarificationToContract(
        pg,
        contract,
        clarification.comment_id,
        clarification.data.markdown
      )

      // Mark as applied
      await pg.none(
        `update pending_clarifications
         set applied_time = now()
         where id = $1`,
        [clarification.id]
      )

      log(
        `Auto-applied clarification ${clarification.id} to contract ${contract.slug}`
      )
    } catch (e) {
      log.error(`Error auto-applying clarification ${clarification.id}:`, { e })
    }
  }
}
