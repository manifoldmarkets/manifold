import { groupBy, sortBy, sumBy } from 'lodash'
import { Answer } from './answer'
import { getCpmmLiquidityPoolWeights } from './calculate-cpmm'
import { CPMMContract } from './contract'
import { ContractMetric } from './contract-metric'
import { LiquidityProvision } from './liquidity-provision'
import {
  getJointPending,
  getOwnPendingByUser,
  getPendingBucketSplit,
  hasOwnPending,
  PendingBuckets,
} from './liquidity-units'
import { PayoutInfo } from './payouts'
import { exactDecimalSum, sumExactlyIfPossible } from './util/math'

export const getFixedCancelPayouts = (
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[]
): PayoutInfo => {
  const traderPayouts = contractMetrics.map((metric) => {
    const payout =
      (metric.totalAmountInvested ?? 0) - (metric.totalAmountSold ?? 0)
    return {
      userId: metric.userId,
      payout,
    }
  })

  const liquidityPayouts = liquidities.map((liquidity) => ({
    userId: liquidity.userId,
    payout: liquidity.amount,
  }))
  // TODO we don't claw back fees from creators here, but we used to when using bets

  return {
    traderPayouts,
    liquidityPayouts,
  }
}

// Cancelling a whole binary market, or a multiple choice market whose
// answers sum to one: each provider is refunded their net, added up as the
// decimals their rows are kept as (exactDecimalSum), which is what a
// withdrawal keeps at 0 or more (getLiquidityWithdrawalPlan). Their net
// includes liquidity of theirs that is still pending. Their rows' doubles
// can add up to something else entirely (1e30 - 9.999999999999999e29 - 1e14
// + 1000).
export const getMarketCancelPayouts = (
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[]
): PayoutInfo => {
  const { traderPayouts } = getFixedCancelPayouts(contractMetrics, [])
  const liquidityPayouts = Object.entries(
    groupBy(liquidities, (l) => l.userId)
  ).map(([userId, rows]) => ({
    userId,
    payout: exactDecimalSum(rows.map((l) => l.amount)),
  }))
  return { traderPayouts, liquidityPayouts }
}

// The mana an answer of an independent multiple choice market holds for its
// traders and liquidity providers, counted from its shares. Each mana that
// came in (a bet, an ante, a subsidy) put one YES and one NO share into the
// pool or a trader's hands, or fewer where an add threw shares of one side
// away to hold the price (cpmm-multi-1's subsidies and custom starting odds).
// Each mana that went back out (a sale, a redemption) took one of each with
// it. So neither the YES nor the NO shares outstanding number more than the
// mana the answer holds, and the larger of the two counts it most closely:
// short by the smaller of what the two sides have thrown away, so exactly on
// an answer that has only ever been cpmm-multi-2, which discards nothing.
// Subsidy still pending is mana too: the answer's own, and its share of the
// market's.
//
// A YES resolution pays out the YES shares and the pending subsidy, and a NO
// resolution the NO shares and the pending subsidy, so this is also the most
// the answer pays out when it resolves YES, NO or to a probability. Like
// those payouts, it takes the positions' recorded shares as they are.
export const getIndependentMultiAnswerBacking = (
  answer: Answer,
  answerMetrics: ContractMetric[],
  contractSubsidyPoolShare: number
) => {
  const yesShares =
    answer.poolYes + sumBy(answerMetrics, (m) => m.totalShares?.YES ?? 0)
  const noShares =
    answer.poolNo + sumBy(answerMetrics, (m) => m.totalShares?.NO ?? 0)
  return (
    Math.max(yesShares, noShares) +
    (answer.subsidyPool ?? 0) +
    (contractSubsidyPoolShare ?? 0)
  )
}

// Rounding allowed when comparing what a cancelled answer holds with what it
// refunds, as a fraction of the amounts compared. Both are sums over every
// position in the answer, equal on paper whenever every answer was open for
// every subsidy, so the comparison must not turn on their last few bits.
const CANCEL_BACKING_TOLERANCE = 1e-9

// A cancelled answer of an independent multiple choice market refunds its
// traders what they put in and its liquidity providers what they did, out of
// what it holds (getIndependentMultiAnswerBacking) and no more.
//
// Provisions made to the answer itself went into its pool or its pending
// subsidy in full, and are refunded in full: its ante, a subsidy for this
// answer, and its share of a whole-market provision that records the answers
// it was split among (`answerLiquidities` carries all three).
//
// A whole-market provision that records no answers went into the market's
// pending pool, which the drizzle moved into whichever answers were open at
// each tick. What an answer holds of one can only be estimated, and it is
// refunded out of what the answer holds beyond the refunds above:
//
// - `sharedLiquidities` carries each such provision at its estimated share
//   (getIndependentMultiFixedPayouts). They are refunded first, each scaled
//   alike if the answer holds less than they come to. Such a provision used
//   to be refunded at amount / number of answers by every cancelled answer,
//   whatever it had received: an answer listed after a subsidy had drizzled
//   into the others refunded mana it never had, while the others paid the
//   subsidy out too.
// - `furtherLiquidities` carries the same provisions at how much more of
//   each the answer can be holding: more than the estimate, or some of one
//   it is estimated to hold none of (listed while the pool was still
//   draining). What the answer holds beyond the estimates is theirs, and
//   goes back to them in proportion, none getting more than it put in. Left
//   in a cancelled answer it would be nobody's.
//
// Between two such provisions in one answer the split is an estimate: nothing
// records how much of each the answer took.
//
// So a cancellation never refunds mana the answer doesn't hold, whatever the
// provisions record, and leaves none behind that a provision can account for.
//
// The traders' and the answer's own provisions' refunds are what they were:
// what each put in. (On an answer traded while fees were charged, that
// already came to more than the answer holds, by the fees that left the
// market. The whole-market provisions go without first.)
//
// A cpmm-multi-1 answer that has thrown away shares of both sides (subsidies
// that reached it on both sides of 50%, or custom starting odds and a subsidy
// on the other side) is counted short by the smaller of the two, and refunds
// that much less.
export const getIndependentMultiCancelPayouts = (
  answer: Answer,
  contractMetrics: ContractMetric[],
  answerLiquidities: LiquidityProvision[],
  sharedLiquidities: LiquidityProvision[],
  contractSubsidyPoolShare: number,
  furtherLiquidities: LiquidityProvision[] = []
): PayoutInfo => {
  const answerMetrics = contractMetrics.filter(
    (metric) => metric.answerId === answer.id
  )
  const { traderPayouts, liquidityPayouts: answerLiquidityPayouts } =
    getFixedCancelPayouts(answerMetrics, answerLiquidities)

  const backing = getIndependentMultiAnswerBacking(
    answer,
    answerMetrics,
    contractSubsidyPoolShare
  )
  const otherRefunds =
    sumBy(traderPayouts, (p) => p.payout) +
    sumBy(answerLiquidityPayouts, (p) => p.payout)
  // What's left for the whole-market provisions.
  const available = Math.max(backing - otherRefunds, 0)
  const tolerance =
    CANCEL_BACKING_TOLERANCE * (Math.abs(backing) + Math.abs(otherRefunds))
  // A pool or a position that isn't a number vouches for nothing, and every
  // comparison with it is false: refund none of these provisions rather than
  // all of them.
  const counted = Number.isFinite(backing) && Number.isFinite(otherRefunds)

  const sharedRefund = sumBy(sharedLiquidities, (l) => l.amount)
  // Only provisions are scaled down. A withdrawal recorded against the whole
  // market (a negative amount) is still charged in full.
  const sharedProvided = sumBy(sharedLiquidities, (l) => Math.max(l.amount, 0))
  const sharedWithdrawn = sharedRefund - sharedProvided

  let scale = 1
  if (!counted) {
    scale = 0
  } else if (sharedRefund > available + tolerance && sharedProvided > 0) {
    scale = Math.min(
      1,
      Math.max(0, (available - sharedWithdrawn) / sharedProvided)
    )
  }
  const sharedLiquidityPayouts = sharedLiquidities.map((liquidity) => ({
    userId: liquidity.userId,
    payout: liquidity.amount > 0 ? liquidity.amount * scale : liquidity.amount,
  }))

  // What the answer holds beyond the shares, to the provisions that can have
  // put it there.
  const beyondShares = counted && scale === 1 ? available - sharedRefund : 0
  const further = furtherLiquidities.filter(
    (l) => Number.isFinite(l.amount) && l.amount > 0
  )
  const furtherRoom = sumBy(further, (l) => l.amount)
  const furtherRefund =
    beyondShares > tolerance && furtherRoom > 0
      ? Math.min(beyondShares, furtherRoom)
      : 0
  const furtherLiquidityPayouts =
    furtherRefund > 0
      ? further.map((liquidity) => ({
          userId: liquidity.userId,
          payout: (liquidity.amount * furtherRefund) / furtherRoom,
        }))
      : []

  return {
    traderPayouts,
    liquidityPayouts: answerLiquidityPayouts.concat(
      sharedLiquidityPayouts,
      furtherLiquidityPayouts
    ),
    ...(scale < 1
      ? { withheldLiquidityRefund: sharedProvided * (1 - scale) }
      : {}),
  }
}

export const getStandardFixedPayouts = (
  outcome: string, // Will be 'YES' or 'NO'
  contract: CPMMContract,
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[]
): PayoutInfo => {
  const traderPayouts = contractMetrics.map((metric) => {
    const shares = metric.totalShares[outcome] || 0
    return {
      userId: metric.userId,
      payout: shares,
    }
  })

  const liquidityPayouts = getLiquidityPoolPayouts(
    contract,
    outcome,
    liquidities
  )

  return {
    traderPayouts,
    liquidityPayouts,
  }
}

export const getMultiFixedPayouts = (
  answers: Answer[],
  resolutions: { [answerId: string]: number },
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[],
  contractSubsidyPool: number
): PayoutInfo => {
  const traderPayouts = contractMetrics
    .map((metric) => {
      let payout = 0
      const answer = answers.find((answer) => answer.id === metric.answerId)
      if (!answer) return { userId: metric.userId, payout }
      for (const outcome of ['YES', 'NO']) {
        const weight = resolutions[answer.id] ?? 0
        const outcomeWeight = outcome === 'YES' ? weight : 1 - weight
        const shares = metric.totalShares[outcome] ?? 0
        payout += shares * outcomeWeight
      }
      return {
        userId: metric.userId,
        payout,
      }
    })
    .filter(({ payout }) => payout !== 0)

  const liquidityPayouts = getMultiLiquidityPoolPayouts(
    answers,
    resolutions,
    liquidities,
    contractSubsidyPool
  )

  return {
    traderPayouts,
    liquidityPayouts,
  }
}

export const getIndependentMultiYesNoPayouts = (
  answer: Answer,
  outcome: 'YES' | 'NO',
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[],
  contractSubsidyPoolShare: number
): PayoutInfo => {
  const traderPayouts = contractMetrics
    .filter((metric) => metric.answerId === answer.id)
    .map((metric) => {
      const shares = metric.totalShares[outcome] || 0
      return {
        userId: metric.userId,
        payout: shares,
      }
    })
  const resolution = outcome === 'YES' ? 1 : 0

  const liquidityPayouts = getIndependentMultiLiquidityPoolPayouts(
    answer,
    resolution,
    liquidities,
    contractSubsidyPoolShare
  )

  return {
    traderPayouts,
    liquidityPayouts,
  }
}

// What the pools and pending liquidity pay each provider where rows carry
// pending liquidity of their provider's own (hasOwnPending): that comes back
// to its provider whole, and the pools' payout and the pending liquidity
// that belongs to every provider (what the buckets hold beyond the rows')
// are split by LP shares. Each provider's own part is what the bucket holds
// for their rows, so no more is ever paid out than the buckets and the
// pools hold (getPendingBucketSplit). `poolTerms` add up to what the pools
// pay. Everything is added up exactly, and every payout paid however
// small.
const getLiquidityPayoutsWithOwnPending = (
  liquidities: LiquidityProvision[],
  poolTerms: number[],
  buckets: PendingBuckets
) => {
  const split = getPendingBucketSplit(buckets, liquidities)
  const own = getOwnPendingByUser(split)
  const byShares = sumExactlyIfPossible([...poolTerms, getJointPending(split)])
  const weights = getCpmmLiquidityPoolWeights(liquidities)
  const payouts = Object.keys({ ...weights, ...own })
    .map((userId) => ({
      userId,
      payout: sumExactlyIfPossible([
        own[userId] ?? 0,
        byShares > 0 ? (weights[userId] ?? 0) * byShares : 0,
      ]),
    }))
    .filter(({ payout }) => payout > 0)
  return withExactTotal(
    payouts,
    sumExactlyIfPossible([...Object.values(own), byShares > 0 ? byShares : 0])
  )
}

// Payouts that add up exactly to `total`, as the decimals they are credited
// as. Each provider's is rounded on its own, so together they can be a hair
// off (three equal holders of 100 are each paid 33.33333333333333): the
// largest payout, then the first by user id, takes the difference, where it
// is within rounding of that payout and leaves it positive. Otherwise, or
// where no double makes the sum exact, they are as they were. The sum is
// exact as each payout's shortest decimal form; added up as PostgreSQL
// numerics, the credits can still be about 1e-14 off the total (200 paid to
// three holders comes to 200.00000000000001), as every payout on the site
// is a double. That is left as it is.
const withExactTotal = (
  payouts: { userId: string; payout: number }[],
  total: number
) => {
  if (payouts.length < 2 || !(Number.isFinite(total) && total > 0))
    return payouts
  const values = payouts.map((p) => p.payout)
  if (!values.every(Number.isFinite)) return payouts
  if (exactDecimalSum(values) === total) return payouts
  const [largest] = sortBy(payouts, [(p) => -p.payout, (p) => p.userId])
  const others = payouts.filter((p) => p !== largest).map((p) => p.payout)
  const settled = exactDecimalSum([total, ...others.map((x) => -x)])
  if (
    !(settled > 0) ||
    !(
      Math.abs(settled - largest.payout) <=
      1e-12 * Math.max(1, largest.payout)
    ) ||
    exactDecimalSum([...others, settled]) !== total
  )
    return payouts
  return payouts.map((p) => (p === largest ? { ...p, payout: settled } : p))
}

export const getLiquidityPoolPayouts = (
  contract: CPMMContract,
  outcome: string,
  liquidities: LiquidityProvision[]
) => {
  const { pool, subsidyPool } = contract
  if (liquidities.some(hasOwnPending))
    return getLiquidityPayoutsWithOwnPending(liquidities, [pool[outcome]], {
      market: subsidyPool ?? 0,
      answers: {},
    })
  const finalPool = pool[outcome] + (subsidyPool ?? 0)
  // Paid however small, or a withdrawal that left it small would cost the
  // providers what is left (removeContractLiquidityInTx).
  if (!(finalPool > 0)) return []

  const weights = getCpmmLiquidityPoolWeights(liquidities)

  return withExactTotal(
    Object.entries(weights).map(([providerId, weight]) => ({
      userId: providerId,
      payout: weight * finalPool,
    })),
    finalPool
  )
}

export const getIndependentMultiLiquidityPoolPayouts = (
  answer: Answer,
  resolution: number,
  liquidities: LiquidityProvision[],
  contractSubsidyPoolShare: number
) => {
  const poolPayout =
    resolution * answer.poolYes + (1 - resolution) * answer.poolNo
  // Include undrizzled subsidy pools: answer's own + share of contract's
  const payout =
    poolPayout + (answer.subsidyPool ?? 0) + (contractSubsidyPoolShare ?? 0)
  const weightsByUser = getCpmmLiquidityPoolWeights(liquidities)
  // Every provider is paid their share, however small, as on every other
  // market (getMultiLiquidityPoolPayouts, getLiquidityPoolPayouts). Payouts
  // under Ṁ0.001 used to be left out here, and that mana was paid to
  // nobody. The resolution notice still leaves them out
  // (LIQUIDITY_PAYOUT_NOTICE_MIN in resolve-market-helpers.ts).
  return Object.entries(weightsByUser)
    .map(([userId, weight]) => ({
      userId,
      payout: weight * payout,
    }))
    .filter(({ payout }) => payout > 0)
}

export const getMultiLiquidityPoolPayouts = (
  answers: Answer[],
  resolutions: { [answerId: string]: number },
  liquidities: LiquidityProvision[],
  contractSubsidyPool: number
) => {
  // What the pools pay, with the undrizzled subsidy pools, like binary
  // markets do, added up exactly (exactSum): a withdrawal takes its amount
  // off this to within Ṁ0.0001 (removeContractLiquidityInTx), and the sum
  // of many answers' pools would otherwise round by more.
  const poolTerms = answers.flatMap((answer) => {
    const weight = resolutions[answer.id] ?? 0
    return [weight * answer.poolYes, (1 - weight) * answer.poolNo]
  })
  if (liquidities.some(hasOwnPending))
    return getLiquidityPayoutsWithOwnPending(liquidities, poolTerms, {
      market: contractSubsidyPool ?? 0,
      answers: Object.fromEntries(
        answers.map((a) => [a.id, a.subsidyPool ?? 0])
      ),
    })
  const terms = [
    ...poolTerms,
    contractSubsidyPool,
    ...answers.map((a) => a.subsidyPool ?? 0),
  ]
  // Pools of 2^1000 shares and up, past what exactSum adds up, are added
  // up plainly, as before, rather than paying nobody.
  const totalPayout = sumExactlyIfPossible(terms)
  const weightsByUser = getCpmmLiquidityPoolWeights(liquidities)
  // Every provider is paid their share, however small, as on a binary
  // market: leaving out payouts under some cut-off would cost a provider
  // whose share a withdrawal had made small.
  return withExactTotal(
    Object.entries(weightsByUser)
      .map(([userId, weight]) => ({
        userId,
        payout: weight * totalPayout,
      }))
      .filter(({ payout }) => payout > 0),
    totalPayout
  )
}

export const getMktFixedPayouts = (
  contract: CPMMContract,
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[],
  resolutionProbability: number
): PayoutInfo => {
  const outcomeProbs = {
    YES: resolutionProbability,
    NO: 1 - resolutionProbability,
  }

  const traderPayouts = contractMetrics.map((metric) => {
    const yesShares = metric.totalShares['YES'] || 0
    const noShares = metric.totalShares['NO'] || 0
    return {
      userId: metric.userId,
      payout: yesShares * outcomeProbs.YES + noShares * outcomeProbs.NO,
    }
  })

  const liquidityPayouts =
    contract.mechanism === 'cpmm-1'
      ? getLiquidityPoolProbPayouts(contract, outcomeProbs, liquidities)
      : []

  return {
    traderPayouts,
    liquidityPayouts,
  }
}

export const getIndependentMultiMktPayouts = (
  answer: Answer,
  contractMetrics: ContractMetric[],
  liquidities: LiquidityProvision[],
  resolutionProbability: number,
  contractSubsidyPoolShare: number
): PayoutInfo => {
  const outcomeProbs = {
    YES: resolutionProbability,
    NO: 1 - resolutionProbability,
  }
  const traderPayouts = contractMetrics
    .filter((metric) => metric.answerId === answer.id)
    .map((metric) => {
      const yesShares = metric.totalShares['YES'] ?? 0
      const noShares = metric.totalShares['NO'] ?? 0
      return {
        userId: metric.userId,
        payout: yesShares * outcomeProbs.YES + noShares * outcomeProbs.NO,
      }
    })

  const liquidityPayouts = getIndependentMultiLiquidityPoolPayouts(
    answer,
    resolutionProbability,
    liquidities,
    contractSubsidyPoolShare
  )

  return {
    traderPayouts,
    liquidityPayouts,
  }
}

export const getLiquidityPoolProbPayouts = (
  contract: CPMMContract,
  outcomeProbs: { [outcome: string]: number },
  liquidities: LiquidityProvision[]
) => {
  const { pool, subsidyPool } = contract

  if (liquidities.some(hasOwnPending))
    return getLiquidityPayoutsWithOwnPending(
      liquidities,
      Object.keys(pool).map((o) => pool[o] * (outcomeProbs[o] ?? 0)),
      { market: subsidyPool ?? 0, answers: {} }
    )
  const weightedPool = sumBy(
    Object.keys(pool),
    (o) => pool[o] * (outcomeProbs[o] ?? 0)
  )
  const finalPool = weightedPool + (subsidyPool ?? 0)
  // Paid however small, as getLiquidityPoolPayouts.
  if (!(finalPool > 0)) return []

  const weights = getCpmmLiquidityPoolWeights(liquidities)

  return withExactTotal(
    Object.entries(weights).map(([providerId, weight]) => ({
      userId: providerId,
      payout: weight * finalPool,
    })),
    finalPool
  )
}
