import { randomUUID, timingSafeEqual } from 'node:crypto'
import { APIError } from 'common/api/utils'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { Contract, isMultiCpmm, Sports } from 'common/contract'
import { User } from 'common/user'
import { isEqual } from 'lodash'
import {
  NBA_CORRECTION_WINDOW_MS,
  nbaFirstResolution,
} from 'shared/bdl/nba-result-watch'
import {
  sportsCorrectionTarget,
  sportsRecordedResult,
  SportsObservation,
  SportsResult,
  sameSportsOutcome,
  sportsPayoutArgs,
} from 'shared/bdl/sports-result'
import {
  enqueueSportsResolutionNotice,
  deliverSportsResolutionNotices,
} from 'shared/bdl/sports-resolution-notices'
import { sportsCreator } from 'shared/odds-markets'
import { getResolutionEditKey } from 'shared/resolution-edit-key'
import { resolveMarketHelper } from 'shared/resolve-market-helpers'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { getContract, log } from 'shared/utils'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { createCommentOnContractInternal } from './create-comment'
import { APIHandler } from './helpers/endpoint'
import { unresolveInTransaction } from './unresolve'

type Correction = {
  commentId: string
  previous: SportsResult
  target: SportsResult
  observation: SportsObservation
}

type WatchedContract = Contract &
  Partial<Sports> & {
    sportsFirstResolutionTime?: number
    sportsCorrectionObservation?: SportsObservation
    sportsPendingCorrection?: Correction
  }

const lockedContract = async (tx: SupabaseTransaction, id: string) => {
  await tx.oneOrNone('select id from contracts where id=$1 for update', [id])
  return (await getContract(tx, id)) as WatchedContract | undefined
}

export function correctionText(previous: SportsResult, target: SportsResult) {
  const prefix =
    'Correction: the original result was misrecorded and has been corrected. '
  if (target.outcome === 'CANCEL')
    return (
      prefix +
      "The match didn't produce a result, so this market now resolves N/A."
    )
  const score = (r: SportsResult) => (r.score ? ' (' + r.score + ')' : '')
  const old =
    previous.outcome === 'CANCEL'
      ? 'The match was recorded as having no result'
      : previous.outcome === 'CHOOSE_MULTIPLE'
      ? 'A split result was recorded'
      : previous.name + ' was recorded as the winner' + score(previous)
  return (
    prefix +
    old +
    '; the official result is ' +
    target.name +
    score(target) +
    '. This market has been re-resolved to ' +
    target.name +
    '.'
  )
}

async function acceptObservation(
  tx: SupabaseTransaction,
  contract: WatchedContract,
  observation: SportsObservation
) {
  const {
    sportsHomeScore,
    sportsAwayScore,
    sportsLiveStatus,
    sportsLiveUpdatedTime,
    sportsLiveMinute,
    sportsScoreUpdatedTime,
  } = observation
  // A new read can arrive between undo, payout and comment. Leave it for the next pass.
  const clear = isEqual(contract.sportsCorrectionObservation, observation)
    ? ['sportsPendingCorrection', 'sportsCorrectionObservation']
    : ['sportsPendingCorrection']
  const score = {
    sportsHomeScore,
    sportsAwayScore,
    sportsLiveStatus,
    sportsLiveUpdatedTime,
    sportsLiveMinute,
    sportsScoreUpdatedTime,
    ...(observation.sportsOfficialWinner
      ? { sportsOfficialWinner: observation.sportsOfficialWinner }
      : {}),
    sportsFinalObservation: observation,
  }
  await tx.none(
    'update contracts set data = (data - $2::text[]) || $3::jsonb where id=$1',
    [contract.id, clear, score]
  )
}

// Native undo withdraws trader payouts. Restore the distinct creator debit for each withdrawn N/A.
async function restoreCancellationBonuses(
  tx: SupabaseTransaction,
  id: string,
  creatorId: string,
  scope: { resolutionKey: string } | { pendingId: string }
) {
  // Each payout edit holds its pre-resolution contract, including the durable correction ID.
  // A native whole-market undo rekeys that edit. A never-paid intent has no matching edit.
  const debits = await tx.manyOrNone<{
    id: string
    bank: string
    amount: number
  }>(
    `select t.id, t.to_id as bank, t.amount::double precision as amount
       from contract_edits e join txns t on t.created_time=e.created_time
      where e.contract_id=$1 and (
          e.idempotency_key=$2 or e.idempotency_key='undone:' || e.id || ':' || $2
          or (e.data->'sportsPendingCorrection'->>'commentId'=$4
              and e.idempotency_key like 'undone:' || e.id || ':resolution:market:%'))
        and t.data->'data'->>'contractId'=$1 and t.from_id=$3
        and t.from_type='USER' and t.to_type='BANK' and t.token='M$'
        and t.category='CANCEL_UNIQUE_BETTOR_BONUS'
        and not exists (select 1 from txns r where r.category='RESTORE_UNIQUE_BETTOR_BONUS'
          and r.to_id=$3 and r.data->'data'->>'revertsTxnId'=t.id)
      order by e.id`,
    [
      id,
      'resolutionKey' in scope ? scope.resolutionKey : null,
      creatorId,
      'pendingId' in scope ? scope.pendingId : null,
    ]
  )
  for (const debit of debits)
    await runTxnOutsideBetQueue(
      tx,
      {
        category: 'RESTORE_UNIQUE_BETTOR_BONUS',
        token: 'M$',
        fromType: 'BANK',
        fromId: debit.bank,
        toType: 'USER',
        toId: creatorId,
        amount: debit.amount,
        data: { contractId: id, revertsTxnId: debit.id },
      },
      false,
      () => {}
    )
}

async function prepareCorrection(
  pg: SupabaseDirectClient,
  id: string,
  creator: User
) {
  return pg.tx(async (tx) => {
    const c = await lockedContract(tx, id)
    if (!isSportsBdlEnabled() || !c || c.creatorId !== creator.id) return
    const pending = c.sportsPendingCorrection
    if (pending)
      await restoreCancellationBonuses(tx, id, creator.id, {
        pendingId: pending.commentId,
      })
    let previous = sportsRecordedResult(c)
    if (
      pending &&
      (!c.isResolved || sameSportsOutcome(previous, pending.target))
    )
      return pending
    // A moderator may have paid a different result after our committed clawback.
    // Reconcile against the actual payout and retain the latest valid provider read.
    const observation = c.sportsCorrectionObservation ?? pending?.observation
    const target = sportsCorrectionTarget(c, observation)
    const first = (
      await tx.oneOrNone<{ first: number }>(
        `select (${nbaFirstResolution} #>> '{}')::double precision as first from contracts c where id=$1`,
        [id]
      )
    )?.first
    if (
      !observation ||
      !target ||
      !first ||
      observation.sportsLiveUpdatedTime < first ||
      observation.sportsLiveUpdatedTime > first + NBA_CORRECTION_WINDOW_MS
    )
      return
    // The native undo saves the complete paid state before clearing the result.
    // Only recover a matching whole-market undo after a fresh provider read.
    let paid = c
    if (!c.isResolved) {
      if (
        !c.lastUpdatedTime ||
        observation.sportsLiveUpdatedTime < c.lastUpdatedTime
      )
        return
      const undone = await tx.oneOrNone<{ data: WatchedContract }>(
        `select u.data from contract_edits u join contract_edits p on p.contract_id=u.contract_id
           and p.id < u.id and p.idempotency_key = 'undone:' || p.id || ':resolution:market:' || (u.data->>'resolutionTime')
         where u.contract_id=$1 and u.idempotency_key is null and u.data->'isResolved'='true'::jsonb
           and u.updated_keys @> array['isResolved','resolutionTime','closeTime']::text[]
         order by u.id desc limit 1`,
        [id]
      )
      if (
        !undone ||
        !isEqual(undone.data.sportsFundedAnswerIds, c.sportsFundedAnswerIds) ||
        !isEqual(sportsCorrectionTarget(undone.data, observation), target)
      )
        return
      paid = undone.data
      previous = sportsRecordedResult(paid)
    }
    if (!previous || !paid.resolutionTime || !paid.closeTime) return
    if (c.isResolved && sameSportsOutcome(previous, target)) {
      await acceptObservation(tx, c, observation)
      return
    }

    // Native admins can unresolve a legacy resolution with no keyed payout record.
    // The automated path only takes back an identifiable native resolution.
    const key = getResolutionEditKey(undefined, paid.resolutionTime)
    if (
      c.isResolved &&
      !(await tx.oneOrNone(
        'select id from contract_edits where contract_id=$1 and idempotency_key=$2',
        [id, key]
      ))
    )
      throw new Error('Missing native resolution edit for ' + id)

    if (previous.outcome === 'CANCEL')
      await restoreCancellationBonuses(tx, id, creator.id, {
        resolutionKey: key,
      })

    const next: Correction = {
      commentId: randomUUID(),
      previous,
      target,
      observation,
    }
    if (!isSportsBdlEnabled()) throw new Error('Sports payout disabled')
    if (c.isResolved)
      await unresolveInTransaction(tx, id, undefined, creator.id)
    // Unresolve normally moves the close time to now. Preserve the funded market's
    // already-past betting deadline and persist the work in the very same transaction.
    await tx.none(
      `update contracts set data = data || jsonb_build_object(
      'sportsPendingCorrection',$2::jsonb,'sportsFirstResolutionTime',$3::bigint,'closeTime',$4::bigint)
      where id=$1`,
      [id, next, first, paid.closeTime]
    )
    if (!isSportsBdlEnabled()) throw new Error('Sports payout disabled')
    return next
  })
}

function validPending(
  c: WatchedContract,
  pending: Correction,
  creatorId: string
) {
  return (
    isSportsBdlEnabled() &&
    c.creatorId === creatorId &&
    isEqual(c.sportsPendingCorrection, pending) &&
    isEqual(sportsCorrectionTarget(c, pending.observation), pending.target)
  )
}

export async function applySportsCorrection(
  pg: SupabaseDirectClient,
  id: string,
  creator: User
) {
  if (!isSportsBdlEnabled()) return
  const pending = await prepareCorrection(pg, id, creator)
  if (!pending) return
  const c = (await getContract(pg, id)) as WatchedContract | undefined
  if (!c || !isMultiCpmm(c) || !validPending(c, pending, creator.id)) return
  if (!c.isResolved) {
    await resolveMarketHelper(
      c,
      creator,
      creator,
      sportsPayoutArgs(pending.target),
      undefined,
      (current) => {
        if (!validPending(current as WatchedContract, pending, creator.id))
          throw new Error('Correction no longer applies to ' + id)
      }
    )
  }

  // The payout helper has its own transaction. On restart, a committed
  // payout reaches here without issuing it again. The comment and removal
  // of its durable intent commit together under the contract row lock.
  const posted = await pg.tx(async (tx) => {
    const current = await lockedContract(tx, id)
    if (
      !current ||
      !validPending(current, pending, creator.id) ||
      !current.isResolved ||
      !isMultiCpmm(current) ||
      !sameSportsOutcome(sportsRecordedResult(current), pending.target)
    )
      return
    const text = correctionText(pending.previous, pending.target)
    const comment = sameSportsOutcome(pending.previous, pending.target)
      ? undefined
      : await createCommentOnContractInternal(
          id,
          { uid: creator.id, creds: { kind: 'internal' } },
          {
            id: pending.commentId,
            content: {
              type: 'doc',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text }] },
              ],
            },
          },
          tx
        )
    await enqueueSportsResolutionNotice(
      tx,
      current,
      pending.commentId,
      pending.target
    )
    await acceptObservation(tx, current, pending.observation)
    return comment
  })
  if (posted) {
    log('[sports-correction] corrected ' + id + ' (' + pending.commentId + ')')
    await posted.continue()
  }
}

export const internalSportsCorrection: APIHandler<
  'internal-sports-correction'
> = async ({ apiSecret, contractId }) => {
  const secret = process.env.API_SECRET
  if (!secret) throw new APIError(500, 'API_SECRET is not configured.')
  const provided = Buffer.from(apiSecret)
  const expected = Buffer.from(secret)
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  )
    throw new APIError(403, 'Invalid API secret.')
  if (isSportsBdlEnabled()) {
    const pg = createSupabaseDirectClient()
    const creator = await sportsCreator()
    await applySportsCorrection(pg, contractId, creator)
    await deliverSportsResolutionNotices(pg, contractId, creator)
  }
  return { success: true }
}
