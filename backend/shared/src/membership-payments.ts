import { SUPPORTER_TIERS, TIER_ORDER } from 'common/supporter-config'
import { SupabaseTransaction } from './supabase/init'

// Record the debit or fully credited order in the checkout transaction.
export async function recordMembershipPayment(
  tx: SupabaseTransaction,
  payment: {
    userId: string
    entitlementId: string
    kind: 'start' | 'change' | 'renewal'
    amount: number
    // Stacked periods retain PostgreSQL's sub-millisecond timestamp text.
    periodStart: Date | string
    periodEnd: Date | string
    externalId: string
  }
) {
  const {
    userId,
    entitlementId,
    kind,
    amount,
    periodStart,
    periodEnd,
    externalId,
  } = payment
  const tier = TIER_ORDER.find((t) => SUPPORTER_TIERS[t].id === entitlementId)
  if (
    !tier ||
    !Number.isFinite(amount) ||
    !Number.isSafeInteger(amount) ||
    amount < 0 ||
    (amount === 0 && kind !== 'change')
  )
    throw new Error('Invalid membership payment')
  await tx.none(
    `insert into membership_payments (user_id, rail, tier, kind, amount_mana, period_start, period_end, external_id)
     values ($1, 'mana', $2, $3, $4, $5, $6, $7)`,
    [userId, tier, kind, amount, periodStart, periodEnd, externalId]
  )
}
