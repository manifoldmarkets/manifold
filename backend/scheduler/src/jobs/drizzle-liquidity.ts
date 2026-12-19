import {
  CPMMContract,
  CPMMMultiContract,
  isMultiCpmm,
  LP_UNITS_ENABLED,
  usesLpUnits,
} from 'common/contract'
import {
  DRIZZLE_PENDING_THRESHOLD,
  getLiquidityDeployPlan,
  getLiquidityPoolsAndBuckets,
  hasOwnPending,
  isWritableDeployPlan,
  LIQUIDITY_MAGNITUDE_LIMIT,
  LIQUIDITY_MAGNITUDE_WRITE_LIMIT,
} from 'common/liquidity-units'
import { exactSum } from 'common/util/math'
import { convertLiquidity } from 'common/supabase/liquidity'
import {
  insertLiquidityAdjustments,
  marketKeepsLpUnits,
  takeOffPending,
} from 'shared/helpers/liquidity-shares'
import { mapAsync } from 'common/util/promise'
import { APIError } from 'common/api/utils'
import {
  addCpmmLiquidity,
  addCpmmLiquidityFixedP,
  addCpmmMultiLiquidityAnswersSumToOne,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  canDeployCpmmMulti2Liquidity,
  addCpmmMultiLiquidityToAnswersIndependently,
  addCpmmMultiLiquidityToAnswersIndependentlyV2,
  getCpmmProbability,
  isDeepenableProb,
} from 'common/calculate-cpmm'
import { Answer, answerP } from 'common/answer'
import { formatMoneyWithDecimals } from 'common/util/format'
import { shuffle, sumBy } from 'lodash'
import {
  SupabaseDirectClient,
  SupabaseTransaction,
  createSupabaseDirectClient,
} from 'shared/supabase/init'
import { convertAnswer } from 'common/supabase/contracts'
import {
  getAnswerForUpdate,
  updateAnswer,
  updateAnswers,
} from 'shared/supabase/answers'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { getContract, log } from 'shared/utils'
import { updateContract } from 'shared/supabase/contracts'
import {
  broadcastUpdatedAnswers,
  broadcastUpdatedContract,
} from 'shared/websockets/helpers'
import { DRIZZLE_CHECK_LIFETIME_MS } from 'common/liquidity-drizzle'
import {
  DrizzledPool,
  DrizzlePriceSnapshot,
  getAnswerDrizzleWaitReason,
  getDrizzleLossWaitReason,
  getDrizzlePriceSnapshot,
  getDrizzleWaitReason,
} from 'shared/drizzle-price-snapshot'

// (GPnn labels cite machine-checked proofs: https://github.com/evand/manifold-math/tree/main/cpmm-multi-2/proofs)

// Markets with pending liquidity of their own, and markets that keep LP
// shares (usesLpUnits: here, linked cpmm-multi-2 ones) with pending
// liquidity in any open answer: on those, this phase deploys every bucket
// (drizzleUnitsMarket). And open markets with a row of its provider's own
// pending liquidity, however little: a row's last part takes what is
// left, so none waits on the threshold (getRowDeployAmount). The text form
// (->>) reads a JSON null pending pool as none, where a cast of the JSON
// value would fail the whole query.
//
// Each of the three parts has a partial index whose predicate is the part's
// own condition (migrations/2026121901_hot_query_indexes.sql). Change a
// condition here without the index and that part goes back to reading its
// whole table on every run.
export const MARKETS_WITH_PENDING_LIQUIDITY_SQL = `select id from contracts where (data->>'subsidyPool')::numeric > 1e-7
    union
    select c.id from contracts c
    where c.mechanism = 'cpmm-multi-2'
      and (c.data->>'shouldAnswersSumToOne')::boolean
      and c.resolution is null and c.resolution_time is null
      and exists (
        select 1 from answers a
        where a.contract_id = c.id and a.subsidy_pool > 1e-7
          and a.resolution is null
      )
      and ($1 or exists (
        select 1 from contract_liquidity l
        where l.contract_id = c.id and l.data ? 'shares'
      ))
    union
    select c.id from contracts c
    where c.resolution is null and c.resolution_time is null
      and exists (
        select 1 from contract_liquidity l
        where l.contract_id = c.id and l.data ? 'shares'
          and (l.data->>'pending')::numeric > 0
      )`

export const drizzleLiquidity = async () => {
  const pg = createSupabaseDirectClient()

  const data = await pg.manyOrNone<{ id: string }>(
    MARKETS_WITH_PENDING_LIQUIDITY_SQL,
    [LP_UNITS_ENABLED]
  )
  const contractIds = shuffle(data.map((doc) => doc.id))
  log('found', contractIds.length, 'markets to drizzle')

  // Markets and answers whose liquidity stays pending on this run because
  // their prices haven't settled (common/src/liquidity-drizzle.ts).
  let waiting = 0
  // Markets that keep LP shares, whose answers this phase drizzles too.
  const unitsMarkets = new Set<string>()

  // One market that can't be drizzled (a pool the add rejects, a deleted
  // contract) is logged and skipped, so it stops neither the rest nor the
  // per-answer phase below.
  await mapAsync(
    contractIds,
    async (cid) => {
      try {
        if (await drizzleMarket(pg, cid, unitsMarkets)) waiting++
      } catch (e) {
        log.error(`drizzleMarket failed for ${cid}`, { e })
      }
    },
    10
  )

  // A resolved answer has paid out its pool and its subsidy and never pays out
  // again, so nothing goes into it (see drizzleMarket). The answers of a
  // market that keeps LP shares were drizzled with it above, or wait with
  // it.
  const answers = (
    await pg.map(
      `select * from answers where subsidy_pool > 1e-7 and resolution is null`,
      [],
      convertAnswer
    )
  ).filter((a) => !unitsMarkets.has(a.contractId))

  log('found', answers.length, 'answers to drizzle')

  // Per-answer subsidies (from a per-answer addLiquidity, or an independent answer's share of a
  // whole-market add while it's outside 1%-99%) drizzle here, once every drizzleMarket above has
  // finished, so the two phases never contend. drizzleAnswer's row lock orders it with the API's
  // writes to the same answer (bets, per-answer adds, resolution). An answer's undrizzled
  // subsidy is paid out when it resolves.
  //
  // An answer that can't be drizzled is logged and skipped, like a market
  // above, once per market: a price check that kept failing would fail for
  // every answer of it, on every run.
  const failedMarkets = new Set<string>()
  await mapAsync(
    answers,
    async (answer) => {
      try {
        if (await drizzleAnswer(pg, answer.id)) waiting++
      } catch (e) {
        if (failedMarkets.has(answer.contractId)) return
        failedMarkets.add(answer.contractId)
        log.error(
          `drizzleAnswer failed for ${answer.id} of ${answer.contractId}`,
          { e }
        )
      }
    },
    10
  )

  if (waiting > 0)
    log('left', waiting, 'markets and answers pending until prices settle')
}

// Returns whether the market's pending liquidity was left where it is
// because its prices haven't settled. Adds the market to `unitsMarkets` if
// it keeps LP shares.
const drizzleMarket = async (
  pg: SupabaseDirectClient,
  contractId: string,
  unitsMarkets: Set<string>
) => {
  // What the attempt that committed decided, and what it announces once it
  // has: an open page refetches the providers' rows on hearing of the
  // pools, and before the commit it would read them as they were.
  let waitReason: string | undefined
  let waitingSlug: string | undefined
  let announce: (() => void)[] = []
  await runTransactionWithRetries(async (pgTrans) => {
    waitReason = undefined
    announce = []
    // The market's row first, as a bet and a new answer take it: from here
    // until this commits, nothing can change the market's prices. Then its
    // answers' rows, so that writing them later can't wait on another
    // transaction after the prices are checked.
    await pgTrans.oneOrNone(
      `select 1 from contracts where id = $1 for update`,
      [contractId]
    )
    await pgTrans.manyOrNone(
      `select 1 from answers where contract_id = $1 order by id for update`,
      [contractId]
    )
    // Liquidity goes in at the prices of the moment, so only while prices
    // going back to where they have been would cost it little
    // (common/src/liquidity-drizzle.ts). Where they have been is read now,
    // on every attempt, on a connection outside this transaction
    // (getDrizzlePriceSnapshot says why); the transaction checks the pools it
    // reads against that.
    const checkedAt = performance.now()
    const snapshot = await getDrizzlePriceSnapshot(pg, contractId)
    const fetched = await getContract(pgTrans, contractId)
    if (!fetched) throw new APIError(404, 'Contract not found.')
    const contract = fetched as CPMMContract | CPMMMultiContract

    const { subsidyPool, slug, uniqueBettorCount } = contract

    // Returns whether the liquidity waits, keeping why.
    const waits = (reason: string | undefined) => {
      waitReason = reason
      waitingSlug = slug
      return reason !== undefined
    }

    // A market that keeps LP shares: every bucket, a quarter of each add
    // at a time, issued shares at what the pools are worth now.
    if (
      usesLpUnits(contract) &&
      (await marketKeepsLpUnits(pgTrans, contractId))
    ) {
      unitsMarkets.add(contractId)
      waits(
        await drizzleUnitsMarket(
          pgTrans,
          contract,
          snapshot,
          checkedAt,
          announce
        )
      )
      return
    }

    if ((subsidyPool ?? 0) < 1e-7) return
    // Past the magnitude limit a double's rounding of a pool side can move
    // mana: what went in could differ from what came off pending. A market
    // past it keeps its pending, paid out at resolution (it can't be
    // withdrawn from either). The pools and answers' pending the run would
    // leave are checked against it too, below.
    const sides = isMultiCpmm(contract)
      ? contract.answers.flatMap((a) => [a.poolYes, a.poolNo])
      : [contract.pool.YES, contract.pool.NO]
    if (
      !(subsidyPool <= LIQUIDITY_MAGNITUDE_LIMIT) ||
      !sides.every((x) => Math.abs(x) <= LIQUIDITY_MAGNITUDE_LIMIT)
    ) {
      waits('the market is too large to add liquidity to exactly')
      return
    }
    if (waits(getDrizzleWaitReason(snapshot, contract))) return

    const r = Math.random()
    const v = (uniqueBettorCount ?? 0) < 50 ? 0.3 : 0.6
    const amount = subsidyPool <= 1 ? subsidyPool : r * v * subsidyPool

    if (isMultiCpmm(contract)) {
      // On an independent market, answers resolve one at a time, and a resolved
      // one has paid out its pool and its subsidy and never pays out again, so
      // any share of the subsidy sent there is lost to the providers. The whole
      // amount goes to the unresolved answers, as resolution splits the
      // contract's subsidy among them (resolveMarketHelper), and as the
      // per-answer add refuses a resolved answer.
      const answers = contract.answers.filter((a) => !a.resolution)
      if (!answers.length) {
        return
      }

      // cpmm-multi-2 markets take the lossless float-p subsidy: inject the mana into BOTH reserves
      // of each answer and let that answer's p absorb it, so each probability is preserved with no
      // discarded shares (the same move the binary CPMM makes in addCpmmLiquidity). Sum-to-one
      // keeps Σ prob = 1 as a consequence (GP6a); independent answers are each their own binary
      // market. This only DEEPENS an already-converted v2 market — drizzle NEVER converts a v1
      // market (conversion is gated to an explicit user addLiquidity, so the scheduler can't flip
      // fill semantics under resting orders; see migration policy). So any in-flight v1 subsidy
      // keeps draining through the frozen v1 fixed-p path below, unchanged.
      const isV2 = contract.mechanism === 'cpmm-multi-2'

      let answerUpdates: (Partial<Answer> & { id: string })[]
      // Each answer's pool as it is and as it would be with the subsidy in.
      let drizzledPools: DrizzledPool[]
      // Shares of the subsidy that independent answers outside 1%-99% hold as
      // their own pending subsidy.
      let pendingByAnswer: [string, number][] = []
      if (isV2) {
        const poolsByAnswer = Object.fromEntries(
          answers.map((a) => [
            a.id,
            { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
          ])
        )
        // With no answer inside 1%-99%, the subsidy waits.
        if (!canDeployCpmmMulti2Liquidity(poolsByAnswer)) return
        const independent = contract.shouldAnswersSumToOne
          ? undefined
          : addCpmmMultiLiquidityToAnswersIndependentlyV2(poolsByAnswer, amount)
        const newByAnswer =
          independent ??
          addCpmmMultiLiquidityAnswersSumToOneV2(poolsByAnswer, amount)
        pendingByAnswer = Object.entries(independent ?? {})
          .map(([answerId, { pendingSubsidy }]): [string, number] => [
            answerId,
            pendingSubsidy,
          ])
          .filter(([, pending]) => pending > 0)
        answerUpdates = Object.entries(newByAnswer)
          .slice(0, 50_000)
          .map(([answerId, { pool, p }]) => ({
            id: answerId,
            poolYes: pool.YES,
            poolNo: pool.NO,
            p,
            prob: getCpmmProbability(pool, p),
          }))
        drizzledPools = Object.entries(newByAnswer).map(
          ([answerId, { pool, p }]) => ({
            answerId,
            before: poolsByAnswer[answerId],
            after: { pool, p },
          })
        )
      } else {
        // cpmm-multi-1 (frozen v1): lossy fixed-p add, p pinned at 0.5.
        const poolsByAnswer = Object.fromEntries(
          answers.map((a) => [a.id, { YES: a.poolYes, NO: a.poolNo }])
        )
        const newPools = contract.shouldAnswersSumToOne
          ? addCpmmMultiLiquidityAnswersSumToOne(poolsByAnswer, amount)
          : addCpmmMultiLiquidityToAnswersIndependently(poolsByAnswer, amount)

        answerUpdates = Object.entries(newPools)
          .slice(0, 50_000)
          .map(([answerId, newPool]) => ({
            id: answerId,
            poolYes: newPool.YES,
            poolNo: newPool.NO,
            prob: getCpmmProbability(newPool, 0.5),
          }))
        drizzledPools = Object.entries(newPools).map(([answerId, newPool]) => ({
          answerId,
          before: { pool: poolsByAnswer[answerId], p: 0.5 },
          after: { pool: newPool, p: 0.5 },
        }))
      }

      // The part that goes into pools now, against where their prices have
      // been.
      const added = amount - sumBy(pendingByAnswer, ([, pending]) => pending)
      // An answer that takes none of it keeps its pool: not written, so an
      // answer in a state no pool can be written in doesn't stop the rest.
      // Only the pools written are held to the limit: an answer left as it
      // is, with a side at the limit, holds nothing up.
      const changedPools = drizzledPools.filter(
        ({ before, after }) => !isSamePool(before, after)
      )
      if (waits(tooLargeAfter(changedPools))) return
      // An answer outside 1%-99% takes its share as its own pending, which
      // the limit holds too: past it, that answer's own drizzle would never
      // take it.
      const pendingOf = Object.fromEntries(
        answers.map((a) => [a.id, a.subsidyPool ?? 0])
      )
      if (
        pendingByAnswer.some(
          ([answerId, pending]) =>
            !(
              Math.abs((pendingOf[answerId] ?? 0) + pending) <=
              LIQUIDITY_MAGNITUDE_WRITE_LIMIT
            )
        )
      ) {
        waits(
          "an answer's pending liquidity would be too large to keep exactly"
        )
        return
      }
      if (waits(getDrizzleLossWaitReason(snapshot, drizzledPools, added)))
        return
      if (waits(tookTooLong(checkedAt))) return

      const changed = new Set(changedPools.map(({ answerId }) => answerId))
      answerUpdates = answerUpdates.filter(({ id }) => changed.has(id))
      if (answerUpdates.length > 0) {
        await updateAnswers(pgTrans, contractId, answerUpdates, {
          broadcast: false,
        })
        const updates = answerUpdates
        announce.push(() => broadcastUpdatedAnswers(contractId, updates))
      }
      // Atomic, as drizzleAnswer read-modify-writes subsidy_pool in its own tx.
      // The broadcast above doesn't carry subsidyPool, so send each new pending
      // balance too, or open pages count it as active liquidity.
      const pendingUpdates: { id: string; subsidyPool: number }[] = []
      for (const [answerId, pending] of pendingByAnswer) {
        const row = await pgTrans.oneOrNone<{ subsidy_pool: number }>(
          `update answers set subsidy_pool = coalesce(subsidy_pool, 0) + $1
          where id = $2
          returning subsidy_pool`,
          [pending, answerId]
        )
        if (row)
          pendingUpdates.push({ id: answerId, subsidyPool: row.subsidy_pool })
      }
      announce.push(() => broadcastUpdatedAnswers(contractId, pendingUpdates))

      await updateContractAndAnnounce(
        pgTrans,
        contract.id,
        { subsidyPool: subsidyPool - amount },
        announce
      )
    } else {
      const { pool, p } = contract
      const { newPool, newP } = addCpmmLiquidity(pool, p, amount)

      if (!isFinite(newP)) {
        throw new APIError(
          500,
          'Liquidity injection rejected due to overflow error.'
        )
      }

      const drizzledPool = {
        before: { pool: { YES: pool.YES, NO: pool.NO }, p },
        after: { pool: { YES: newPool.YES, NO: newPool.NO }, p: newP },
      }
      if (waits(tooLargeAfter([drizzledPool]))) return
      if (waits(getDrizzleLossWaitReason(snapshot, [drizzledPool], amount)))
        return
      if (waits(tookTooLong(checkedAt))) return

      await updateContractAndAnnounce(
        pgTrans,
        contract.id,
        { pool: newPool, p: newP, subsidyPool: subsidyPool - amount },
        announce
      )
    }

    log(
      'added subsidy',
      formatMoneyWithDecimals(amount),
      'of',
      formatMoneyWithDecimals(subsidyPool),
      'pool to',
      slug
    )
  })
  for (const send of announce) send()
  if (waitReason)
    log('left the subsidy of', waitingSlug, 'pending:', waitReason)
  return waitReason !== undefined
}

// Writes the market's fields, and keeps their announcement for after the
// commit, with `written`: fields written already.
const updateContractAndAnnounce = async (
  tx: SupabaseTransaction,
  contractId: string,
  update: Parameters<typeof updateContract>[2],
  announce: (() => void)[],
  written: Record<string, unknown> = {}
) => {
  const updated = await updateContract(tx, contractId, update, {
    broadcast: false,
  })
  const fields = updated as unknown as Record<string, unknown>
  const values = Object.fromEntries(
    Object.keys(update).map((k) => [k, fields[k] ?? null])
  )
  announce.push(() =>
    broadcastUpdatedContract(updated.visibility, {
      id: contractId,
      ...written,
      ...values,
    })
  )
}

// Keeps the announcement of fields of the market written already for after
// the commit.
const announceContract = (
  announce: (() => void)[],
  contract: { id: string; visibility: CPMMContract['visibility'] },
  written: Record<string, unknown>
) =>
  announce.push(() =>
    broadcastUpdatedContract(contract.visibility, {
      id: contract.id,
      ...written,
    })
  )

// One run of the drizzle on a market that keeps LP shares, in its
// transaction, under its lock (taken first, as for every market): every
// bucket of pending liquidity, the market's and each answer's, goes in
// together (getLiquidityDeployPlan in common/src/liquidity-units.ts). Of a
// bucket's joint part, the share the drizzle has always taken; of each add,
// a quarter of its amount, issued LP shares at what the pools and the joint
// pending are worth before any of the run goes in, so every row of the run
// gets one price. The run goes in only if the drizzle's check of the prices
// passes on every pool it changes, against the whole amount; otherwise
// nothing is written. Returns why the liquidity waits, if it does.
const drizzleUnitsMarket = async (
  tx: SupabaseTransaction,
  contract: CPMMContract | CPMMMultiContract,
  snapshot: DrizzlePriceSnapshot | undefined,
  // When the check of the prices began (performance.now()): just before
  // the snapshot was read.
  checkedAt: number,
  // The announcements of what it writes, for after the commit.
  announce: (() => void)[]
): Promise<string | undefined> => {
  const { id: contractId, slug } = contract
  // A resolved market has paid its pending liquidity out (resolution
  // leaves the rows as they are, for an unresolve to restore).
  if (contract.isResolved || contract.resolutionTime) return undefined
  if (
    isMultiCpmm(contract) &&
    contract.answers.some((a) => a.resolution || a.resolutionTime)
  )
    return undefined
  const market = getLiquidityPoolsAndBuckets(contract)
  if (!market) return undefined
  const { pools, buckets } = market
  if (
    !(buckets.market > 0 || Object.values(buckets.answers).some((x) => x > 0))
  )
    return undefined
  const liquidities = await tx.map(
    `select * from contract_liquidity where contract_id = $1`,
    [contractId],
    convertLiquidity
  )
  // Joint pending liquidity over the threshold, or any of a row's own: a
  // row's last part takes what is left of it, however little.
  if (
    !(
      buckets.market > DRIZZLE_PENDING_THRESHOLD ||
      Object.values(buckets.answers).some(
        (x) => x > DRIZZLE_PENDING_THRESHOLD
      ) ||
      liquidities.some((l) => hasOwnPending(l) && (l.pending ?? 0) > 0)
    )
  )
    return undefined
  const early = getDrizzleWaitReason(snapshot, contract)
  if (early) return early

  const v = (contract.uniqueBettorCount ?? 0) < 50 ? 0.3 : 0.6
  const plan = getLiquidityDeployPlan({
    pools,
    buckets,
    liquidities,
    jointPace: { market: Math.random() * v, answer: Math.random() * 0.4 },
    now: Date.now(),
  })
  // Rows whose LP shares can't be priced (shares out, pools of no value)
  // keep their pending liquidity; the joint part still goes in.
  if (plan.rowsWait)
    log('left the added liquidity of', slug, 'pending:', plan.rowsWait)
  // A run with nothing to put in may still clear rows of dust, or bring
  // rows down to their part of a bucket that holds less than they say.
  if (!(plan.amount > 0) && plan.rows.length === 0) return undefined
  // Nothing is written that can't be stored as it is: a number past what a
  // double holds, a pool side at 0, a bucket below 0.
  if (!isWritableDeployPlan(plan))
    return 'a plan with numbers that cannot be stored'

  if (plan.amount > 0) {
    const lossWait = getDrizzleLossWaitReason(
      snapshot,
      plan.pools.map(({ answerId, before, after }) => ({
        ...(answerId === undefined ? {} : { answerId }),
        before,
        after,
      })),
      plan.amount
    )
    if (lossWait) return lossWait
  }
  // The check of the prices still fresh enough to count, just before the
  // pools are written. Everything is written after it, the pools first.
  const late = tookTooLong(checkedAt)
  if (late) return late

  // The pools, as worked out under the lock, and what each bucket gave,
  // taken off its stored balance in SQL as the exact decimal the deposit
  // is (or the balance set to 0 where it all went), and never below 0
  // (takeOffPending): written back as a double, the balance would be
  // rounded on its own, and pending would come down by more or less than
  // the pools went up. On a multiple choice market, only the answers whose
  // pool the run changes are written, each with the same fields, as one
  // bulk update needs.
  const gaveFrom = (answerId?: string) => {
    const bucket = plan.buckets.find((b) => b.answerId === answerId)
    if (!bucket) return undefined
    const taken = exactSum([bucket.joint, bucket.own])
    return taken > 0
      ? { taken, read: bucket.before, all: bucket.after === 0 }
      : undefined
  }
  const marketGave = gaveFrom(undefined)
  const marketPending = marketGave
    ? {
        subsidyPool: await takeOffPending(
          tx,
          contractId,
          undefined,
          marketGave
        ),
      }
    : {}
  if (pools.kind === 'binary') {
    const after = plan.pools[0]?.after
    if (after)
      await updateContractAndAnnounce(
        tx,
        contractId,
        { pool: after.pool, p: after.p },
        announce,
        marketPending
      )
    else if (marketGave) announceContract(announce, contract, marketPending)
  } else if (isMultiCpmm(contract)) {
    const poolAfter = Object.fromEntries(
      plan.pools.map((x) => [x.answerId as string, x.after])
    )
    const answerUpdates = contract.answers
      .filter((a) => poolAfter[a.id] !== undefined)
      .map((a) => {
        const { pool, p } = poolAfter[a.id]
        return {
          id: a.id,
          poolYes: pool.YES,
          poolNo: pool.NO,
          p,
          prob: getCpmmProbability(pool, p),
        }
      })
    if (answerUpdates.length > 0)
      await updateAnswers(tx, contractId, answerUpdates, { broadcast: false })
    const pendingUpdates: { id: string; subsidyPool: number }[] = []
    for (const a of contract.answers) {
      const gave = gaveFrom(a.id)
      if (!gave) continue
      const subsidyPool = await takeOffPending(tx, contractId, a.id, gave)
      pendingUpdates.push({ id: a.id, subsidyPool })
    }
    const announced = [
      ...answerUpdates.map((u) => ({
        ...u,
        ...(pendingUpdates.find((x) => x.id === u.id) ?? {}),
      })),
      ...pendingUpdates.filter(
        (x) => !answerUpdates.some((u) => u.id === x.id)
      ),
    ]
    if (announced.length > 0)
      announce.push(() => broadcastUpdatedAnswers(contractId, announced))
    if (marketGave) announceContract(announce, contract, marketPending)
  }

  // The rows of amount 0 due first, then each row's part: its pending
  // lowered from what it was read as, its LP shares, and the part's record.
  // Under the lock nothing else writes these rows, so one that has changed
  // means something wrote outside it: this throws, and the transaction,
  // pools included, rolls back. What a row was read as is a double, the same
  // to within 1e-12 of what is stored, which a withdrawal's exact decrement
  // can leave with more digits than a double holds.
  await insertLiquidityAdjustments(tx, contract, plan)
  const read = Object.fromEntries(liquidities.map((l) => [l.id, l]))
  for (const row of plan.rows) {
    const updated = await tx.oneOrNone(
      `update contract_liquidity
      set data = data || jsonb_build_object(
        'pending', $3::numeric, 'shares', $4::numeric, 'deploys', $5::jsonb)
      where contract_id = $1 and liquidity_id = $2
        and abs((data->>'pending')::numeric - $6::numeric)
          <= 1e-12 * greatest(1, abs($6::numeric))
      returning liquidity_id`,
      [
        contractId,
        row.id,
        row.pending,
        row.shares,
        JSON.stringify(row.deploys),
        read[row.id].pending,
      ]
    )
    if (!updated)
      throw new APIError(
        500,
        `Liquidity row ${row.id} changed while it was being deployed`
      )
  }

  log(
    'added subsidy',
    formatMoneyWithDecimals(plan.amount),
    'to',
    slug,
    'of which',
    plan.rows.length,
    'added rows issued LP shares'
  )
  return undefined
}

// Returns whether the answer's pending liquidity was left where it is
// because its price hasn't settled.
const drizzleAnswer = async (pg: SupabaseDirectClient, answerId: string) => {
  let waitReason: string | undefined
  let waitingText: string | undefined
  let written: Answer | undefined
  await pg.tx(async (tx) => {
    // Row-locked read: this tx read-modify-writes subsidyPool (and pools) with concrete
    // values, racing the per-answer addLiquidity API path in another process.
    const answer = await getAnswerForUpdate(tx, answerId)
    if (!answer) return
    // Resolved since it was listed: its subsidy was paid out at resolution
    // (resolveMarketHelper), and a pool it can't pay out again shouldn't take any.
    if (answer.resolution) return

    const { subsidyPool, poolYes, poolNo } = answer
    if ((subsidyPool ?? 0) < 1e-7) return
    // Past the magnitude limit, as for a market.
    if (
      ![subsidyPool, poolYes, poolNo].every(
        (x) => Math.abs(x) <= LIQUIDITY_MAGNITUDE_LIMIT
      )
    ) {
      waitReason = 'the answer is too large to add liquidity to exactly'
      waitingText = answer.text
      return
    }

    const r = Math.random()
    const amount = subsidyPool <= 1 ? subsidyPool : r * 0.4 * subsidyPool

    const pool = { YES: poolYes, NO: poolNo }

    // A cpmm-multi-2 answer is its own binary CPMM, so it takes the lossless float-p add (inject
    // into both reserves, float p to hold its probability — no discarded shares, prob preserved).
    // cpmm-multi-1 stays on the frozen lossy fixed-p add (which pins p = 0.5 and clobbers prob to
    // N/(Y+N)). Drizzle only deepens — it never converts (that's the explicit user addLiquidity).
    // Read just the mechanism column, but INSIDE the tx (a v1->v2 conversion can flip it; a
    // stale pre-job read could apply the lossy v1 add to a converted market) — the win over
    // getContract is skipping the whole data-blob fetch+convert once per subsidized answer.
    const row = await tx.oneOrNone<{
      mechanism: string
      sums_to_one: boolean | null
    }>(
      `select mechanism, (data->>'shouldAnswersSumToOne')::boolean as sums_to_one
      from contracts where id = $1`,
      [answer.contractId]
    )
    // A market that keeps LP shares drizzles its answers' buckets with its
    // own (drizzleUnitsMarket): its rows own parts of them.
    if (
      row &&
      usesLpUnits({
        mechanism: row.mechanism,
        shouldAnswersSumToOne: !!row.sums_to_one,
      }) &&
      (await marketKeepsLpUnits(tx, answer.contractId))
    )
      return
    const isV2 = row?.mechanism === 'cpmm-multi-2'
    if (isV2 && !isDeepenableProb(getCpmmProbability(pool, answer.p))) return

    const { newPool, newP } = isV2
      ? addCpmmLiquidity(pool, answer.p, amount)
      : { ...addCpmmLiquidityFixedP(pool, amount), newP: 0.5 }

    if (!isFinite(newPool.YES) || !isFinite(newPool.NO) || !isFinite(newP)) {
      throw new APIError(
        500,
        'Liquidity injection rejected due to overflow error.'
      )
    }
    // A pool the run would take past the limit: the answer keeps its pending.
    const tooLarge = tooLargeAfter([{ after: { pool: newPool } }])
    if (tooLarge) {
      waitReason = tooLarge
      waitingText = answer.text
      return
    }

    // Only while the price going back to where it has been would cost the
    // liquidity little. Where it has been is read now that the row is
    // locked: this answer's price can't move again before this commits, and
    // an answer added to its market from here on has to wait for the row.
    const checkedAt = performance.now()
    const snapshot = await getDrizzlePriceSnapshot(
      tx,
      answer.contractId,
      answerId
    )
    // Returns whether the liquidity waits, keeping why.
    const waits = (reason: string | undefined) => {
      waitReason = reason
      waitingText = answer.text
      return reason !== undefined
    }
    if (waits(getAnswerDrizzleWaitReason(snapshot, answer))) return
    const drizzledPool = {
      answerId,
      before: { pool, p: isV2 ? answer.p : 0.5 },
      after: { pool: newPool, p: newP },
    }
    if (waits(getDrizzleLossWaitReason(snapshot, [drizzledPool], amount)))
      return
    if (waits(tookTooLong(checkedAt))) return

    written = await updateAnswer(
      tx,
      answerId,
      {
        poolYes: newPool.YES,
        poolNo: newPool.NO,
        ...(isV2 ? { p: newP } : {}),
        prob: getCpmmProbability(newPool, newP),
        subsidyPool: subsidyPool - amount,
      },
      { broadcast: false }
    )

    log(
      'added subsidy',
      newPool.YES - pool.YES,
      'YES and',
      newPool.NO - pool.NO,
      'NO:',
      formatMoneyWithDecimals(amount),
      'of',
      formatMoneyWithDecimals(subsidyPool),
      'pool to',
      answer.text
    )
  })
  // Announced once it has committed.
  if (written) broadcastUpdatedAnswers(written.contractId, [written])
  if (waitReason)
    log('left the subsidy of answer', waitingText, 'pending:', waitReason)
  return waitReason !== undefined
}

// Why a run waits, where a pool it would leave is past the magnitude
// limit, kept to with a margin (LIQUIDITY_MAGNITUDE_WRITE_LIMIT: a double
// that rounds down to the limit can be stored above it). Its pending
// liquidity stays pending, so nothing of it is lost: it goes in on a later
// run, or is paid out at resolution, or, on a binary market or a linked
// one whose answers sum to one, can be withdrawn (an independent market's
// can't be).
const tooLargeAfter = (
  pools: { after: { pool: { YES: number; NO: number } } }[]
) =>
  pools.every(({ after }) =>
    [after.pool.YES, after.pool.NO].every(
      (x) => Math.abs(x) <= LIQUIDITY_MAGNITUDE_WRITE_LIMIT
    )
  )
    ? undefined
    : 'the pools would be too large to add liquidity to exactly'

// A check of the prices that is older than the check allows for, by the
// scheduler's own clock (common/src/liquidity-drizzle.ts).
const tookTooLong = (checkedAt: number) =>
  performance.now() - checkedAt > DRIZZLE_CHECK_LIFETIME_MS
    ? 'a check that took too long'
    : undefined

const isSamePool = (
  a: { pool: { YES: number; NO: number }; p: number },
  b: { pool: { YES: number; NO: number }; p: number }
) => a.pool.YES === b.pool.YES && a.pool.NO === b.pool.NO && a.p === b.p
