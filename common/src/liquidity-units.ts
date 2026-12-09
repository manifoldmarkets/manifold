import { answerP } from './answer'
import {
  addCpmmLiquidity,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  canDeployCpmmMulti2Liquidity,
  getCpmmMultiSumToOnePoolValue,
  getCpmmPoolValue,
  getCpmmProbability,
  getLiquidityIssues,
  getLiquiditySharesTotal,
  isDeepenableProb,
  MultiPools,
} from './calculate-cpmm'
import { Contract, isMultiCpmm, usesLpUnits } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import { exactDecimalSum, exactSum, sumExactlyIfPossible } from './util/math'

// The accounting of a market's liquidity in LP shares (see the note above
// getLiquiditySharesByUser in calculate-cpmm.ts, and LP_UNITS_ENABLED in
// contract.ts).
//
// Liquidity that has not gone into the pools yet waits in buckets: the
// market's own (contract.subsidyPool) and, on a multiple choice market whose
// answers sum to one, one for each answer somebody subsidized on its own
// (answers.subsidy_pool). A row that carries `pending` owns that much of its
// bucket: it is its provider's own money until the drizzle has put it in,
// and comes back to them whole. Whatever else a bucket holds is joint: it
// belongs to every holder of LP shares, as all pending liquidity did before
// rows carried `pending`.

// What the buckets hold, as stored.
export type PendingBuckets = {
  // The market's own pending liquidity.
  market: number
  // Each open answer's own, by answer id.
  answers: { [answerId: string]: number }
}

export type OwnPendingRow = {
  id: string
  userId: string
  // The pending liquidity the row carries.
  pending: number
  // What of its bucket that stands for: the same, unless the bucket holds
  // less than its rows say (PendingBucket.scale).
  own: number
}

export type PendingBucket = {
  // Undefined for the market's own bucket.
  answerId?: string
  // What the bucket holds: its stored amount, or 0 for one that isn't a
  // positive number.
  total: number
  // The rows that own part of it.
  rows: OwnPendingRow[]
  // 1, or less where the rows say more than the bucket holds: every row's
  // part is scaled down by it, so that no more is ever paid out or put into
  // the pools than the bucket has.
  scale: number
  // The rows' parts added up, and the rest, which is joint.
  own: number
  joint: number
}

// The fields an add's row carries beyond main's: on a market that keeps LP
// shares (`keepsUnits`: marketUsesLpUnits, read under the market's lock),
// the add holds no shares and is all its provider's own pending liquidity
// until the drizzle deploys it. That holds once a row carries shares, with
// the switch off too: a row of its amount, counted at par, would buy shares
// at 1 whatever one is worth, from or to everyone already in. Otherwise
// none, and the row counts its amount at par, as it always has. For a
// user's add (to the market or to one answer) and the house's subsidies;
// `contract` as it is once the add has written it (an add can convert a
// market to cpmm-multi-2).
export const getAddLiquidityFields = (
  contract: { mechanism: string; shouldAnswersSumToOne?: boolean },
  amount: number,
  keepsUnits: boolean
): { shares?: number; pending?: number } =>
  keepsUnits && usesLpUnits(contract) && amount > 0
    ? { shares: 0, pending: amount }
    : {}

// Whether a row owns part of a bucket. Only rows that keep LP shares do: one
// without `shares` counts its amount at par, pending or not.
export const hasOwnPending = (
  l: LiquidityProvision
): l is LiquidityProvision & { pending: number; shares: number } =>
  l.shares !== undefined &&
  typeof l.pending === 'number' &&
  Number.isFinite(l.pending) &&
  l.pending > 0

const getPendingBucket = (
  answerId: string | undefined,
  stored: number,
  liquidities: LiquidityProvision[]
): PendingBucket => {
  const total = Number.isFinite(stored) && stored > 0 ? stored : 0
  const owners = liquidities.filter(
    (l) => hasOwnPending(l) && l.answerId === answerId
  ) as (LiquidityProvision & { pending: number })[]
  const pendings = owners.map((l) => l.pending)
  // The largest claim, found in a loop: a market can have more rows than a
  // call takes arguments.
  let largestAt = -1
  for (let i = 0; i < pendings.length; i++)
    if (largestAt < 0 || pendings[i] > pendings[largestAt]) largestAt = i
  // Added up exactly, or plainly past what that adds up (2^1000 and up).
  const said = sumExactlyIfPossible(pendings)
  let scale = 1
  let parts = pendings
  if (said > total) {
    if (Number.isFinite(said)) {
      scale = total / said
      const scaled = () => pendings.map((x) => x * scale)
      parts = scaled()
      // Rounding can leave the scaled parts a hair over what the bucket
      // holds.
      for (let i = 0; i < 8 && sumExactlyIfPossible(parts) > total; i++) {
        scale *= 1 - 2 ** -50
        parts = scaled()
      }
    } else {
      // Past what a double holds (rows of 1e308): each claim as a part of
      // the largest, at most 1 each and the number of rows at most
      // together, and the bucket split by those parts.
      const largest = pendings[largestAt]
      const fractions = pendings.map((x) => x / largest)
      const whole = sumExactlyIfPossible(fractions)
      parts = fractions.map((f) => total * (f / whole))
      scale = total / whole / largest
    }
  }
  // Whatever rounding still leaves over what the bucket holds comes off the
  // largest claim's part: no claim is ever dropped for it, nor the bucket
  // handed to the LP shares.
  let own = sumExactlyIfPossible(parts)
  for (let i = 0; i < 64 && own > total && largestAt >= 0; i++) {
    const over = Math.max(
      sumExactlyIfPossible([own, -total]),
      ulpAtMost(parts[largestAt])
    )
    parts = parts.map((x, j) =>
      j === largestAt ? Math.max(0, sumExactlyIfPossible([x, -over])) : x
    )
    own = sumExactlyIfPossible(parts)
  }
  return {
    ...(answerId === undefined ? {} : { answerId }),
    total,
    rows: owners.map((l, i) => ({
      id: l.id,
      userId: l.userId,
      pending: l.pending,
      own: parts[i],
    })),
    scale,
    own,
    joint: Math.max(0, sumExactlyIfPossible([total, -own])),
  }
}

// Every bucket of a market, the market's own first, split between the rows
// that own part of it and what is joint. A row that names an answer with no
// bucket here (none on an open market) owns nothing and is left out.
export const getPendingBucketSplit = (
  buckets: PendingBuckets,
  liquidities: LiquidityProvision[]
): PendingBucket[] => [
  getPendingBucket(undefined, buckets.market, liquidities),
  ...Object.entries(buckets.answers).map(([answerId, stored]) =>
    getPendingBucket(answerId, stored, liquidities)
  ),
]

// Each provider's own pending liquidity, over every bucket.
export const getOwnPendingByUser = (split: PendingBucket[]) => {
  const parts: { [userId: string]: number[] } = {}
  for (const bucket of split)
    for (const row of bucket.rows) (parts[row.userId] ??= []).push(row.own)
  return Object.fromEntries(
    Object.entries(parts).map(([userId, own]) => [
      userId,
      sumExactlyIfPossible(own),
    ])
  )
}

// The pending liquidity that belongs to every holder of LP shares.
export const getJointPending = (split: PendingBucket[]) =>
  sumExactlyIfPossible(split.map((b) => b.joint))

// Where a bucket's rows say they own more than it holds (a scheduler from
// before LP shares drizzled it as if it were joint), the pending each row is
// brought down to: its part of what the bucket holds (PendingBucket.own).
// Written under the market's lock before an add is counted in, so the new
// deposit is its provider's own whole, and no earlier claim takes part of
// it. Rows of a bucket that holds what they say aren't listed.
export const getPendingReconciliation = (
  buckets: PendingBuckets,
  liquidities: LiquidityProvision[]
) =>
  getPendingBucketSplit(buckets, liquidities).flatMap((bucket) =>
    bucket.scale < 1
      ? bucket.rows.map((row) => ({
          id: row.id,
          ...(bucket.answerId === undefined
            ? {}
            : { answerId: bucket.answerId }),
          before: row.pending,
          after: row.own,
        }))
      : []
  )

// The pools of a market that keeps LP shares.
export type LiquidityPools =
  | { kind: 'binary'; pool: { YES: number; NO: number }; p: number }
  | { kind: 'linked'; answers: MultiPools }

// The pools and buckets of a market that keeps LP shares (usesLpUnits), as
// its contract and answers hold them; undefined for any other market. On a
// multiple choice market every answer is taken: an open one whose answers
// sum to one has none resolved.
export const getLiquidityPoolsAndBuckets = (
  contract: Contract
): { pools: LiquidityPools; buckets: PendingBuckets } | undefined => {
  if (!usesLpUnits(contract)) return undefined
  if (contract.mechanism === 'cpmm-1')
    return {
      pools: {
        kind: 'binary',
        pool: { YES: contract.pool.YES, NO: contract.pool.NO },
        p: contract.p,
      },
      buckets: { market: contract.subsidyPool ?? 0, answers: {} },
    }
  if (!isMultiCpmm(contract)) return undefined
  return {
    pools: {
      kind: 'linked',
      answers: Object.fromEntries(
        contract.answers.map((a) => [
          a.id,
          { pool: { YES: a.poolYes, NO: a.poolNo }, p: answerP(a) },
        ])
      ),
    },
    buckets: {
      market: contract.subsidyPool ?? 0,
      answers: Object.fromEntries(
        contract.answers.map((a) => [a.id, a.subsidyPool ?? 0])
      ),
    },
  }
}

// What the pools are worth at their prices now, with `jointPending`: what
// the holders of LP shares own between them. A share is worth this over the
// shares out (getLiquiditySharesTotal).
export const getLiquidityPoolsValue = (
  pools: LiquidityPools,
  jointPending: number
) =>
  pools.kind === 'binary'
    ? getCpmmPoolValue(pools.pool, pools.p, jointPending)
    : getCpmmMultiSumToOnePoolValue(pools.answers, jointPending)

// An add goes into the pools in this many equal parts, one on each run of
// the drizzle that passes its check of the prices.
export const LP_DEPLOY_PARTS = 4

// Joint pending liquidity at or under this, in a bucket, is not worth a
// run of the drizzle: the drizzle doesn't select a market for it alone. A
// row's own pending liquidity is selected however little it is, and a row
// never keeps this little: its last part takes it (getRowDeployAmount).
export const DRIZZLE_PENDING_THRESHOLD = 1e-7

// The least a part of an add is: an add of less than four of these goes
// in whole. A part too small for the pools to take as it is would be
// proposed again on every run of a quiet market.
export const LP_SMALLEST_PART = 0.01

// What one run of the drizzle takes from a row's pending liquidity: a
// quarter of what the add puts in, or all that is left once that is no
// more than a quarter (the last part takes any residue with it), or would
// leave DRIZZLE_PENDING_THRESHOLD or less, or where a quarter is under
// LP_SMALLEST_PART. So an add of Ṁ0.04 or more goes in four parts, a smaller
// one whole, and no row is left with a remainder of the threshold or less.
// What an add puts in is its amount, or what has gone in of it
// (`deployed`) and what is left, added up as the decimals they are kept as,
// wherever that is less by more than the rounding of the row's writes (4
// ulps of the amount: a cent less of Ṁ1e7 is less): a row brought down to
// its part of a bucket that held less than it said, or withdrawn from.
// Quarters of the amount would put such a row in in fewer, larger parts
// (one brought down to half in two of half of it), each at one run's
// prices; four parts of what goes in keep each run's deposit, and what a
// price that doesn't hold can cost it, a quarter of it, as for any add.
export const getRowDeployAmount = (row: {
  amount: number
  pending: number
  deployed?: number
}) => {
  const putsIn =
    row.deployed === undefined
      ? row.amount
      : exactDecimalSum([row.pending, row.deployed])
  const size =
    putsIn < row.amount - 4 * ulpAtMost(row.amount) ? putsIn : row.amount
  const part = size / LP_DEPLOY_PARTS
  return !(part >= LP_SMALLEST_PART) ||
    row.pending <= part * (1 + 1e-9) ||
    row.pending - part <= DRIZZLE_PENDING_THRESHOLD
    ? row.pending
    : part
}

// The largest pool side, pending balance or amount that liquidity is
// withdrawn from or put into. A double's step there is about 1.2e-7 of a
// mana, and grows with the number, until rounding a pool side, a balance or
// one provider's credit moves whole cents (at 1e15, an eighth of a mana).
// Real pools are far below it. Past it a withdrawal is refused, and the
// drizzle leaves the liquidity pending.
export const LIQUIDITY_MAGNITUDE_LIMIT = 1e9

// What a run may leave a pool side, a bucket or an answer's pending at: a
// hair under the limit. A sum worked out as a double can round down to the
// limit itself and still be stored above it, as the decimals it is kept as
// (999,999,999.9999999 and 0.00000017 make exactly 1e9 as doubles, and
// 1,000,000,000.00000007 as numerics), which every later read would then
// find past it. What is read is held to the limit itself.
export const LIQUIDITY_MAGNITUDE_WRITE_LIMIT =
  LIQUIDITY_MAGNITUDE_LIMIT * (1 - 1e-12)

// A row's own pending liquidity this small or smaller is dust, on any pools;
// on large ones, what the pools can't hold to their precision is dust too
// (getLiquidityDeployPlan).
const LP_PENDING_DUST = 1e-9

// Whether every pool side, bucket and row's pending liquidity, and every one
// of the amounts, is a number within LIQUIDITY_MAGNITUDE_LIMIT.
export const isWithinLiquidityMagnitude = (
  pools: LiquidityPools,
  buckets: PendingBuckets,
  liquidities: LiquidityProvision[],
  amounts: number[] = []
) =>
  [
    ...(pools.kind === 'binary'
      ? [pools.pool.YES, pools.pool.NO]
      : Object.values(pools.answers).flatMap((a) => [a.pool.YES, a.pool.NO])),
    buckets.market,
    ...Object.values(buckets.answers),
    ...liquidities.map((l) => l.pending ?? 0),
    ...amounts,
  ].every((x) => Math.abs(x) <= LIQUIDITY_MAGNITUDE_LIMIT)

// Pending liquidity under this is no longer worth keeping count of.
const PENDING_RESIDUE = 1e-9

export type LiquidityDeployPlan = {
  // The mana that goes into the pools on this run, from every bucket.
  amount: number
  buckets: {
    answerId?: string
    before: number
    // What goes in from it: of its joint part, and from the rows that own
    // part of it.
    joint: number
    own: number
    after: number
    // Why it keeps everything on this run, if it does.
    waits?: string
  }[]
  // Each pool the run changes, as it is and as it would be: what the
  // drizzle's check of the prices looks at (getDrizzleLossWaitReason).
  pools: {
    answerId?: string
    before: { pool: { YES: number; NO: number }; p: number }
    after: { pool: { YES: number; NO: number }; p: number }
  }[]
  // Rows of amount 0 to write before the rows below are issued their shares
  // (getLiquidityIssues).
  adjustments: { userId: string; shares: number }[]
  // The rows part of whose pending liquidity goes in, as they are to be
  // kept afterwards; rows of dust, their claim cleared; and rows only
  // brought down to their part of a bucket that holds less than they say.
  rows: {
    id: string
    userId: string
    answerId?: string
    // The mana of this part, and the LP shares it is issued.
    amount: number
    issued: number
    // The row's fields after it.
    pending: number
    shares: number
    deploys: { time: number; amount: number; shares: number }[]
  }[]
  // What the pools and joint pending liquidity were worth, and the shares
  // out, before the run (after the adjustments): the one price every row of
  // the run is issued shares at.
  poolValue: number
  shares: number
  // Why no row's liquidity goes in on this run, if rows have any pending
  // and none does.
  rowsWait?: string
}

// What one run of the drizzle does to a market that keeps LP shares: for
// every bucket, part of its joint pending liquidity (`jointPace` of it: the
// drizzle's own random pace; all of it at Ṁ1 or less) and a quarter of each
// row's add, into the pools at their prices; and for each row's part, LP
// shares at what a share is worth before any of the run goes in, so every
// row of a run gets one price. The joint part is issued none: it belongs to
// the shares already.
//
// The market's bucket goes into every answer's pool
// (addCpmmMultiLiquidityAnswersSumToOneV2), or the one pool of a binary
// market; an answer's bucket into that answer's pool. A bucket keeps
// everything for a later run where its pools can't take liquidity now (no
// answer inside 1%-99%, or that answer outside it), or where the pools as
// they would be don't pay its deposit more in every outcome, to within
// rounding of it (a deposit too small for the pools' precision would be
// taken off pending and found nowhere). A bucket that gives nothing keeps
// exactly what it holds. Where the price the rows would be issued shares
// at can't be trusted (shares out but pools with no value, numbers a
// double can't hold, or a first provider no offset brings to 0), the whole
// run waits, and nothing is written; where one provider's old rows can't
// be offset exactly (getLiquidityIssues), only theirs wait. A market past
// LIQUIDITY_MAGNITUDE_LIMIT waits whole too.
//
// Pure: the caller checks the prices (the pools it changes, against where
// they have been) and that the plan can be stored (isWritableDeployPlan),
// and writes it, or leaves everything as it is.
export function getLiquidityDeployPlan(args: {
  pools: LiquidityPools
  buckets: PendingBuckets
  liquidities: LiquidityProvision[]
  // The share of a bucket's joint pending liquidity that goes in.
  jointPace: { market: number; answer: number }
  now: number
}): LiquidityDeployPlan {
  const { pools, buckets, jointPace, now } = args
  // Where a bucket holds less than its rows say (a scheduler from before LP
  // shares drizzled it as if it were joint), its rows come down first to
  // their part of what it holds, as before an add is counted in
  // (getPendingReconciliation), and are written so with the rest of the
  // run. Every claim the run then takes from or clears is a claim on what
  // is there: dust it clears stays joint, the LP shares', in every later
  // split of the bucket (the drizzle's, a withdrawal's, resolution's),
  // where the claims left, scaled to the bucket again, would otherwise
  // take it between them.
  const broughtDown = new Map(
    getPendingReconciliation(buckets, args.liquidities)
      .filter((r) => r.after !== r.before)
      .map((r) => [r.id, r.after])
  )
  const liquidities =
    broughtDown.size === 0
      ? args.liquidities
      : args.liquidities.map((l) => {
          const down = broughtDown.get(l.id)
          return down === undefined ? l : { ...l, pending: down }
        })
  const split = getPendingBucketSplit(buckets, liquidities)
  const poolValue = getLiquidityPoolsValue(pools, getJointPending(split))
  const rowsById = Object.fromEntries(liquidities.map((l) => [l.id, l]))

  // A run that puts nothing in and writes nothing: every bucket keeps what
  // it holds.
  const holdAll = (reason: string): LiquidityDeployPlan => ({
    amount: 0,
    buckets: split.map((b) => ({
      ...(b.answerId === undefined ? {} : { answerId: b.answerId }),
      before: b.total,
      joint: 0,
      own: 0,
      after: b.total,
      waits: reason,
    })),
    pools: [],
    adjustments: [],
    rows: [],
    poolValue,
    shares: getLiquiditySharesTotal(liquidities),
    rowsWait: reason,
  })
  // The rows as recorded, before any is brought down to its part of its
  // bucket: a claim past the limit holds the run, however little it is
  // brought down to.
  if (!isWithinLiquidityMagnitude(pools, buckets, args.liquidities))
    return holdAll('the market is too large to add liquidity to exactly')

  // Whether each bucket's pools can take liquidity now.
  const waitReason = (answerId: string | undefined) => {
    if (pools.kind === 'binary')
      return answerId === undefined ? undefined : 'no such answer'
    if (answerId === undefined)
      return canDeployCpmmMulti2Liquidity(pools.answers)
        ? undefined
        : 'no answer inside 1%-99%'
    const answer = pools.answers[answerId]
    if (!answer) return 'no such answer'
    return isDeepenableProb(getCpmmProbability(answer.pool, answer.p))
      ? undefined
      : 'the answer is outside 1%-99%'
  }

  // Dust: own pending, or a row's part as its bucket funds it, that the
  // pools couldn't take to their precision: Ṁ1e-9 or less, or no more than
  // 4 ulps of their largest side for each side an outcome is paid from.
  // Dust is issued no LP shares and never goes into the pools as a row's
  // part: its row's claim is cleared, and what its bucket funds it with
  // joins the bucket's joint part on this run if that goes in, or stays in
  // the bucket as joint pending, to go in with a later joint part or be paid
  // out at resolution.
  const sidesNow =
    pools.kind === 'binary'
      ? [pools.pool.YES, pools.pool.NO]
      : Object.values(pools.answers).flatMap((a) => [a.pool.YES, a.pool.NO])
  const sidesPerOutcome =
    pools.kind === 'binary' ? 1 : Object.keys(pools.answers).length
  const dustLimit = Math.max(
    LP_PENDING_DUST,
    4 * sidesPerOutcome * ulpAtMost(Math.max(...sidesNow))
  )

  // The parts on offer: each bucket's joint part, and each row's.
  const offers = split.map((bucket) => {
    const pace =
      bucket.answerId === undefined ? jointPace.market : jointPace.answer
    const joint = bucket.joint <= 1 ? bucket.joint : pace * bucket.joint
    const rows = bucket.rows
      .map((row) => {
        // Off the row's pending, and the mana that is of the bucket: less
        // than the part where the bucket holds less than its rows say.
        const part = getRowDeployAmount({
          amount: rowsById[row.id].amount,
          pending: row.pending,
          deployed: exactDecimalSum(
            (rowsById[row.id].deploys ?? []).map((d) => d.amount)
          ),
        })
        const funded = bucket.scale === 1 ? part : part * bucket.scale
        // Dust as funded, after the bucket's scale too: a part the bucket
        // backs with a subnormal is as untrustworthy an issue as a tiny row.
        const dust =
          row.pending <= dustLimit || (funded > 0 && funded <= dustLimit)
        return {
          ...row,
          taken: dust ? row.pending : part,
          // What of the bucket goes with it: all it funds the row with,
          // for dust.
          amount: dust ? row.own : funded,
          dust,
        }
      })
      .filter((r) => r.taken > 0)
    const waits: string | undefined = waitReason(bucket.answerId)
    return {
      bucket,
      joint,
      rows: rows.filter((r) => !r.dust),
      dust: rows.filter((r) => r.dust),
      waits,
    }
  })

  // The LP shares every part on offer would be issued, all at the price a
  // share has before the run, whichever of them then goes in.
  // Dust is issued none (it isn't on offer): one row's issue rounding to
  // 0 shares would otherwise make the whole run's price untrustworthy.
  const funded = offers.flatMap((offer) =>
    offer.waits ? [] : offer.rows.filter((r) => r.amount > 0)
  )
  const issue = getLiquidityIssues(
    liquidities,
    funded.map((r) => ({ userId: r.userId, amount: r.amount })),
    poolValue
  )
  // Where the one price itself can't be trusted, nothing goes in: no
  // row, no joint part, and none of the rows of amount 0 (a grant written
  // without the shares it was due with would hand its provider the pools).
  if (!issue.valid)
    return holdAll(`LP shares can't be issued at a pool value of ${poolValue}`)
  const issuedById = Object.fromEntries(
    funded.map((r, i) => [r.id, issue.shares[i]])
  )
  // A row goes in with its shares; one of a bucket that holds nothing for
  // it (it says more than the bucket has) only has its part taken off what
  // it says, so that it comes back in step with its bucket.
  const canGoIn = (r: { id: string; amount: number }) =>
    r.amount > 0 ? Number.isFinite(issuedById[r.id]) : true
  let rowsWait: string | undefined =
    issue.deferred.length > 0
      ? `the old rows of ${issue.deferred.join(
          ', '
        )} can't be brought to exactly 0 LP shares`
      : undefined

  // Each bucket's deposit, into the pools in turn, checked. Its dust goes
  // with its joint part, where there is one.
  const deposits = offers.map((offer) => {
    const rows = offer.waits ? [] : offer.rows.filter(canGoIn)
    const own = exactSum(rows.map((r) => r.amount).filter((a) => a > 0))
    const dustFunded = exactSum(
      offer.dust.map((r) => r.amount).filter((a) => a > 0)
    )
    const joint =
      offer.joint > 0 && dustFunded > 0
        ? exactSum([offer.joint, dustFunded])
        : offer.joint
    return {
      ...offer,
      joint,
      rows,
      own,
      amount: offer.waits ? 0 : exactSum([joint, own]),
    }
  })
  const isValid = (x: { pool: { YES: number; NO: number }; p: number }) =>
    Number.isFinite(x.pool.YES) &&
    Number.isFinite(x.pool.NO) &&
    x.pool.YES > 0 &&
    x.pool.NO > 0 &&
    x.p > 0 &&
    x.p < 1
  // A deposit that doesn't go in keeps all of its bucket.
  const hold = (deposit: (typeof deposits)[number], reason: string) => {
    deposit.waits = reason
    deposit.rows = []
    deposit.own = 0
    deposit.amount = 0
  }
  const changed: LiquidityDeployPlan['pools'] = []
  if (pools.kind === 'binary') {
    const market = deposits[0]
    if (market.amount > 0) {
      const { newPool, newP } = addCpmmLiquidity(
        pools.pool,
        pools.p,
        market.amount
      )
      const after = { pool: { YES: newPool.YES, NO: newPool.NO }, p: newP }
      if (!isValid(after)) hold(market, 'the pool cannot take it')
      else if (!depositsExactly([pools.pool], [after.pool], market.amount))
        hold(market, 'the pool cannot take so little exactly')
      else changed.push({ before: { pool: pools.pool, p: pools.p }, after })
    }
  } else {
    let current = pools.answers
    const ids = Object.keys(current)
    const sidesOf = (answers: MultiPools) => ids.map((id) => answers[id].pool)
    const market = deposits[0]
    if (market.amount > 0) {
      const added = addCpmmMultiLiquidityAnswersSumToOneV2(
        current,
        market.amount
      )
      const next: MultiPools = Object.fromEntries(
        Object.entries(added).map(([id, { pool, p }]) => [id, { pool, p }])
      )
      if (!Object.values(next).every(isValid))
        hold(market, 'the pools cannot take it')
      else if (!depositsExactly(sidesOf(current), sidesOf(next), market.amount))
        hold(market, 'the pools cannot take so little exactly')
      else current = next
    }
    for (const deposit of deposits.slice(1)) {
      const answerId = deposit.bucket.answerId
      if (!(deposit.amount > 0) || answerId === undefined) continue
      const { pool, p } = current[answerId]
      const { newPool, newP } = addCpmmLiquidity(pool, p, deposit.amount)
      const after = { pool: { YES: newPool.YES, NO: newPool.NO }, p: newP }
      const next = { ...current, [answerId]: after }
      if (!isValid(after)) hold(deposit, 'the pool cannot take it')
      else if (
        !depositsExactly(sidesOf(current), sidesOf(next), deposit.amount)
      )
        hold(deposit, 'the pool cannot take so little exactly')
      else current = next
    }
    for (const [answerId, after] of Object.entries(current)) {
      const before = pools.answers[answerId]
      if (
        after.pool.YES !== before.pool.YES ||
        after.pool.NO !== before.pool.NO ||
        after.p !== before.p
      )
        changed.push({ answerId, before, after })
    }
  }

  const deployed = deposits.flatMap((d) => d.rows)
  if (
    !rowsWait &&
    deployed.length === 0 &&
    offers.some((offer) => offer.rows.length > 0)
  )
    rowsWait = 'their pools cannot take liquidity now'
  // Dust rows: their claim cleared, no shares, no part recorded.
  const cleared = offers.flatMap((offer) =>
    offer.dust.map((row) => {
      const l = rowsById[row.id]
      return {
        id: row.id,
        userId: row.userId,
        ...(l.answerId === undefined ? {} : { answerId: l.answerId }),
        amount: 0,
        issued: 0,
        pending: 0,
        shares: l.shares ?? 0,
        deploys: l.deploys ?? [],
      }
    })
  )
  const rows = deployed.map((row) => {
    const l = rowsById[row.id]
    const left = row.taken >= row.pending ? 0 : row.pending - row.taken
    const issued = row.amount > 0 && !row.dust ? issuedById[row.id] : 0
    return {
      id: row.id,
      userId: row.userId,
      ...(l.answerId === undefined ? {} : { answerId: l.answerId }),
      amount: row.amount,
      issued,
      pending: left < PENDING_RESIDUE ? 0 : left,
      shares: (l.shares ?? 0) + issued,
      deploys: [
        ...(l.deploys ?? []),
        { time: now, amount: row.amount, shares: issued },
      ],
    }
  })
  // Rows only brought down to their part of their bucket: none of theirs
  // goes in on this run, and none is cleared.
  const written = new Set([...rows, ...cleared].map((r) => r.id))
  const reconciled = [...broughtDown]
    .filter(([id]) => !written.has(id))
    .map(([id, pending]) => {
      const l = rowsById[id]
      return {
        id,
        userId: l.userId,
        ...(l.answerId === undefined ? {} : { answerId: l.answerId }),
        amount: 0,
        issued: 0,
        pending,
        shares: l.shares ?? 0,
        deploys: l.deploys ?? [],
      }
    })
  // What the run would leave in the pools, and the run's total, within the
  // limit too: a run that would take a pool past it waits whole, and its
  // pending liquidity stays pending, to be withdrawn (the market is under
  // the limit) or paid out at resolution, so nothing of it is lost. A
  // market already past it waits whole too (above), and its pending is
  // paid out at resolution.
  const amount = exactSum(deposits.map((d) => d.amount))
  if (
    !(Math.abs(amount) <= LIQUIDITY_MAGNITUDE_WRITE_LIMIT) ||
    !changed.every(({ after }) =>
      [after.pool.YES, after.pool.NO].every(
        (x) => Math.abs(x) <= LIQUIDITY_MAGNITUDE_WRITE_LIMIT
      )
    )
  )
    return holdAll('the pools would be too large to add liquidity to exactly')
  return {
    amount,
    buckets: deposits.map((d) => {
      const before = d.bucket.total
      const gives = d.amount > 0
      const left = gives ? sumExactlyIfPossible([before, -d.joint, -d.own]) : 0
      return {
        ...(d.bucket.answerId === undefined
          ? {}
          : { answerId: d.bucket.answerId }),
        before,
        joint: gives ? d.joint : 0,
        own: gives ? d.own : 0,
        // A bucket that gives nothing keeps exactly what it holds, and one
        // that gives keeps all of it that doesn't go in, however little:
        // emptied, its balance is set to 0 rather than taken down by what
        // went in (drizzleUnitsMarket), so it is emptied only where all of
        // it goes in.
        after: !gives ? before : left > 0 ? left : 0,
        ...(d.waits ? { waits: d.waits } : {}),
      }
    }),
    pools: changed,
    adjustments: issue.adjustments,
    rows: [...rows, ...cleared, ...reconciled],
    poolValue,
    shares: issue.totalShares,
    ...(rowsWait ? { rowsWait } : {}),
  }
}

// How close a deposit has to come to paying every outcome its amount more,
// with k the number of sides that outcome's sum rounds (1 for a binary
// side, the number of answers for a linked outcome, whose own NO cancels):
// within the pools' own rounding of those sides, k ulps of the largest side
// after; or 2k epsilons of the amount (the arithmetic on it); or Ṁ1e-9,
// whichever is most; and never off by half of it or more (a deposit too
// small for the pools to hold at all). What comes off pending is exactly
// the amount: the drizzle takes it off the stored balance as a decimal
// (drizzleUnitsMarket), so the pools are all a run can be off by.
//
// The magnitude limit is what bounds that: below Ṁ1e9 (an ulp, its
// exponent rounded up, at most 2^-22), a run that puts in a whole Ṁ1e9 can
// pay an outcome at most 2 × 2^-52 × 1e9 = 4.4e-7 more or less than it
// took from pending on a binary market, and 200 times that, 8.9e-5, on a
// linked one of 200 answers; on sides at the limit, with an ordinary
// amount, k × 2^-22: 2.4e-7, and 4.8e-5 for 200 answers. Without the
// limit, a side of 2^52 took 1.25 as 1. On ordinary pools the rounding is
// what decides: an outcome of a 50/30/20 market with a side of
// 5,209,761.21 gains 0.9999999988 on Ṁ1, which a fixed 1e-9 refused
// forever.
const DEPOSIT_ROUNDING = 1e-9

// An ulp of x or more: 2^(e - 52) for the power of two 2^e at or above it.
const ulpAtMost = (x: number) =>
  x > 0 && Number.isFinite(x) ? 2 ** (Math.ceil(Math.log2(x)) - 52) : 0

// How far below 0 taking `taken` off a pending balance read as `read` can
// come out from rounding alone: a balance is stored as a decimal that can
// have more digits than the double it is read as (an exact decrement left
// 0.89999999999999998, read as 0.9), and what is taken can round to that
// double. Four ulps of the larger of the two.
export const getPendingWriteSlack = (read: number, taken: number) =>
  4 * ulpAtMost(Math.max(Math.abs(read), Math.abs(taken)))

// Whether pools that went from `before` to `after` (each answer's sides, in
// the same order; one pool for a binary market) pay every outcome `amount`
// more, added up exactly. A binary pool pays its YES side if YES wins and
// its NO side if NO; answers that sum to one pay, if answer j wins, its YES
// side and every other answer's NO side.
export const depositsExactly = (
  before: { YES: number; NO: number }[],
  after: { YES: number; NO: number }[],
  amount: number
) => {
  const largest = Math.max(...after.flatMap((a) => [a.YES, a.NO]))
  const close = (gain: number, sides: number) =>
    Number.isFinite(gain) &&
    Math.abs(gain - amount) <=
      Math.max(
        2 * sides * Number.EPSILON * amount,
        DEPOSIT_ROUNDING,
        sides * ulpAtMost(largest)
      ) &&
    Math.abs(gain - amount) < amount / 2
  // Added up as the decimals the sides are stored as, which is what each
  // outcome then pays (a double's shortest decimal form, not its binary
  // value: at 8e14 a side's stored gain was 0.1 for 0.125 taken off).
  if (before.length === 1)
    return (
      close(exactDecimalSum([after[0].YES, -before[0].YES]), 1) &&
      close(exactDecimalSum([after[0].NO, -before[0].NO]), 1)
    )
  const noGains = before.flatMap((b, i) => [after[i].NO, -b.NO])
  return before.every((b, j) =>
    close(
      exactDecimalSum([...noGains, after[j].YES, -b.YES, -after[j].NO, b.NO]),
      before.length
    )
  )
}

// Whether every number a plan would write can be stored: finite, pools with
// both sides above 0 and p strictly between 0 and 1, no bucket or row's
// pending below 0. The drizzle writes nothing for a plan that fails it.
export const isWritableDeployPlan = (plan: LiquidityDeployPlan) =>
  Number.isFinite(plan.amount) &&
  plan.buckets.every((b) => Number.isFinite(b.after) && b.after >= 0) &&
  plan.pools.every(
    ({ after }) =>
      Number.isFinite(after.pool.YES) &&
      Number.isFinite(after.pool.NO) &&
      after.pool.YES > 0 &&
      after.pool.NO > 0 &&
      after.p > 0 &&
      after.p < 1
  ) &&
  plan.adjustments.every((a) => Number.isFinite(a.shares)) &&
  plan.rows.every(
    (r) =>
      Number.isFinite(r.pending) &&
      r.pending >= 0 &&
      Number.isFinite(r.shares) &&
      r.deploys.every(
        (d) => Number.isFinite(d.amount) && Number.isFinite(d.shares)
      )
  )
