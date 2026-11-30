import { sortBy, uniq } from 'lodash'
import { getNewLiquidityProvision } from 'common/add-liquidity'
import { Answer } from 'common/answer'
import { APIError } from 'common/api/utils'
import {
  Contract,
  CPMMContract,
  isMultiCpmm,
  MultiContract,
} from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import {
  getCommittedLiquidityWithdrawalSwitches,
  getLiquidityWithdrawalPlan,
  LiquidityWithdrawalPlan,
  LiquidityWithdrawalRefusal,
  LiquidityWithdrawalRequest,
  LiquidityWithdrawalSwitches,
} from 'common/liquidity-withdrawal'
import { getPendingWriteSlack } from 'common/liquidity-units'
import { LOAN_DAILY_INTEREST_RATE } from 'common/loans'
import { convertLiquidity } from 'common/supabase/liquidity'
import { formatMoneyWithDecimals } from 'common/util/format'
import { sumExactlyIfPossible } from 'common/util/math'
import { takeOffPending } from 'shared/helpers/liquidity-shares'
import { createLiquidityReturnedNotifications } from 'shared/notifications/create-liquidity-returned-notifications'
import { updateAnswers } from 'shared/supabase/answers'
import { updateContract } from 'shared/supabase/contracts'
import { SupabaseTransaction } from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { broadcastUserUpdates, UserUpdate } from 'shared/supabase/users'
import { FieldVal } from 'shared/supabase/utils'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { getContract, getUser, log } from 'shared/utils'
import {
  broadcastNewSubsidy,
  broadcastUpdatedAnswers,
  broadcastUpdatedContract,
} from 'shared/websockets/helpers'

// A withdrawal of a market's liquidity, in the caller's transaction: the API
// endpoint (backend/api/src/remove-liquidity.ts) and the sports kickoff job
// both run it. The amounts all come from getLiquidityWithdrawalPlan
// (common/src/liquidity-withdrawal.ts), worked out here from the market as
// it is under its lock.

// Merged into the provisions and txns a withdrawal writes for the providers
// it pays, and into nothing else: not the add rows whose pending liquidity
// it lowers, which belong to their adds.
export type LiquidityWithdrawalProvisionData = {
  // The kickoff job's action. A second withdrawal with the same key on the
  // market is refused.
  kickoffActionKey?: string
}

export type LiquidityWithdrawalWritten = {
  ok: true
  // The plan it carried out, from the state read under the lock.
  plan: LiquidityWithdrawalPlan
  // The market as it was read, before the withdrawal.
  contract: Contract
  // Everyone paid, in order of user id: one REMOVE_SUBSIDY credit and one
  // provision each.
  providers: {
    userId: string
    credit: number
    // Of the credit, their own pending liquidity coming back.
    ownPending: number
    // The LP shares burned (0 before LP shares, or for pending alone).
    sharesBurned: number
    provisionId: string
    txnId: string
  }[]
  // The provisions written, in the same order.
  provisions: LiquidityProvision[]
  // The add rows whose pending liquidity was lowered.
  pendingRows: { id: string; userId: string; before: number; after: number }[]
  // Broadcasts and notifications, for the caller to run once it has
  // committed. Not run, nothing was announced.
  postCommit: () => Promise<void>
}

export type LiquidityWithdrawalRefused = LiquidityWithdrawalRefusal

const refuse = (
  code: LiquidityWithdrawalRefusal['code'],
  message: string,
  status: LiquidityWithdrawalRefusal['status'] = 403
): LiquidityWithdrawalRefusal => ({ ok: false, code, status, message })

// Withdraws for `userId` from `contractId`, as `request` asks, inside `tx`.
// Its first statement takes the market's row lock (as bets, adds, the
// drizzle and unresolving do), held until the caller commits; taking it
// again in the same transaction is a no-op. The answers' rows are locked
// next, so nothing that writes them without the market's lock can change
// what is read. A refusal is returned as data, with nothing written: the
// caller decides whether to throw. Anything else that goes wrong throws,
// and the caller's transaction should roll back.
//
// Run it in a SERIALIZABLE transaction (runTransactionWithRetries), as the
// endpoint does: with the locks the reads are current under READ COMMITTED
// too, but the credits' balance updates are increments either way.
export const removeContractLiquidityInTx = async (
  tx: SupabaseTransaction,
  args: {
    contractId: string
    userId: string
    request: LiquidityWithdrawalRequest
    provisionData?: LiquidityWithdrawalProvisionData
    // As committed (contract.ts) unless given: the kickoff job's dry run
    // evaluates with both on.
    switches?: LiquidityWithdrawalSwitches
  }
): Promise<LiquidityWithdrawalWritten | LiquidityWithdrawalRefused> => {
  const { contractId, userId, request } = args
  const provisionData = args.provisionData ?? {}
  const switches = args.switches ?? getCommittedLiquidityWithdrawalSwitches()

  // The market's row first, in a statement of its own, so that every read
  // below sees what was committed before it, and nothing that writes the
  // row can come in between: a bet, the drizzle, an add, a resolution or
  // an unresolve that writes it after this waits for the caller to commit,
  // and one that wrote it first makes a SERIALIZABLE caller start over.
  const locked = await tx.oneOrNone(
    `select 1 from contracts where id = $1 for update`,
    [contractId]
  )
  if (!locked) return refuse('not-found', 'Contract not found', 404)
  await tx.manyOrNone(
    `select 1 from answers where contract_id = $1 order by id for update`,
    [contractId]
  )
  if (provisionData.kickoffActionKey !== undefined) {
    const done = await tx.oneOrNone(
      `select 1 from contract_liquidity
      where contract_id = $1 and data->>'kickoffActionKey' = $2
      limit 1`,
      [contractId, provisionData.kickoffActionKey]
    )
    if (done)
      return refuse(
        'already-withdrawn',
        `A withdrawal for ${provisionData.kickoffActionKey} is already recorded on this market`,
        409
      )
  }

  const user = await getUser(userId, tx)
  if (!user) return refuse('not-permitted', 'User not found', 404)
  if (user.userDeleted)
    return refuse('not-permitted', 'Your account has been deleted')
  const read = await readLiquidityWithdrawalPlan(tx, {
    contractId,
    userId,
    request,
    switches,
  })
  if (!read.ok) return read
  const { contract, plan } = read
  if (!plan.ok) return plan

  // Every provider's account has to be there to be paid. The credit below
  // wouldn't notice one that isn't (its CONTRACT -> USER check reads the
  // wrong result), and the provision that takes their part off them would
  // be written anyway. FOR KEY SHARE keeps the rows from being deleted
  // until this commits and blocks no balance update.
  const recipientIds = sortBy(plan.providers.map((p) => p.userId))
  const found = await tx.map(
    `select id from users where id = any($1) order by id for key share`,
    [recipientIds],
    (r: { id: string }) => r.id
  )
  const missing = recipientIds.filter((id) => !found.includes(id))
  if (missing.length > 0)
    throw new APIError(
      500,
      `Liquidity provider ${missing.join(', ')} of this market was not found`
    )

  // Every pending balance below is lowered in SQL, as the exact decimal it
  // is kept as less what leaves it, or set to 0 where all of it goes, as
  // branch A (#4391) wrote the market's: written back from a double, Ṁ1e16
  // less Ṁ1 is Ṁ1e16 again, and 0.3 less 0.1 is 0.19999999999999998. Never
  // below 0: what is taken off is worked out from the double a balance was
  // read as, which can be a rounding more than the decimal stored
  // (0.89999999999999998 is read as 0.9), and that comes out as 0
  // (takeOffPending, getPendingWriteSlack).
  // What leaves a bucket: finite for every finite part, a single part
  // being itself, and the plain sum where the parts are past what an exact
  // sum adds up (2^1000 and up).
  const takenFrom = (bucket: LiquidityWithdrawalPlan['buckets'][number]) => {
    const parts = [bucket.ownTaken, bucket.jointTaken].filter((x) => x !== 0)
    return parts.length === 1 ? parts[0] : sumExactlyIfPossible(parts)
  }

  // The add rows whose pending liquidity comes back, each from what it was
  // read as: under the lock nothing else writes them, so a row that has
  // changed means something wrote outside it, and nothing is paid. What it
  // was read as is a double, and what is stored can be the exact decimal a
  // decrement like this one left (99.66666666666666663, read as
  // 99.66666666666667): the two are the same to within 1e-12 of it, where
  // any write that changed it moves it by far more.
  for (const row of plan.pendingRows) {
    const updated = await tx.oneOrNone(
      `update contract_liquidity
      set data = jsonb_set(data, '{pending}', to_jsonb(
        case when $5 then 0::numeric
        else greatest(0::numeric,
          (data->>'pending')::numeric - $3::numeric) end))
      where contract_id = $1 and liquidity_id = $2
        and abs((data->>'pending')::numeric - $4::numeric)
          <= 1e-12 * greatest(1, abs($4::numeric))
        and ($5 or (data->>'pending')::numeric - $3::numeric >= -$6::numeric)
      returning liquidity_id`,
      [
        contractId,
        row.id,
        row.taken,
        row.before,
        row.after === 0,
        getPendingWriteSlack(row.before, row.taken),
      ]
    )
    if (!updated)
      throw new APIError(
        500,
        `Liquidity row ${row.id} changed while it was being withdrawn from`
      )
  }

  // The answers: their pools, if the withdrawal takes from them, as worked
  // out under the locks, in one bulk update (every answer gets the same
  // fields); then the own pending liquidity of each that gives some up.
  // Announced after the commit.
  let answerUpdates: (Partial<Answer> & { id: string })[] = []
  if (isMultiCpmm(contract)) {
    const pools = Object.fromEntries(
      (plan.after.answers ?? []).map((a) => [a.id, a])
    )
    const answerBuckets = plan.buckets.flatMap((b) =>
      b.answerId === undefined ? [] : [{ ...b, answerId: b.answerId }]
    )
    const bucketTaken = Object.fromEntries(
      answerBuckets.map((b) => [b.answerId, b.before - b.after])
    )
    const lowered = answerBuckets.filter(
      (b) => takenFrom(b) > 0 || b.after !== b.before
    )
    const changes = plan.after.answers !== undefined || lowered.length > 0
    // What an answer's own pending liquidity gave up comes off its
    // liquidity too, as an add to it added there.
    const totals = contract.answers.every((a) =>
      Number.isFinite(a.totalLiquidity)
    )
    if (changes) {
      answerUpdates = contract.answers.map((a) => ({
        id: a.id,
        ...(plan.after.answers !== undefined
          ? {
              poolYes: pools[a.id].poolYes,
              poolNo: pools[a.id].poolNo,
              p: pools[a.id].p,
              prob: pools[a.id].prob,
            }
          : {}),
        ...(totals
          ? { totalLiquidity: a.totalLiquidity - (bucketTaken[a.id] ?? 0) }
          : {}),
      }))
      if (plan.after.answers !== undefined || totals)
        await updateAnswers(tx, contractId, answerUpdates, {
          broadcast: false,
        })
      const subsidyPools: { [answerId: string]: number } = {}
      for (const b of lowered)
        subsidyPools[b.answerId] = await takeOffPending(
          tx,
          contractId,
          b.answerId,
          { taken: takenFrom(b), read: b.before, all: b.after === 0 }
        )
      answerUpdates = answerUpdates.map((u) =>
        u.id in subsidyPools ? { ...u, subsidyPool: subsidyPools[u.id] } : u
      )
    }
  }

  // The market's own pending liquidity, and a binary market's pool.
  const marketBucket = plan.buckets.find((b) => b.answerId === undefined)
  if (marketBucket)
    await takeOffPending(tx, contractId, undefined, {
      taken: takenFrom(marketBucket),
      read: marketBucket.before,
      all: marketBucket.after === 0,
    })
  const updated = await updateContract(
    tx,
    contractId,
    {
      totalLiquidity: FieldVal.increment(-plan.amountPlanned),
      ...(plan.after.pool && contract.mechanism === 'cpmm-1'
        ? { pool: plan.after.pool, p: plan.after.p }
        : {}),
    },
    { broadcast: false }
  )
  const changed = [
    'subsidyPool',
    'totalLiquidity',
    ...(plan.after.pool && contract.mechanism === 'cpmm-1'
      ? ['pool', 'p']
      : []),
  ]
  const contractUpdate = {
    id: contractId,
    ...Object.fromEntries(
      changed.map((k) => [
        k,
        (updated as unknown as Record<string, unknown>)[k] ?? null,
      ])
    ),
  }

  // One credit and one provision for each provider paid. Balance updates
  // are kept to announce once this commits, from this attempt only: one
  // that fails to serialize and starts over announced nothing.
  const userUpdates: UserUpdate[] = []
  const providers: LiquidityWithdrawalWritten['providers'] = []
  const provisions: LiquidityProvision[] = []
  const txnData =
    Object.keys(provisionData).length > 0 ? { data: provisionData } : {}
  for (const provider of plan.providers) {
    // Outside the bets queue: this transaction holds the market's row, and
    // a bet waiting in the queue's slot for the market can be the one
    // waiting for that row, which neither would ever give up. These are
    // credits, increments to the providers' rows, so they need no place in
    // the queue, and Postgres sees any wait on those rows.
    const txn = await runTxnOutsideBetQueue(
      tx,
      {
        fromType: 'CONTRACT',
        fromId: contractId,
        toType: 'USER',
        toId: provider.userId,
        category: 'REMOVE_SUBSIDY',
        amount: provider.credit,
        token: contract.token === 'CASH' ? 'CASH' : 'M$',
        ...txnData,
      },
      false,
      (updates) => userUpdates.push(...updates)
    )
    const provision = convertLiquidity(
      await insertLiquidity(tx, {
        ...getNewLiquidityProvision(
          provider.userId,
          provider.row.amount,
          contract as CPMMContract | MultiContract
        ),
        ...(provider.row.shares !== undefined
          ? { shares: provider.row.shares }
          : {}),
        ...(provider.userId !== userId ? { withdrawnBy: userId } : {}),
        ...provisionData,
      })
    )
    provisions.push(provision)
    providers.push({
      userId: provider.userId,
      credit: provider.credit,
      ownPending: provider.ownPending,
      sharesBurned: provider.sharesBurned,
      provisionId: provision.id,
      txnId: txn.id,
    })
  }

  log(
    'removed subsidy of',
    formatMoneyWithDecimals(plan.amountPlanned),
    'from',
    contract.slug,
    'returned to',
    provisions.length,
    'providers'
  )

  const returned = provisions.filter((l) => l.userId !== userId)
  return {
    ok: true,
    plan,
    contract,
    providers,
    provisions,
    pendingRows: plan.pendingRows.map(({ id, userId, before, after }) => ({
      id,
      userId,
      before,
      after,
    })),
    postCommit: async () => {
      broadcastUpdatedContract(contract.visibility, contractUpdate)
      broadcastUserUpdates(userUpdates)
      if (answerUpdates.length > 0)
        broadcastUpdatedAnswers(contractId, answerUpdates)
      broadcastNewSubsidy(contractId, contract.visibility, -plan.amountPlanned)
      await createLiquidityReturnedNotifications(contract, user, returned)
    },
  }
}

// The market, its rows and the plan of a withdrawal from them, read in
// `tx` as the withdrawal reads them (removeContractLiquidityInTx, under the
// market's lock) or its preview does (in a snapshot, with no lock): the
// same rows, and the same bound on the providers' own positions.
export const readLiquidityWithdrawalPlan = async (
  tx: SupabaseTransaction,
  args: {
    contractId: string
    userId: string
    request: LiquidityWithdrawalRequest
    switches: LiquidityWithdrawalSwitches
  }
): Promise<
  | {
      ok: true
      contract: Contract
      plan: LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal
    }
  | LiquidityWithdrawalRefusal
> => {
  const { contractId, userId, request, switches } = args
  const contract = await getContract(tx, contractId)
  if (!contract) return refuse('not-found', 'Contract not found', 404)
  const liquidities = await tx.map(
    `select * from contract_liquidity where contract_id = $1`,
    [contractId],
    convertLiquidity
  )
  const largestPosition = await getProvidersLargestPosition(
    tx,
    contractId,
    uniq(liquidities.map((l) => l.userId))
  )
  const plan = getLiquidityWithdrawalPlan(
    { contract, liquidities, userId, largestPosition },
    request,
    switches
  )
  return { ok: true, contract, plan }
}

// The largest of these providers' own trading positions on the market,
// which settlement adds to their liquidity payout in one sum: shares, what
// they invested and sold (a cancellation pays the difference), and loans,
// margin loans twice for the interest settlement charges on them (0.03% a
// day, so twice covers about 9 years of it) plus the interest already
// accrued. With the most the pools pay and what a cancellation refunds, it
// bounds every amount a provider can be credited
// (liquiditySettlementRoundsExactly). Read under the market's lock, so no
// bet moves them before the caller commits.
export const getProvidersLargestPosition = async (
  tx: SupabaseTransaction,
  contractId: string,
  userIds: string[]
) =>
  await tx.one(
    `select coalesce(max(scale), 0) as scale from (
       select m.user_id,
         sum(
           abs(coalesce(m.total_shares_yes, 0))
           + abs(coalesce(m.total_shares_no, 0))
           + abs(m.loan) + 2 * abs(m.margin_loan)
           + abs(coalesce((m.data->>'totalAmountInvested')::numeric, 0))
           + abs(coalesce((m.data->>'totalAmountSold')::numeric, 0))
         ) + coalesce((
           select sum(abs(l.loan_day_integral)) from user_contract_loans l
           where l.contract_id = $1 and l.user_id = m.user_id
         ), 0) * $3 as scale
       from user_contract_metrics m
       where m.contract_id = $1 and m.user_id = any($2)
       group by m.user_id
     ) as positions`,
    [contractId, userIds, LOAN_DAILY_INTEREST_RATE],
    (r: { scale: string | number | null }) => Number(r.scale ?? 0)
  )
