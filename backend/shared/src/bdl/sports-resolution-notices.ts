import { MarketContract, isMultiCpmm } from 'common/contract'
import { groupPayoutsByUser } from 'common/payouts'
import { User } from 'common/user'
import { keyBy, pick } from 'lodash'
import { sendContractResolvedNotifications } from '../create-notification'
import { getContractMetricsForContract } from '../helpers/user-contract-metrics'
import { getPayoutInfo } from '../resolve-market-helpers'
import { getResolutionEditKey } from '../resolution-edit-key'
import type {
  SupabaseDirectClient,
  SupabaseTransaction,
} from '../supabase/init'
import { getContractAndMetricsAndLiquidities } from '../utils'
import { SportsResult, sportsPayoutArgs } from './sports-result'

type Notice = {
  contract: MarketContract
  outcome: string
  resolutionData: Parameters<typeof sendContractResolvedNotifications>[7]
}

export async function enqueueSportsResolutionNotice(
  tx: SupabaseTransaction,
  contract: MarketContract,
  commentId: string,
  target: SportsResult
) {
  if (!contract.resolutionTime || !isMultiCpmm(contract))
    throw Error('Expected a committed native resolution')
  // The keyed edit preserves the exact pools and open answers before the payout.
  // Reuse the native gross payout calculation for the notification displayed to
  // each trader. The normal notice excludes loan deductions.
  const { data: before } = await tx.one<{ data: MarketContract }>(
    'select data from contract_edits where contract_id=$1 and idempotency_key=$2',
    [contract.id, getResolutionEditKey(undefined, contract.resolutionTime)]
  )
  const { contractMetrics, liquidities } =
    await getContractAndMetricsAndLiquidities(tx, before, undefined)
  const { outcome, resolutions } = sportsPayoutArgs(target)
  const { payoutsWithoutLoans } = getPayoutInfo(
    outcome,
    before,
    resolutions,
    undefined,
    undefined,
    contractMetrics,
    liquidities
  )
  const metrics = await getContractMetricsForContract(tx, contract.id, null)
  const payload: Notice = {
    contract,
    outcome,
    resolutionData: {
      userIdToContractMetric: keyBy(
        metrics
          .filter((m) => m.answerId == null)
          .map((m) => pick(m, ['userId', 'invested', 'profit'])),
        'userId'
      ),
      userPayouts: groupPayoutsByUser(payoutsWithoutLoans),
      creatorPayout: 0,
      resolutionProbability: contract.resolutionProbability,
      resolutions,
    },
  }
  await tx.none(
    'insert into sports_resolution_notices(comment_id,contract_id,payload) values($1,$2,$3)',
    [commentId, contract.id, payload]
  )
}

export async function deliverSportsResolutionNotices(
  pg: SupabaseDirectClient,
  contractId: string,
  creator: User
) {
  await pg.tx(async (tx) => {
    const notice = await tx.oneOrNone<{ comment_id: string; payload: Notice }>(
      `select comment_id,payload from sports_resolution_notices where comment_id=(
         select comment_id from sports_resolution_notices where contract_id=$1
         order by created_time,comment_id limit 1
       ) for update skip locked`,
      [contractId]
    )
    if (!notice) return
    const { contract, outcome, resolutionData } = notice.payload
    await sendContractResolvedNotifications(
      contract,
      creator,
      creator,
      outcome,
      undefined,
      undefined,
      undefined,
      resolutionData,
      notice.comment_id
    )
    await tx.none('delete from sports_resolution_notices where comment_id=$1', [
      notice.comment_id,
    ])
  })
}
