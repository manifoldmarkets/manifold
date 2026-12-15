import { createPendingAnswerReviewedNotification } from 'shared/notifications/create-pending-answer-notifications'
import { refundPendingAnswer } from 'shared/pending-answers'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'

const BATCH_SIZE = 100

export async function refundPendingAnswers() {
  const pg = createSupabaseDirectClient()
  let cursor = 0
  while (true) {
    const candidates = await pg.manyOrNone<{ id: number; contract_id: string }>(
      `select p.id, p.contract_id
       from pending_answers p join contracts c on c.id = p.contract_id
       where p.status = 'pending' and p.id > $1
         and (p.expires_time <= now() or c.close_time <= now() or c.deleted
              or c.resolution is not null or c.resolution_time is not null)
       order by p.id limit $2`,
      [cursor, BATCH_SIZE]
    )
    for (const { id, contract_id: contractId } of candidates) {
      // Even a permanently failing row can't hide later holds from this run.
      cursor = id
      try {
        const refund = await pg.tx((tx) =>
          refundPendingAnswer(
            tx,
            { contractId, pendingAnswerId: id },
            (state) => {
              if (state.deleted)
                return { status: 'cancelled', reason: 'market_deleted' }
              if (state.resolved)
                return { status: 'cancelled', reason: 'market_resolved' }
              if (state.closed)
                return { status: 'cancelled', reason: 'market_closed' }
              if (state.expired) return { status: 'expired', reason: 'expired' }
              return undefined
            }
          )
        )
        if (refund && 'reason' in refund.decision)
          await createPendingAnswerReviewedNotification(
            refund.answer,
            refund.decision
          )
      } catch (error) {
        log.error(`Pending answer ${id} refund or notification failed`, {
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (candidates.length < BATCH_SIZE) return
  }
}
