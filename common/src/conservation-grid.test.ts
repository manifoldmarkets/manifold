// cpmm-multi-2 conservation grid (Level-1, jest).
//
// Drives the REAL vendor calc + payout functions through create -> trades -> add-liquidity
// -> resolve scenarios and asserts the master conservation law:
//
//     Sum over all users (final balance - initial balance) + fees collected == 0
//
// (the market neither creates nor destroys mana; fees are the only sink — currently 0).
// Plus per-step invariants: Sum p == 1 (sum-to-one), prob in (0,1), and the GP16 conservation
// locus T_i^YES - T_i^NO constant across answers. This is the bug class that hid the m>1
// basket leak (calc-layer); it would have caught it (self-verified below).
//
// Scenario shapes are drawn from the pairwise covering array
// (tasks/cpmm_multi_2/covering-array.txt). Coverage now spans the calc layer end to end:
// create (sum-to-one + independent Set), single/multibet buy, resting limit makers, sells
// (partial / sell-all round-trip), whole-market AND per-answer add-liquidity, resolve.
// Remaining gaps live in the instance harness (validate_lifecycle.py), not here: real
// API/DB plumbing, drizzle scheduling, and the v1->v2 conversion lifecycle.
import { mapValues, sum, sumBy } from 'lodash'
import { Answer } from './answer'
import { LimitBet } from './bet'
import {
  addAnswerToCpmmMulti2Pools,
  addCpmmLiquidity,
  canDeployCpmmMulti2Liquidity,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  addCpmmMultiLiquidityToAnswersIndependentlyV2,
  calculateCpmmMultiSumsToOneSale,
  calculateCpmmSale,
  computeFills,
  cpmmMulti2SumToOnePools,
  getCpmmProbability,
  isDeepenableProb,
  isDrainedPool,
  pForProbability,
} from './calculate-cpmm'
import {
  calculateCpmmMultiArbitrageBet,
  CPMM_MULTI_2_UNPRICED_ERROR,
  calculateCpmmMultiArbitrageYesBets,
  cpmmMultiTradeMissesSumToOne,
} from './calculate-cpmm-arbitrage'
import { noFees, getFeeTotal } from './fees'
import {
  getFixedCancelPayouts,
  getIndependentMultiYesNoPayouts,
  getMultiFixedPayouts,
} from './payouts-fixed'
import { ContractMetric } from './contract-metric'
import { LiquidityProvision } from './liquidity-provision'
import { CPMMMulti, MAX_CPMM_PROB, MIN_CPMM_PROB } from './contract'
import { fitAnswerProbs } from './answer-probs'
import { floatingEqual } from './util/math'
import {
  getNewContract,
  MAX_ANSWER_PROB,
  MIN_ANSWER_PROB,
} from './new-contract'

// --- creation pools: the REAL production construction (was a local replica; a drifted
// copy would validate the copy, not the shipping code) ------------------------------
const sumToOnePools = cpmmMulti2SumToOnePools

// What placeBet answers a cpmm-multi-2 trade that drains a pool (isDrainedPool).
const DRAINED_POOL_REFUSAL = 'Trade too large for current liquidity pool.'

// The split cpmm-multi-2 made before new answers opened at 2%
// (addAnswerToCpmmMulti2Pools): Other's pool cut in two, each half at half
// Other's price, and the fee spread over the market, as far as the markets
// built with it below needed it.
type Pools = {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}
const halvingSplit = (
  pools: Pools,
  otherId: string,
  newId: string,
  fee: number
): Pools => {
  const { pool, p } = pools[otherId]
  const half = { YES: pool.YES - pool.NO + pool.NO / 2, NO: pool.NO / 2 }
  const halfP = pForProbability(half, getCpmmProbability(pool, p) / 2)
  // Below, the old split kept p at 0.01 and moved NO into the listed answers.
  if (!(halfP >= 0.01)) throw new Error('Needs the rest of the old split')
  const split = {
    ...pools,
    [otherId]: { pool: half, p: halfP },
    [newId]: { pool: { ...half }, p: halfP },
  }
  return mapValues(
    addCpmmMultiLiquidityAnswersSumToOneV2(split, fee),
    ({ pool, p }) => ({ pool, p })
  )
}

function setPools(q: number[], ante: number) {
  const L = ante / q.length
  return q.map((qi) => ({ poolYes: L, poolNo: L, p: qi })) // balanced => prob = p = q
}

type Cfg = {
  n: number
  probs: 'balanced' | 'skewed' | 'extreme'
  type: 'mc_sumone' | 'set_indep'
}

const PROB_SETS: Record<string, Record<number, number[]>> = {
  balanced: { 2: [0.5, 0.5], 3: [1 / 3, 1 / 3, 1 / 3], 5: Array(5).fill(0.2) },
  skewed: {
    2: [0.7, 0.3],
    3: [0.55, 0.3, 0.15],
    5: [0.4, 0.25, 0.18, 0.1, 0.07],
  },
  extreme: {
    2: [0.92, 0.08],
    3: [0.85, 0.1, 0.05],
    5: [0.8, 0.1, 0.05, 0.03, 0.02],
  },
}

// --- the conservation harness ---------------------------------------------------------------
class Sim {
  answers: Answer[]
  type: Cfg['type']
  ante: number
  balances: Record<string, number> = {}
  fees = 0
  liquidities: LiquidityProvision[] = []
  // trader positions: key `${user}|${answerId}` -> {YES, NO, invested, sold}
  pos = new Map<
    string,
    { YES: number; NO: number; invested: number; sold: number }
  >()
  // resting limit orders (makers). Threaded into every calc; the `makers` the calc returns
  // are applied to maker users here. Makers are NOT balance-capped — vendor's own multi-bet/
  // sell simulation assumes infinite maker balance (sell-shares.ts), and computeFills skips
  // the cap when balanceByUserId lacks the user, so we pass {} for balances and the real
  // unfilled book here.
  unfilled: LimitBet[] = []
  // placeBet refuses a cpmm-multi-2 trade that drains a pool side outright
  // (isDrainedPool). Off by default: the rows below never get near it.
  refuseDrainedPools = false
  // Answers the old halving split cut off a tiny Other are hair triggers (see
  // check); only the markets built to have them allow them.
  allowHairTriggers = false
  // placeBet also refuses a single-answer cpmm-multi-2 trade that leaves the
  // probabilities missing summing to one (cpmmMultiTradeMissesSumToOne). Off
  // by default: only those markets get near it.
  refuseUnpricedTrades = false
  // Whole-market subsidy no answer could take as depth, waiting as the drizzle
  // leaves it; resolution pays it out.
  contractSubsidy = 0
  private lpId = 0
  private limitId = 0

  private guardPools(pools: { [outcome: string]: number }[]) {
    if (this.refuseDrainedPools && pools.some(isDrainedPool))
      throw new Error(DRAINED_POOL_REFUSAL)
  }

  private guardSumToOne(poolById: Map<string, { [o: string]: number }>) {
    if (
      this.refuseUnpricedTrades &&
      cpmmMultiTradeMissesSumToOne(this.answers, Object.fromEntries(poolById))
    )
      throw new Error(CPMM_MULTI_2_UNPRICED_ERROR)
  }

  // `answers` opens the market on answers built elsewhere (getNewContract) instead of a
  // PROB_SETS row; `ante` must then be what they were funded with.
  constructor(cfg: Cfg, creator = 'creator', ante = 1000, answers?: Answer[]) {
    this.type = cfg.type
    this.ante = ante
    if (answers) {
      this.answers = answers
    } else {
      const q =
        cfg.type === 'mc_sumone'
          ? normalize(PROB_SETS[cfg.probs][cfg.n])
          : PROB_SETS[cfg.probs][cfg.n]
      const pools =
        cfg.type === 'mc_sumone' ? sumToOnePools(q, ante) : setPools(q, ante)
      this.answers = pools.map((pl, i) =>
        mkAnswer(i, pl.poolYes, pl.poolNo, pl.p)
      )
    }
    this.spend(creator, ante)
    this.liquidities.push({
      id: `lp${this.lpId++}`,
      userId: creator,
      contractId: 'c',
      createdTime: 0,
      isAnte: true,
      amount: ante,
    })
    this.check('create')
  }

  private spend(user: string, amount: number) {
    this.balances[user] = (this.balances[user] ?? 0) - amount
  }
  private credit(user: string, amount: number) {
    this.balances[user] = (this.balances[user] ?? 0) + amount
  }
  private posOf(user: string, answerId: string) {
    const k = `${user}|${answerId}`
    if (!this.pos.has(k))
      this.pos.set(k, { YES: 0, NO: 0, invested: 0, sold: 0 })
    return this.pos.get(k)!
  }

  // Place a resting limit order (maker). Returns the LimitBet so tests can inspect whether it
  // interacted (bet.amount stays 0 and !isCancelled => untouched).
  placeLimit(
    user: string,
    answerIndex: number,
    outcome: 'YES' | 'NO',
    limitProb: number,
    orderAmount: number
  ): LimitBet {
    const a = this.answers[answerIndex]
    const bet: LimitBet = {
      id: `L${this.limitId++}`,
      userId: user,
      contractId: 'c',
      answerId: a.id,
      createdTime: this.limitId,
      amount: 0,
      loanAmount: 0,
      outcome,
      shares: 0,
      probBefore: a.prob,
      probAfter: a.prob,
      fees: noFees,
      isRedemption: false,
      orderAmount,
      limitProb,
      isFilled: false,
      isCancelled: false,
      fills: [],
    } as LimitBet
    this.unfilled.push(bet)
    return bet
  }

  // Apply the maker fills a calc produced: the maker pays `amount`, gains `shares` of their
  // outcome, and the resting order's filled amount accumulates on the book. This is the maker
  // side of conservation — it MUST be counted or `Sum deltas + fees` will not close.
  private applyMakers(
    makers: { bet: LimitBet; amount: number; shares: number }[],
    ordersToCancel: LimitBet[] = []
  ) {
    for (const m of makers) {
      const book = this.unfilled.find((b) => b.id === m.bet.id)
      if (!book) continue
      this.spend(m.bet.userId, m.amount) // maker pays mana
      const pos = this.posOf(m.bet.userId, m.bet.answerId!)
      pos[m.bet.outcome as 'YES' | 'NO'] += m.shares
      pos.invested += m.amount // a CANCEL refunds it, as it does a taker's
      book.amount += m.amount
      book.shares += m.shares
      book.fills.push({
        matchedBetId: null,
        amount: m.amount,
        shares: m.shares,
        timestamp: 0,
      })
      if (Math.abs(book.amount) >= book.orderAmount - 1e-6) book.isFilled = true
    }
    for (const o of ordersToCancel) {
      const book = this.unfilled.find((b) => b.id === o.id)
      if (book) book.isCancelled = true
    }
    // a filled / cancelled order leaves the book (no further fills).
    this.unfilled = this.unfilled.filter((b) => !b.isFilled && !b.isCancelled)
  }

  // apply a bet result (newBetResult-style: {answer, takers}) for `outcome` to user state
  private applyResult(
    user: string,
    r: { answer: Answer; takers: { amount: number; shares: number }[] },
    outcome: 'YES' | 'NO'
  ) {
    const p = this.posOf(user, r.answer.id)
    const amt = sumBy(r.takers, (t) => t.amount)
    const sh = sumBy(r.takers, (t) => t.shares)
    p[outcome] += sh
    if (amt >= 0) p.invested += amt
    else p.sold += -amt
    this.spend(user, amt) // negative amt (redemption/sell) credits back
  }

  buy(
    user: string,
    answerIndex: number,
    outcome: 'YES' | 'NO',
    amount: number
  ) {
    if (this.type === 'set_indep') {
      // an independent answer is its own binary CPMM — single trade, NO cross-answer arb.
      const a = this.answers[answerIndex]
      // As placeBet does (computeCpmmBet): a market order stops at the 1%/99% price
      // bounds, so a big enough one only spends part of `amount`.
      const { takers, cpmmState } = computeFills(
        {
          pool: { YES: a.poolYes, NO: a.poolNo },
          p: a.p,
          collectedFees: noFees,
        },
        outcome,
        amount,
        undefined,
        [],
        {},
        { max: MAX_CPMM_PROB, min: MIN_CPMM_PROB },
        true
      )
      // placeBet keeps an answer's p through a trade (the fill's re-derived p
      // only drifts from it).
      const { pool: newPool } = cpmmState
      this.guardPools([newPool])
      const spent = sumBy(takers, (t) => t.amount)
      const shares = sumBy(takers, (t) => t.shares)
      this.answers = this.answers.map((x, i) =>
        i === answerIndex
          ? {
              ...x,
              poolYes: newPool.YES,
              poolNo: newPool.NO,
              prob: getCpmmProbability(newPool, x.p),
            }
          : x
      )
      const p = this.posOf(user, a.id)
      p[outcome] += shares
      p.invested += spent
      this.spend(user, spent)
      this.check(`set buy ${outcome} a${answerIndex} M$${amount} by ${user}`)
      return
    }
    const res = calculateCpmmMultiArbitrageBet(
      this.answers,
      this.answers[answerIndex],
      outcome,
      amount,
      undefined,
      this.unfilled,
      {},
      noFees,
      'cpmm-multi-2'
    )
    this.guardPools([
      res.newBetResult.cpmmState.pool,
      ...res.otherBetResults.map((o) => o.cpmmState.pool),
    ])
    // single-bet path returns no updatedAnswers — rebuild pools from each leg's cpmmState.
    const poolById = new Map<string, { [o: string]: number }>()
    poolById.set(res.newBetResult.answer.id, res.newBetResult.cpmmState.pool)
    for (const o of res.otherBetResults)
      poolById.set(o.answer.id, o.cpmmState.pool)
    this.guardSumToOne(poolById)
    this.answers = this.answers.map((a) => {
      const pl = poolById.get(a.id)
      return pl
        ? {
            ...a,
            poolYes: pl.YES,
            poolNo: pl.NO,
            prob: getCpmmProbability(pl as any, a.p),
          }
        : a
    })
    // newBetResult is the traded answer (`outcome`); otherBetResults are the arbed legs.
    this.applyResult(user, res.newBetResult as any, outcome)
    for (const o of res.otherBetResults)
      this.applyResult(user, o as any, outcome === 'YES' ? 'NO' : 'YES')
    this.applyMakers(
      [res.newBetResult, ...res.otherBetResults].flatMap(
        (r: any) => r.makers ?? []
      ),
      [res.newBetResult, ...res.otherBetResults].flatMap(
        (r: any) => r.ordersToCancel ?? []
      )
    )
    this.fees += getFeeTotal(res.newBetResult.totalFees)
    this.check(`buy ${outcome} a${answerIndex} M$${amount} by ${user}`)
  }

  multibet(user: string, basketIdx: number[], amount: number) {
    const res = calculateCpmmMultiArbitrageYesBets(
      this.answers,
      basketIdx.map((i) => this.answers[i]),
      amount,
      undefined,
      this.unfilled,
      {},
      noFees,
      'cpmm-multi-2'
    )
    this.answers = res.updatedAnswers as Answer[]
    for (const r of res.newBetResults) this.applyResult(user, r as any, 'YES')
    for (const r of res.otherBetResults) this.applyResult(user, r as any, 'NO')
    this.applyMakers(
      [...res.newBetResults, ...res.otherBetResults].flatMap(
        (r: any) => r.makers ?? []
      ),
      [...res.newBetResults, ...res.otherBetResults].flatMap(
        (r: any) => r.ordersToCancel ?? []
      )
    )
    this.check(`multibet {${basketIdx}} M$${amount} by ${user}`)
  }

  // Sell `shares` of `outcome` that `user` holds on answer `answerIndex`.
  // Drives the REAL vendor sale calc (calculateCpmmSale for Set, the sum-to-one arb sale
  // otherwise). Conservation model, verified against vendor (calculate-cpmm-arbitrage.ts
  // calculateCpmmMultiArbitrageSellYes/No):
  //   - the seller's position in the sold answer drops by `shares`;
  //   - the seller's balance rises by `saleValue`;
  //   - every answer's pool moves to the calc's final state.
  // The cross-answer arb legs (otherBetResults) each get a redemption fill that EXACTLY
  // cancels their arb buy (net amount 0, net shares 0), so they move pools only — the seller
  // gains no other-answer position, and the cost of moving those pools is already folded into
  // `saleValue` via the sold answer's arb taker. (Self-checked: dropping any of the three
  // updates, or the otherBetResults pool moves, breaks the conservation oracle below.)
  sell(
    user: string,
    answerIndex: number,
    outcome: 'YES' | 'NO',
    shares: number
  ) {
    const answerToSell = this.answers[answerIndex]
    if (this.type === 'set_indep') {
      const { cpmmState, saleValue, fees, makers } = calculateCpmmSale(
        {
          pool: { YES: answerToSell.poolYes, NO: answerToSell.poolNo },
          p: answerToSell.p,
          collectedFees: noFees,
        },
        shares,
        outcome,
        this.unfilled.filter((b) => b.answerId === answerToSell.id),
        {}
      )
      this.guardPools([cpmmState.pool])
      this.answers = this.answers.map((x, i) =>
        i === answerIndex
          ? {
              ...x,
              poolYes: cpmmState.pool.YES,
              poolNo: cpmmState.pool.NO,
              prob: getCpmmProbability(cpmmState.pool, x.p),
            }
          : x
      )
      const p = this.posOf(user, answerToSell.id)
      p[outcome] -= shares
      p.sold += saleValue
      this.credit(user, saleValue)
      this.applyMakers((makers as any) ?? [])
      this.fees += getFeeTotal(fees)
      this.check(`set sell ${outcome} ${shares}sh a${answerIndex} by ${user}`)
      return
    }
    const { saleValue, newBetResult, otherBetResults } =
      calculateCpmmMultiSumsToOneSale(
        this.answers,
        answerToSell,
        shares,
        outcome,
        undefined,
        this.unfilled,
        {},
        noFees,
        'cpmm-multi-2'
      )
    this.guardPools([
      newBetResult.cpmmState.pool,
      ...otherBetResults.map((o) => o.cpmmState.pool),
    ])
    // sold answer pool by known id (newBetResult carries no `answer`); arb legs by their id.
    const poolById = new Map<string, { [o: string]: number }>()
    poolById.set(answerToSell.id, newBetResult.cpmmState.pool)
    for (const o of otherBetResults) poolById.set(o.answer.id, o.cpmmState.pool)
    this.guardSumToOne(poolById)
    this.answers = this.answers.map((a) => {
      const pl = poolById.get(a.id)
      return pl
        ? {
            ...a,
            poolYes: pl.YES,
            poolNo: pl.NO,
            prob: getCpmmProbability(pl as any, a.p),
          }
        : a
    })
    const pos = this.posOf(user, answerToSell.id)
    pos[outcome] -= shares
    pos.sold += saleValue
    this.credit(user, saleValue)
    this.applyMakers(
      [newBetResult, ...otherBetResults].flatMap((r: any) => r.makers ?? []),
      [newBetResult, ...otherBetResults].flatMap(
        (r: any) => r.ordersToCancel ?? []
      )
    )
    this.fees +=
      getFeeTotal(newBetResult.totalFees) +
      sumBy(otherBetResults, (r) => getFeeTotal(r.totalFees))
    this.check(`sell ${outcome} ${shares}sh a${answerIndex} by ${user}`)
  }

  // current YES/NO shares a user holds on an answer (for "sell what you bought").
  sharesOf(user: string, answerIndex: number, outcome: 'YES' | 'NO') {
    return this.posOf(user, this.answers[answerIndex].id)[outcome]
  }

  // Add liquidity. With `answerIndex` set, subsidize a SINGLE answer (its own binary CPMM) via
  // the same lossless float-p deepen the per-answer drizzle (drizzleAnswer) realizes — this is
  // the `liq_target=single_outcome` covering-array case. Without it, whole-market (every answer).
  // Both model the add as the deepen the drizzle eventually applies, so the mana sits in pools and
  // is read by getMultiLiquidityPoolPayouts at resolution.
  addLiquidity(user: string, amount: number, answerIndex?: number) {
    if (answerIndex !== undefined) {
      const a = this.answers[answerIndex]
      if (
        !isDeepenableProb(
          getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
        )
      ) {
        // The drizzle leaves this subsidy pending; resolution pays it out.
        this.answers = this.answers.map((x, i) =>
          i === answerIndex ? { ...x, subsidyPool: x.subsidyPool + amount } : x
        )
        this.spend(user, amount)
        this.liquidities.push({
          id: `lp${this.lpId++}`,
          userId: user,
          contractId: 'c',
          createdTime: this.lpId,
          amount,
          answerId: a.id,
        })
        return
      }
      const { newPool, newP } = addCpmmLiquidity(
        { YES: a.poolYes, NO: a.poolNo },
        a.p,
        amount
      )
      this.answers = this.answers.map((x, i) =>
        i === answerIndex
          ? {
              ...x,
              poolYes: newPool.YES,
              poolNo: newPool.NO,
              p: newP,
              prob: getCpmmProbability(newPool, newP),
            }
          : x
      )
      this.spend(user, amount)
      this.liquidities.push({
        id: `lp${this.lpId++}`,
        userId: user,
        contractId: 'c',
        createdTime: this.lpId,
        amount,
        answerId: a.id,
      })
      this.check(
        `per-answer addLiquidity a${answerIndex} M$${amount} by ${user}`
      )
      return
    }
    const map = Object.fromEntries(
      this.answers.map((a) => [
        a.id,
        { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
      ])
    )
    if (!canDeployCpmmMulti2Liquidity(map)) {
      this.contractSubsidy += amount
      this.spend(user, amount)
      this.liquidities.push({
        id: `lp${this.lpId++}`,
        userId: user,
        contractId: 'c',
        createdTime: this.lpId,
        amount,
      })
      return
    }
    const independent =
      this.type === 'mc_sumone'
        ? undefined
        : addCpmmMultiLiquidityToAnswersIndependentlyV2(map, amount)
    const updated =
      independent ?? addCpmmMultiLiquidityAnswersSumToOneV2(map, amount)
    this.answers = this.answers.map((a) => {
      const u = updated[a.id]
      return {
        ...a,
        poolYes: u.pool.YES,
        poolNo: u.pool.NO,
        p: u.p,
        prob: getCpmmProbability(u.pool, u.p),
        // An independent answer outside 1%-99% holds its share as pending subsidy.
        subsidyPool: a.subsidyPool + (independent?.[a.id].pendingSubsidy ?? 0),
      }
    })
    this.spend(user, amount)
    this.liquidities.push({
      id: `lp${this.lpId++}`,
      userId: user,
      contractId: 'c',
      createdTime: this.lpId,
      amount,
    })
    this.check(`addLiquidity M$${amount} by ${user}`)
  }

  // Add an answer to a sum-to-one market by splitting Other, as create-answer-cpmm
  // does on cpmm-multi-2: the pools addAnswerToCpmmMulti2Pools returns (or with
  // `halving`, the split before new answers opened at 2%), the adder's fee as
  // their liquidity, Other's resting orders cancelled, and each trader's
  // position in Other refined as convertOtherAnswerShares does: net YES in
  // Other also counts as YES in the new answer, and net NO in Other becomes
  // YES in every answer listed before it.
  addAnswer(user: string, answerCost: number, id: string, halving = false) {
    const other = this.answers.find((a) => a.isOther)!
    const listed = this.answers.filter((a) => !a.isOther)
    const before = Object.fromEntries(
      this.answers.map((a) => [
        a.id,
        { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
      ])
    )
    const pools = halving
      ? halvingSplit(before, other.id, id, answerCost)
      : addAnswerToCpmmMulti2Pools(before, other.id, id, answerCost).pools
    if (!pools) throw new Error('No room for the new answer')
    const withPool = (a: Answer): Answer => {
      const { pool, p } = pools[a.id]
      return {
        ...a,
        poolYes: pool.YES,
        poolNo: pool.NO,
        p,
        prob: getCpmmProbability(pool, p),
      }
    }
    const newAnswer = withPool({
      ...other,
      id,
      text: id,
      isOther: false,
      subsidyPool: 0,
    })
    this.answers = [...listed.map(withPool), newAnswer, withPool(other)]

    for (const [key, pos] of [...this.pos]) {
      const [trader, answerId] = key.split('|')
      if (answerId !== other.id) continue
      const netYes = pos.YES - pos.NO
      if (floatingEqual(netYes, 0)) continue
      if (netYes > 0) this.posOf(trader, id).YES += netYes
      else {
        pos.NO += netYes
        for (const a of listed) this.posOf(trader, a.id).YES -= netYes
      }
    }
    // As the backend does: Other's orders go, and so do YES orders a listed
    // price that had to give has passed.
    const probBefore = new Map(listed.map((a) => [a.id, a.prob]))
    this.unfilled = this.unfilled.filter((b) => {
      if (b.answerId === other.id) return false
      const answer = this.answers.find((a) => a.id === b.answerId)
      if (!answer || b.outcome !== 'YES') return true
      return (
        floatingEqual(answer.prob, probBefore.get(answer.id)!) ||
        b.limitProb <= answer.prob
      )
    })
    this.spend(user, answerCost)
    this.liquidities.push({
      id: `lp${this.lpId++}`,
      userId: user,
      contractId: 'c',
      createdTime: this.lpId,
      amount: answerCost,
      answerId: id,
    })
    this.check(`addAnswer ${id} M$${answerCost} by ${user}`)
  }

  private metrics(): ContractMetric[] {
    const out: ContractMetric[] = []
    for (const [k, v] of this.pos) {
      const [userId, answerId] = k.split('|')
      out.push({
        userId,
        answerId,
        totalShares: { YES: v.YES, NO: v.NO },
        totalAmountInvested: v.invested,
        totalAmountSold: v.sold,
      } as any)
    }
    return out
  }

  // resolve and assert global conservation
  resolve(
    mode: 'one' | 'multiple' | 'cancel' | 'set_yesno',
    arg?: {
      winner?: number
      split?: [number, number]
      setOutcomes?: ('YES' | 'NO')[]
    }
  ) {
    const ms = this.metrics()
    let traderPayouts: { userId: string; payout: number }[] = []
    let liquidityPayouts: { userId: string; payout: number }[] = []
    if (mode === 'cancel') {
      ;({ traderPayouts, liquidityPayouts } = getFixedCancelPayouts(
        ms,
        this.liquidities
      ))
    } else if (mode === 'set_yesno') {
      const outs = arg!.setOutcomes!
      this.answers.forEach((a, i) => {
        const r = getIndependentMultiYesNoPayouts(
          a,
          outs[i],
          ms,
          this.liquidities,
          this.contractSubsidy / this.answers.length
        )
        traderPayouts.push(...r.traderPayouts)
        liquidityPayouts.push(...r.liquidityPayouts)
      })
    } else {
      const resolutions: Record<string, number> =
        mode === 'one'
          ? { [this.answers[arg!.winner!].id]: 1 }
          : {
              [this.answers[0].id]: arg!.split![0],
              [this.answers[1].id]: arg!.split![1],
            }
      ;({ traderPayouts, liquidityPayouts } = getMultiFixedPayouts(
        this.answers,
        resolutions,
        ms,
        this.liquidities,
        this.contractSubsidy
      ))
    }
    for (const { userId, payout } of [...traderPayouts, ...liquidityPayouts])
      this.credit(userId, payout)
    const netSum = Object.values(this.balances).reduce((s, x) => s + x, 0)
    // The payout code drops liquidity payouts under Ṁ0.001 as dust, so count
    // what the pools owed their providers, not only what was paid.
    const owed =
      mode === 'cancel'
        ? sumBy(this.liquidities, (l) => l.amount)
        : sum(
            this.answers.map((a, i) => {
              const yes =
                mode === 'set_yesno'
                  ? arg!.setOutcomes![i] === 'YES'
                    ? 1
                    : 0
                  : mode === 'one'
                  ? i === arg!.winner!
                    ? 1
                    : 0
                  : i < 2
                  ? arg!.split![i]
                  : 0
              return yes * a.poolYes + (1 - yes) * a.poolNo + a.subsidyPool
            })
          ) + this.contractSubsidy
    const dust = owed - sumBy(liquidityPayouts, (x) => x.payout)
    const providers = new Set(this.liquidities.map((l) => l.userId)).size
    const payoutsPerProvider = mode === 'set_yesno' ? this.answers.length : 1
    expect(dust).toBeGreaterThan(-1e-6)
    expect(dust).toBeLessThan(1e-3 * providers * payoutsPerProvider + 1e-6)
    // Sum of all user balance deltas + fees + dropped dust must be 0, up to
    // floating point rounding on the mana that moved (whale lifecycles move
    // Ṁ100,000s, where rounding alone reaches Ṁ0.00001s).
    const moved = sum(Object.values(this.balances).map(Math.abs)) + this.fees
    expect(Math.abs(netSum + this.fees + dust)).toBeLessThan(
      1e-9 * moved + 5e-5
    )
  }

  // The param is a call-site label only (readable invariant-check tags); keep it named.
  private check(_step: string) {
    for (const a of this.answers) {
      // A pool pushed within an ulp of 100% prices at exactly 1; it's still a
      // pool (both sides positive and finite), which is what this checks.
      expect(isDrainedPool({ YES: a.poolYes, NO: a.poolNo })).toBe(false)
      // Creation opens every p within [0.01, 0.99], trades don't move it, and
      // liquidity only deepens answers inside the 1%-99% band, which keeps it
      // there.
      expect(a.p).toBeGreaterThanOrEqual(0.01 - 1e-9)
      expect(a.p).toBeLessThanOrEqual(0.99 + 1e-9)
      const pr = getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
      expect(pr).toBeGreaterThan(0)
      expect(pr).toBeLessThanOrEqual(1)
      // No answer is a hair trigger: a billionth of a mana on either side moves
      // it by under 0.1%. An answer near 0% whose p is low, or near 100% whose p
      // is high, is priced by a sliver of one side, and there a trade below what
      // the arbitrage's arithmetic can resolve would swing it to 50%. Trades,
      // liquidity and answers added don't make them, but the old halving split
      // of a tiny Other did; trades through those are solved again or refused
      // (calculate-cpmm-arbitrage).
      if (this.allowHairTriggers) continue
      const lnOdds =
        Math.log(a.p) +
        Math.log(a.poolNo) -
        Math.log1p(-a.p) -
        Math.log(a.poolYes)
      const probAt = (x: number) => 1 / (1 + Math.exp(-x))
      const nudge = 1e-9
      const afterYes = lnOdds + Math.log1p(nudge / a.poolNo) / a.p
      const afterNo = lnOdds - Math.log1p(nudge / a.poolYes) / (1 - a.p)
      expect(probAt(afterYes) - probAt(lnOdds)).toBeLessThan(1e-3)
      expect(probAt(lnOdds) - probAt(afterNo)).toBeLessThan(1e-3)
    }
    // A market opened with Other alone prices it at 99%, so it sums to one
    // only from its first answer added.
    const loneOther = this.answers.length === 1 && !!this.answers[0].isOther
    if (this.type === 'mc_sumone' && !loneOther) {
      const s = sumBy(this.answers, (a) =>
        getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
      )
      // Within placeBet's refusal at 1e-6 (SUM_TO_ONE_REFUSAL). The random
      // regimes stay within about 1e-12; markets split by the old halving,
      // where trades are solved again, within 1e-9.
      expect(s).toBeCloseTo(1, 6)
    }
  }
}

function normalize(q: number[]) {
  const s = q.reduce((a, b) => a + b, 0)
  return q.map((x) => x / s)
}
function mkAnswer(
  i: number,
  poolYes: number,
  poolNo: number,
  p: number
): Answer {
  return {
    id: `a${i}`,
    contractId: 'c',
    userId: 'creator',
    text: `A${i}`,
    createdTime: 0,
    index: i,
    poolYes,
    poolNo,
    p,
    prob: getCpmmProbability({ YES: poolYes, NO: poolNo }, p),
    totalLiquidity: 0,
    subsidyPool: 0,
    probChanges: { day: 0, week: 0, month: 0 },
    volume: 0,
  } as Answer
}

// --- the grid ------------------------------------------------------------------------------
describe('cpmm-multi-2 conservation grid (calc-layer rows)', () => {
  it('sum-to-one: create -> single buy -> resolve CHOOSE_ONE (winner classes)', () => {
    for (const probs of ['balanced', 'skewed', 'extreme'] as const)
      for (const n of [2, 3, 5]) {
        const s = new Sim({ n, probs, type: 'mc_sumone' })
        s.buy('alice', 1 % n, 'YES', 50)
        s.resolve('one', { winner: 1 % n }) // resolve to the traded answer
        const s2 = new Sim({ n, probs, type: 'mc_sumone' })
        s2.buy('alice', 0, 'YES', 40)
        s2.resolve('one', { winner: n - 1 }) // resolve to an untouched answer
      }
  })

  it('sum-to-one: multibet basket (m>=2) -> resolve to a basket answer (the m>1 bug locus)', () => {
    for (const probs of ['balanced', 'skewed', 'extreme'] as const)
      for (const n of [3, 5]) {
        const s = new Sim({ n, probs, type: 'mc_sumone' })
        s.multibet('alice', [1, 2], 150)
        s.resolve('one', { winner: 1 }) // basket member wins
      }
  })

  it('sum-to-one: multi-user (creator/alice/bob) + add-liquidity -> CHOOSE_ONE / MULTIPLE', () => {
    const s = new Sim({ n: 5, probs: 'skewed', type: 'mc_sumone' })
    s.buy('alice', 0, 'YES', 60)
    s.addLiquidity('bob', 300)
    s.buy('alice', 2, 'NO', 30)
    s.resolve('one', { winner: 0 })

    const s2 = new Sim({ n: 5, probs: 'skewed', type: 'mc_sumone' })
    s2.multibet('alice', [0, 1, 2], 90)
    s2.addLiquidity('bob', 200)
    s2.resolve('multiple', { split: [0.6, 0.4] })
  })

  it('sum-to-one: CANCEL after trades + add-liquidity refunds exactly', () => {
    const s = new Sim({ n: 3, probs: 'skewed', type: 'mc_sumone' })
    s.buy('alice', 0, 'YES', 50)
    s.buy('bob', 1, 'NO', 40)
    s.addLiquidity('carol', 100)
    s.resolve('cancel')
  })

  // --- sell rows (covering array: trade=sell — rows 4,10,11,16,21; limits/single-outcome
  //     liquidity aspects deferred to their own increments) -----------------------------------
  it('sum-to-one: buy then sell-all round-trips pools to creation (+ conservation on resolve)', () => {
    for (const probs of ['balanced', 'skewed', 'extreme'] as const)
      for (const n of [2, 3, 5]) {
        const s = new Sim({ n, probs, type: 'mc_sumone' })
        const before = s.answers.map((a) => ({ y: a.poolYes, no: a.poolNo }))
        s.buy('alice', 0, 'YES', 60)
        const held = s.sharesOf('alice', 0, 'YES')
        s.sell('alice', 0, 'YES', held) // sell everything back
        // round-trip: pools return to creation (the AMM is path-reversible for a lone trader)
        s.answers.forEach((a, i) => {
          expect(a.poolYes).toBeCloseTo(before[i].y, 4)
          expect(a.poolNo).toBeCloseTo(before[i].no, 4)
        })
        s.resolve('one', { winner: 0 })
      }
  })

  it('sum-to-one: buy then PARTIAL sell -> resolve (traded / untouched / multiple)', () => {
    for (const probs of ['balanced', 'skewed', 'extreme'] as const)
      for (const n of [2, 3, 5]) {
        const a = new Sim({ n, probs, type: 'mc_sumone' })
        a.buy('alice', 0, 'YES', 80)
        a.sell('alice', 0, 'YES', a.sharesOf('alice', 0, 'YES') / 2)
        a.resolve('one', { winner: 0 }) // resolve to the (still partly-held) traded answer

        const b = new Sim({ n, probs, type: 'mc_sumone' })
        b.buy('alice', 0, 'YES', 80)
        b.sell('alice', 0, 'YES', b.sharesOf('alice', 0, 'YES') / 2)
        b.resolve('one', { winner: n - 1 }) // resolve to an untouched answer

        const c = new Sim({ n, probs, type: 'mc_sumone' })
        c.buy('alice', 1 % n, 'YES', 70)
        c.sell('alice', 1 % n, 'YES', c.sharesOf('alice', 1 % n, 'YES') * 0.4)
        c.resolve('multiple', { split: [0.6, 0.4] })
      }
  })

  it('sum-to-one: multi-user sell + add-liquidity -> CHOOSE_ONE conservation (row 16 shape)', () => {
    const s = new Sim({ n: 5, probs: 'balanced', type: 'mc_sumone' })
    s.buy('alice', 0, 'YES', 60)
    s.buy('bob', 2, 'NO', 40)
    s.sell('alice', 0, 'YES', s.sharesOf('alice', 0, 'YES') * 0.5)
    s.addLiquidity('carol', 200)
    s.resolve('one', { winner: 0 })
  })

  it('Set (independent): buy then sell (full + partial) -> per-answer resolution', () => {
    for (const probs of ['skewed', 'extreme'] as const)
      for (const n of [2, 3]) {
        const s = new Sim({ n, probs, type: 'set_indep' })
        const before = s.answers.map((a) => ({ y: a.poolYes, no: a.poolNo }))
        s.buy('alice', 0, 'YES', 40)
        s.sell('alice', 0, 'YES', s.sharesOf('alice', 0, 'YES')) // round-trip answer 0
        expect(s.answers[0].poolYes).toBeCloseTo(before[0].y, 4)
        expect(s.answers[0].poolNo).toBeCloseTo(before[0].no, 4)
        if (n > 2) {
          s.buy('bob', 1, 'NO', 25)
          s.sell('bob', 1, 'NO', s.sharesOf('bob', 1, 'NO') * 0.5) // partial
        }
        const outs = Array.from({ length: n }, (_, i) =>
          i % 2 === 0 ? 'YES' : 'NO'
        ) as ('YES' | 'NO')[]
        s.resolve('set_yesno', { setOutcomes: outs })
      }
  })

  it('Set (independent): create -> buys -> add-liquidity -> per-answer resolution', () => {
    for (const probs of ['skewed', 'extreme'] as const)
      for (const n of [2, 3]) {
        const s = new Sim({ n, probs, type: 'set_indep' })
        s.buy('alice', 0, 'YES', 40)
        if (n > 2) s.buy('bob', 1, 'NO', 25)
        s.addLiquidity('carol', 150)
        const outs = Array.from({ length: n }, (_, i) =>
          i % 2 === 0 ? 'YES' : 'NO'
        ) as ('YES' | 'NO')[]
        s.resolve('set_yesno', { setOutcomes: outs })
      }
  })

  // --- per-answer add-liquidity (covering array: liq_target=single_outcome) -------------------
  it('sum-to-one: per-answer add-liquidity -> trade -> resolve (traded / subsidized answer)', () => {
    for (const probs of ['balanced', 'skewed', 'extreme'] as const)
      for (const n of [2, 3, 5]) {
        const s = new Sim({ n, probs, type: 'mc_sumone' })
        s.buy('alice', 0, 'YES', 50)
        s.addLiquidity('bob', 150, 1 % n) // subsidize a SINGLE answer
        s.buy('alice', 1 % n, 'NO', 30)
        s.resolve('one', { winner: 0 })

        const s2 = new Sim({ n, probs, type: 'mc_sumone' })
        s2.addLiquidity('carol', 120, n - 1) // subsidize the last answer...
        s2.resolve('one', { winner: n - 1 }) // ...and resolve to it
      }
  })

  it('sum-to-one: per-answer add on multiple answers + MULTIPLE / CANCEL resolve', () => {
    const s = new Sim({ n: 5, probs: 'skewed', type: 'mc_sumone' })
    s.addLiquidity('bob', 100, 0)
    s.addLiquidity('carol', 80, 2)
    s.multibet('alice', [0, 1], 120)
    s.resolve('multiple', { split: [0.6, 0.4] })

    const s2 = new Sim({ n: 3, probs: 'skewed', type: 'mc_sumone' })
    s2.addLiquidity('bob', 90, 1)
    s2.buy('alice', 0, 'YES', 40)
    s2.resolve('cancel')
  })

  it('Set (independent): per-answer add-liquidity -> per-answer resolution', () => {
    for (const n of [2, 3]) {
      const s = new Sim({ n, probs: 'extreme', type: 'set_indep' })
      s.buy('alice', 0, 'YES', 40)
      s.addLiquidity('bob', 100, 0)
      if (n > 2) s.addLiquidity('carol', 60, 2)
      const outs = Array.from({ length: n }, (_, i) =>
        i % 2 === 0 ? 'YES' : 'NO'
      ) as ('YES' | 'NO')[]
      s.resolve('set_yesno', { setOutcomes: outs })
    }
  })
})

// --- LIMIT ORDERS (covering array: limits != none) -------------------------------------------
// Master invariant (Evan, 2026-06-28): with resting limit orders, a limit STRICTLY outside
// (initial, final) on its answer must NOT interact — the maker gets no shares and the order's
// size on the book is unchanged. Resting orders are always on their far side (a NO maker rests
// ABOVE current prob and fills only when price rises to it; a YES maker rests BELOW), so
// "strictly outside (initial, final)" means the price excursion never reached it.
//
// This is also the acceptance test for v2's NON-OVERSHOOTING auto-arb vs. the §8 reversibility
// caveat (docs/amm-invariants.md): v1 multibet could overshoot a limit at the peak and not
// unwind it, so a limit past `final` still got consumed. If v2's "Approach C" solve leaves
// just-past-final limits untouched even on a basket multibet, v2 killed that bug at the calc
// layer. The grid adjudicates — it is NOT assumed.
//
// `Sum(all balance deltas) + fees == 0` must still close across taker + ALL makers + creator.
const CAP_HI = 0.97
const CAP_LO = 0.03
// a validly-resting maker is strictly outside its answer's band iff price never reached it.
const strictlyOutside = (
  bet: { outcome: string; limitProb: number },
  lo: number,
  hi: number
) =>
  bet.outcome === 'NO' ? bet.limitProb > hi + 1e-9 : bet.limitProb < lo - 1e-9

const assertOutsideUntouched = (
  s: Sim,
  placed: { bet: LimitBet; ai: number }[],
  init: number[]
) => {
  const final = s.answers.map((a) => a.prob)
  let checked = 0
  for (const { bet, ai } of placed) {
    const lo = Math.min(init[ai], final[ai])
    const hi = Math.max(init[ai], final[ai])
    if (strictlyOutside(bet, lo, hi)) {
      expect(bet.amount).toBeCloseTo(0, 6) // no fill => shares & book size unchanged
      expect(bet.isCancelled).toBe(false)
      checked++
    }
  }
  return checked
}

describe('cpmm-multi-2 conservation grid — limit orders', () => {
  it('a crossed maker IS filled and IS counted in conservation (buy & sell)', () => {
    for (const n of [2, 3, 5]) {
      // buy crosses a NO maker resting just above answer-0's current prob
      const s = new Sim({ n, probs: 'skewed', type: 'mc_sumone' })
      const mkBuy = s.placeLimit(
        'mk',
        0,
        'NO',
        Math.min(s.answers[0].prob + 0.02, CAP_HI),
        300
      )
      s.buy('alice', 0, 'YES', 200)
      expect(mkBuy.amount).toBeGreaterThan(0) // positive control: it interacted
      s.resolve('one', { winner: 0 }) // conservation across alice + mk + creator

      // sell crosses a YES maker resting just below answer-0's current prob
      const s2 = new Sim({ n, probs: 'skewed', type: 'mc_sumone' })
      s2.buy('alice', 0, 'YES', 250) // give alice a position to sell
      const mkSell = s2.placeLimit(
        'mk',
        0,
        'YES',
        Math.max(s2.answers[0].prob - 0.02, CAP_LO),
        300
      )
      s2.sell('alice', 0, 'YES', s2.sharesOf('alice', 0, 'YES'))
      expect(mkSell.amount).toBeGreaterThan(0)
      s2.resolve('one', { winner: 0 })
    }
  })

  it('INVARIANT: out-of-band resting limits never interact — buy (+ in-band positive control)', () => {
    for (const probs of ['balanced', 'skewed'] as const)
      for (const n of [2, 3, 5]) {
        const s = new Sim({ n, probs, type: 'mc_sumone' })
        const init = s.answers.map((a) => a.prob)
        // far-out NO makers on every answer (above hi) + far-out YES makers (below lo): a single
        // bounded buy on answer 0 reaches none of them.
        const placed = s.answers.flatMap((_, ai) => [
          { bet: s.placeLimit('mk', ai, 'NO', CAP_HI, 100), ai },
          { bet: s.placeLimit('mk', ai, 'YES', CAP_LO, 100), ai },
        ])
        // in-band positive control on answer 0 (just above init0): must be touched.
        const control = s.placeLimit(
          'mk',
          0,
          'NO',
          Math.min(init[0] + 0.02, CAP_HI),
          80
        )
        s.buy('alice', 0, 'YES', 120)
        const checked = assertOutsideUntouched(s, placed, init)
        expect(checked).toBeGreaterThan(0) // not vacuous
        expect(control.amount).toBeGreaterThan(0) // the matcher DOES fire in-band
        s.resolve('one', { winner: 0 })
      }
  })

  it('INVARIANT: out-of-band resting limits never interact — sell', () => {
    for (const probs of ['balanced', 'skewed'] as const)
      for (const n of [2, 3, 5]) {
        const s = new Sim({ n, probs, type: 'mc_sumone' })
        s.buy('alice', 0, 'YES', 200) // position to sell
        const init = s.answers.map((a) => a.prob)
        const placed = s.answers.flatMap((_, ai) => [
          { bet: s.placeLimit('mk', ai, 'NO', CAP_HI, 100), ai },
          { bet: s.placeLimit('mk', ai, 'YES', CAP_LO, 100), ai },
        ])
        s.sell('alice', 0, 'YES', s.sharesOf('alice', 0, 'YES') * 0.6)
        const checked = assertOutsideUntouched(s, placed, init)
        expect(checked).toBeGreaterThan(0)
        s.resolve('multiple', { split: [0.6, 0.4] })
      }
  })

  it('INVARIANT/§8 prize: v2 basket multibet does NOT overshoot a limit just past final', () => {
    for (const n of [3, 5]) {
      // baseline: where does the basket buy on [0,1] land each answer (no makers present)?
      const base = new Sim({ n, probs: 'skewed', type: 'mc_sumone' })
      base.multibet('alice', [0, 1], 160)
      const finals = base.answers.map((a) => a.prob)
      // re-run with a NO maker just past final on each UP-moved (bought) answer, and a YES maker
      // just past final on each DOWN-moved (arbed) answer — each strictly outside its own band.
      const s = new Sim({ n, probs: 'skewed', type: 'mc_sumone' })
      const init = s.answers.map((a) => a.prob)
      const placed = s.answers.map((_, ai) => {
        const up = finals[ai] >= init[ai]
        return up
          ? {
              bet: s.placeLimit(
                'mk',
                ai,
                'NO',
                Math.min(finals[ai] + 0.01, CAP_HI),
                200
              ),
              ai,
            }
          : {
              bet: s.placeLimit(
                'mk',
                ai,
                'YES',
                Math.max(finals[ai] - 0.01, CAP_LO),
                200
              ),
              ai,
            }
      })
      s.multibet('alice', [0, 1], 160)
      // every just-past-final maker must be untouched => v2 did not overshoot.
      for (const { bet } of placed) {
        expect(bet.amount).toBeCloseTo(0, 6)
        expect(bet.isCancelled).toBe(false)
      }
      s.resolve('one', { winner: 0 })

      // independent positive control (own sim, so it can't perturb the run above): a maker
      // mid-band on answer 0 MUST be crossed by the same multibet — proves the trade reaches
      // into the band, so the untouched just-past-final result is a genuine no-overshoot.
      const pc = new Sim({ n, probs: 'skewed', type: 'mc_sumone' })
      const control = pc.placeLimit(
        'mk',
        0,
        'NO',
        (init[0] + finals[0]) / 2,
        50
      )
      pc.multibet('alice', [0, 1], 160)
      expect(control.amount).toBeGreaterThan(0)
      pc.resolve('one', { winner: 0 })
    }
  })

  // FALSIFICATION SWEEP: try hard to make a v2 trade touch an out-of-range limit. Place a maker
  // just past `final` (on the far, unreached side) at progressively TIGHTER margins, per answer,
  // one at a time (so an out-of-range maker can't perturb the run), across configs and across
  // buy / sell / basket-multibet. ANY fill is a v2 invariant violation. Margins go to 1e-4 to
  // catch numerical overshoot, not just the gross v1 transient band.
  const MARGINS = [0.02, 0.0001] // one gross (v1 transient band), one tight (numerical overshoot)
  // The invariant is per ATOMIC op: a limit outside THAT op's own (init,final) excursion must
  // not interact. So each measured op is a single monotonic call; any position the op needs is
  // built in a `setup` phase that runs BEFORE the maker is placed (and is not part of the range).
  // ANY fill at any margin (down to 1e-4, to catch numerical overshoot) is a v2 violation.
  it('FALSIFY: no v2 op (buy/sell/multibet) touches a limit outside its own range, any margin', () => {
    let probes = 0
    for (const probs of ['balanced', 'skewed', 'extreme'] as const)
      for (const n of [2, 3, 5]) {
        const cases: {
          label: string
          setup: (s: Sim) => void
          op: (s: Sim) => void
        }[] = [
          {
            label: 'buy',
            setup: () => {},
            op: (s) => s.buy('alice', 0, 'YES', 90),
          },
          {
            label: 'sell',
            setup: (s) => s.buy('alice', 0, 'YES', 200), // build position FIRST, no maker yet
            op: (s) =>
              s.sell('alice', 0, 'YES', s.sharesOf('alice', 0, 'YES') * 0.5),
          },
          // n=5 multibet overshoot is covered by the dedicated §8 prize test; keep the broad
          // sweep's multibet at n=3 to bound cost.
          ...(n === 3
            ? [
                {
                  label: 'multibet',
                  setup: () => {},
                  op: (s: Sim) => s.multibet('alice', [0, 1], 140),
                },
              ]
            : []),
        ]
        for (const c of cases) {
          // baseline: range of the measured op alone (after setup, before any maker).
          const base = new Sim({ n, probs, type: 'mc_sumone' })
          c.setup(base)
          const init = base.answers.map((a) => a.prob)
          c.op(base)
          const finals = base.answers.map((a) => a.prob)
          for (let ai = 0; ai < n; ai++) {
            const lo = Math.min(init[ai], finals[ai])
            const hi = Math.max(init[ai], finals[ai])
            for (const m of MARGINS) {
              // A valid resting maker outside the op's [lo,hi] excursion, BOTH sides:
              //   NO  maker above hi  (rests above current prob; price never rose to it)
              //   YES maker below lo  (rests below current prob; price never fell to it)
              const placements: { outcome: 'YES' | 'NO'; L: number }[] = []
              const noL = Math.min(hi + m, CAP_HI)
              if (noL > hi + 1e-9) placements.push({ outcome: 'NO', L: noL })
              const yesL = Math.max(lo - m, 0.011) // floor just above MIN_CPMM_PROB
              if (yesL < lo - 1e-9) placements.push({ outcome: 'YES', L: yesL })
              for (const pl of placements) {
                const s = new Sim({ n, probs, type: 'mc_sumone' })
                c.setup(s) // identical position build, still no maker
                const bet = s.placeLimit('mk', ai, pl.outcome, pl.L, 300)
                c.op(s)
                if (Math.abs(bet.amount) > 1e-6 || bet.isCancelled) {
                  // eslint-disable-next-line no-console
                  console.log(
                    'VIOLATION',
                    JSON.stringify({
                      probs,
                      n,
                      op: c.label,
                      ai,
                      m,
                      outcome: pl.outcome,
                      init: +init[ai].toFixed(5),
                      final: +finals[ai].toFixed(5),
                      lo: +lo.toFixed(5),
                      hi: +hi.toFixed(5),
                      L: +pl.L.toFixed(5),
                      fill: +bet.amount.toFixed(5),
                      finalNow: +s.answers[ai].prob.toFixed(5),
                    })
                  )
                }
                expect(bet.amount).toBeCloseTo(0, 6)
                expect(bet.isCancelled).toBe(false)
                probes++
              }
            }
          }
        }
      }
    expect(probes).toBeGreaterThan(50) // the sweep actually exercised many placements
  })

  it('NON-REVERSIBILITY: a buy that crosses a maker, then sell-all, does NOT return to creation', () => {
    for (const n of [2, 3]) {
      const s = new Sim({ n, probs: 'skewed', type: 'mc_sumone' })
      const before = s.answers.map((a) => ({ y: a.poolYes, no: a.poolNo }))
      const maker = s.placeLimit(
        'mk',
        0,
        'NO',
        Math.min(s.answers[0].prob + 0.02, CAP_HI),
        150
      )
      s.buy('alice', 0, 'YES', 200)
      expect(maker.amount).toBeGreaterThan(0) // a maker was permanently engaged
      s.sell('alice', 0, 'YES', s.sharesOf('alice', 0, 'YES')) // alice unwinds fully
      // pools do NOT return to creation: the maker now holds NO shares the AMM can't unwind.
      const moved = s.answers.some(
        (a, i) =>
          Math.abs(a.poolYes - before[i].y) > 1e-3 ||
          Math.abs(a.poolNo - before[i].no) > 1e-3
      )
      expect(moved).toBe(true)
      // but global conservation STILL closes across alice + maker + creator.
      s.resolve('one', { winner: 0 })
    }
  })
})

// --- lifecycle fuzz on markets from the real creation path ---------------------------------
// The rows above open on the raw √variance pools. getNewContract opens many real shapes on
// the exact solution of that shape instead (cpmmMulti2SumToOneCreationPools falls back to it
// when the closed form starves an answer or has no solution), up to 30 answers. Drive the
// markets it actually opens, sum-to-one and independent, through random lifecycles: buys,
// sells of held shares, resting limit orders, whole-market and per-answer liquidity, answers
// added to markets with an Other answer, then a random resolution.
// No trade may be refused as draining a pool, and nothing may throw: every step must hold
// Sim's invariants, and resolution must close conservation.
describe('cpmm-multi-2 conservation fuzz (markets from getNewContract)', () => {
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  let rng = seeded(20260924)
  // How lopsided a favourite opens, and how big a trade can get against the ante.
  let favourite = { from: 60, spread: 35 }
  let maxTradeOfAnte = 0.5
  // Harsher lifecycles: how often a trade hammers one answer (and later
  // reverses onto the most extreme ones), how often it's dust, and how often a
  // resting order sits right at the price or at the 1%/99% bound.
  let grind = 0
  let dust = 0
  let edgeOrders = 0
  let opsPerMarket = [6, 15]
  // How many markets open without starting probabilities, at an even split.
  let evenSplit = 0
  const pick = <T>(xs: T[]) => xs[Math.floor(rng() * xs.length)]
  const logUniform = (lo: number, hi: number) =>
    Math.exp(Math.log(lo) + rng() * (Math.log(hi) - Math.log(lo)))

  const startingProbs = (n: number, sumsToOne: boolean) => {
    if (!sumsToOne)
      return Array.from(
        { length: n },
        () => Math.round((MIN_ANSWER_PROB + rng() * 98) * 10) / 10
      )
    const shape = pick(['front-runners', 'favourite', 'even', 'random'])
    const weights = Array.from({ length: n }, (_, i) =>
      shape === 'front-runners'
        ? i < 2
          ? 30 + rng() * 15
          : 0.5 + rng()
        : shape === 'favourite'
        ? i === 0
          ? favourite.from + rng() * favourite.spread
          : 0.2 + rng()
        : shape === 'even'
        ? 1
        : Math.exp(rng() * 4)
    )
    const total = sumBy(weights)
    return fitAnswerProbs(
      weights.map((w) => (w / total) * 100),
      true,
      MIN_ANSWER_PROB,
      MAX_ANSWER_PROB
    )!
  }

  // `addable` markets open with an Other answer (Other takes the remainder of
  // answerProbs) and can gain answers. With `even`, the market opens without
  // starting probabilities, with one answer for each of answerProbs.
  const open = (
    answerProbs: number[],
    sumsToOne: boolean,
    ante: number,
    addable = false,
    even = false
  ) => {
    const contract = getNewContract({
      id: 'c',
      slug: 'c',
      creator: { id: 'creator', name: 'C', username: 'c', avatarUrl: '' },
      question: 'Q?',
      outcomeType: 'MULTIPLE_CHOICE',
      description: '',
      initialProb: 50,
      ante,
      closeTime: 0,
      visibility: 'public',
      min: 0,
      max: 0,
      isLogScale: false,
      answers: answerProbs.map((_, i) => `A${i}`),
      addAnswersMode: addable ? 'ANYONE' : 'DISABLED',
      shouldAnswersSumToOne: sumsToOne,
      answerProbs: even ? undefined : answerProbs,
      cpmmMulti2Enabled: true,
      token: 'MANA',
      unit: '',
    } as any) as CPMMMulti
    expect(contract.mechanism).toBe('cpmm-multi-2')
    const answers = contract.answers.map((a, i) => ({ ...a, id: `a${i}` }))
    const count = answerProbs.length + (addable && sumsToOne ? 1 : 0)
    // An even split; Other alone opens at 99%.
    const expected = even
      ? Array(count).fill(
          !sumsToOne ? 50 : count > 1 ? 100 / count : MAX_CPMM_PROB * 100
        )
      : addable && sumsToOne
      ? [...answerProbs, 100 - sumBy(answerProbs)]
      : answerProbs
    expect(answers.map((a) => !!a.isOther)).toEqual(
      expected.map((_, i) => addable && sumsToOne && i === answerProbs.length)
    )
    answers.forEach((a, i) =>
      expect(
        getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
      ).toBeCloseTo(expected[i] / 100, 9)
    )
    // Lossless: the creator's pools pay back the whole ante however it resolves.
    if (sumsToOne) {
      const noTotal = sumBy(answers, (a) => a.poolNo)
      for (const a of answers)
        expect(a.poolYes - a.poolNo + noTotal).toBeCloseTo(ante, 6)
    } else {
      expect(sumBy(answers, (a) => a.poolYes)).toBeCloseTo(ante, 6)
      expect(sumBy(answers, (a) => a.poolNo)).toBeCloseTo(ante, 6)
    }
    return answers
  }

  // Only placeBet's drained-pool refusal counts as the API refusing a trade;
  // any other error is a bug and fails the test.
  const attempt = (fn: () => void) => {
    try {
      fn()
      return true
    } catch (e) {
      if ((e as Error)?.message !== DRAINED_POOL_REFUSAL) throw e
      return false
    }
  }

  const lifecycles = () => {
    const traders = ['alice', 'bob', 'carol']
    let trades = 0
    let refused = 0
    let answersAdded = 0
    for (let market = 0; market < 30; market++) {
      const sumsToOne = rng() < 0.75
      const addable = sumsToOne && rng() < 0.5
      const n = sumsToOne
        ? pick([2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 30])
        : pick([1, 2, 3, 5, 8])
      const ante = pick([100, 1000, 10_000])
      // An addable market's Other takes the last of n starting probabilities.
      const probs = startingProbs(n, sumsToOne)
      const even = evenSplit > 0 && rng() < evenSplit
      const loneOther = even && addable && rng() < 0.25
      const answers = open(
        loneOther ? [] : addable ? probs.slice(0, -1) : probs,
        sumsToOne,
        ante,
        addable,
        even
      )
      const type = sumsToOne ? 'mc_sumone' : 'set_indep'
      const s = new Sim(
        { n: answers.length, probs: 'balanced', type },
        'creator',
        ante,
        answers
      )
      s.refuseDrainedPools = true
      // Refuse what placeBet refuses, so a trade that would 403 in production
      // fails the fuzz rather than passing its looser check.
      s.refuseUnpricedTrades = true

      const ops =
        opsPerMarket[0] +
        Math.floor(rng() * (opsPerMarket[1] - opsPerMarket[0]))
      const target = Math.floor(rng() * n)
      for (let op = 0; op < ops; op++) {
        let roll = rng()
        // Other alone takes no trades until a second answer exists (place-bet
        // refuses them), so its first operation is the add.
        if (s.answers.length === 1 && s.answers[0].isOther) roll = 0.9
        let i = Math.floor(rng() * s.answers.length)
        if (roll < 0.4) {
          trades++
          let outcome = pick(['YES', 'NO'] as const)
          const amount =
            rng() < dust
              ? logUniform(1e-4, 1)
              : logUniform(1, ante * maxTradeOfAnte)
          if (rng() < grind) {
            const probs = s.answers.map((a) => a.prob)
            if (op < ops / 2) {
              i = Math.min(target, s.answers.length - 1)
              outcome = 'YES'
            } else if (rng() < 0.5) {
              i = probs.indexOf(Math.min(...probs))
              outcome = 'YES'
            } else {
              i = probs.indexOf(Math.max(...probs))
              outcome = 'NO'
            }
          }
          if (!attempt(() => s.buy(pick(traders), i, outcome, amount)))
            refused++
        } else if (roll < 0.6) {
          const held = traders.flatMap((user) =>
            s.answers.flatMap((_, j) =>
              (['YES', 'NO'] as const)
                .filter((o) => s.sharesOf(user, j, o) > 1e-6)
                .map((o) => ({ user, j, o }))
            )
          )
          if (!held.length) continue
          const { user, j, o } = pick(held)
          trades++
          const shares = s.sharesOf(user, j, o) * pick([0.25, 0.5, 1])
          if (!attempt(() => s.sell(user, j, o, shares))) refused++
        } else if (roll < 0.75 && sumsToOne) {
          const prob = s.answers[i].prob
          const outcome = pick(['YES', 'NO'] as const)
          const limit =
            outcome === 'YES'
              ? prob * (0.5 + rng() * 0.45)
              : prob + (1 - prob) * (0.05 + rng() * 0.45)
          // An order rests only at or away from the price; a crossed one would
          // fill as it was placed.
          const limitProb =
            rng() < edgeOrders
              ? outcome === 'YES'
                ? pick([0.01, Math.max(0.01, Math.floor(prob * 100) / 100)])
                : pick([0.99, Math.min(0.99, Math.ceil(prob * 100) / 100)])
              : Math.round(Math.min(0.99, Math.max(0.01, limit)) * 100) / 100
          s.placeLimit(
            `maker${op}`,
            i,
            outcome,
            limitProb,
            logUniform(5, ante / 4)
          )
        } else if (roll < 0.83) {
          s.addLiquidity('lp', logUniform(10, ante))
        } else if (roll < 0.94 && addable) {
          s.addAnswer(
            pick([...traders, 'dave']),
            logUniform(ante / 200, ante / 10),
            `x${market}_${op}`
          )
          answersAdded++
        } else {
          s.addLiquidity('lp2', logUniform(10, ante / 2), i)
        }
      }

      if (sumsToOne) {
        const mode = pick(['one', 'one', 'one', 'multiple', 'cancel'] as const)
        if (mode === 'one')
          s.resolve('one', { winner: Math.floor(rng() * s.answers.length) })
        else if (mode === 'multiple' && s.answers.length >= 2) {
          const w = Math.round(rng() * 100) / 100
          s.resolve('multiple', { split: [w, 1 - w] })
        } else s.resolve('cancel')
      } else if (rng() < 0.75) {
        s.resolve('set_yesno', {
          setOutcomes: s.answers.map(() => pick(['YES', 'NO'] as const)),
        })
      } else s.resolve('cancel')
    }
    return { trades, refused, answersAdded }
  }

  it('random lifecycles conserve mana and keep every invariant', () => {
    const { trades, refused, answersAdded } = lifecycles()
    expect(trades).toBeGreaterThan(100)
    expect(answersAdded).toBeGreaterThan(5)
    expect(refused).toBe(0)
  })

  it('so do trades of up to three times the ante against big favourites', () => {
    rng = seeded(11)
    favourite = { from: 90, spread: 8 }
    maxTradeOfAnte = 3
    const { trades, refused, answersAdded } = lifecycles()
    expect(trades).toBeGreaterThan(100)
    expect(answersAdded).toBeGreaterThan(5)
    expect(refused).toBe(0)
  })

  it('and whales, answers ground to extreme odds and back, and dust', () => {
    rng = seeded(4242)
    favourite = { from: 80, spread: 19 }
    maxTradeOfAnte = 10
    grind = 0.5
    dust = 0.2
    edgeOrders = 0.3
    opsPerMarket = [20, 50]
    const { trades, refused, answersAdded } = lifecycles()
    expect(trades).toBeGreaterThan(300)
    expect(answersAdded).toBeGreaterThan(5)
    expect(refused).toBe(0)
  })

  it('and markets opened without starting probabilities, Other alone included', () => {
    rng = seeded(31337)
    favourite = { from: 60, spread: 35 }
    maxTradeOfAnte = 3
    grind = 0.2
    dust = 0.1
    edgeOrders = 0.2
    opsPerMarket = [10, 30]
    evenSplit = 1
    const { trades, refused, answersAdded } = lifecycles()
    evenSplit = 0
    expect(trades).toBeGreaterThan(200)
    expect(answersAdded).toBeGreaterThan(10)
    expect(refused).toBe(0)
  })

  // Long shots' NO sides open at about 0.001 of the ante, so an ordinary trade on
  // a small market can leave one well under cpmm-1's 0.01 pool floor. The market
  // is fine there; only a side drained outright is refused.
  it('takes ordinary trades on small markets', () => {
    const probs = [25.7, 22.5, 29, 18.8, 1, 1, 1, 1]
    const s = new Sim(
      { n: probs.length, probs: 'balanced', type: 'mc_sumone' },
      'creator',
      200,
      open(probs, true, 200)
    )
    s.refuseDrainedPools = true
    s.buy('alice', 2, 'YES', 140)
    expect(s.answers[2].prob).toBeGreaterThan(0.75)
    expect(Math.min(...s.answers.map((a) => a.poolNo))).toBeLessThan(0.01)
    s.resolve('one', { winner: 2 })

    const pair = new Sim(
      { n: 2, probs: 'balanced', type: 'mc_sumone' },
      'creator',
      100,
      open([99, 1], true, 100)
    )
    pair.refuseDrainedPools = true
    pair.buy('alice', 0, 'NO', 10)
    pair.resolve('one', { winner: 1 })
  })

  it('sells a 99% independent answer down to the 1% bound', () => {
    const s = new Sim(
      { n: 4, probs: 'balanced', type: 'set_indep' },
      'creator',
      100,
      open([99, 50, 50, 50], false, 100)
    )
    s.refuseDrainedPools = true
    s.buy('alice', 0, 'NO', 5)
    expect(s.answers[0].prob).toBeCloseTo(0.01, 6)
    s.resolve('set_yesno', { setOutcomes: ['NO', 'YES', 'NO', 'YES'] })
  })

  // Before new answers opened at 2%, each answer added split Other in two, so
  // a market that gained answers while nobody bought Other ended up with
  // answers far below 1%, priced by a sliver of their pool's NO side: the 50th
  // opened near 3e-16, and dev still has such markets. Live testing found a buy
  // on one leaving the probabilities summing to 164%. Buys and sales there are
  // solved again when they miss summing to one, and placeBet refuses them if
  // they still do (calculate-cpmm-arbitrage). Drive lifecycles through such
  // markets: buys on the late answers and the listed ones, sales of what was
  // bought, resting orders on late answers, liquidity and more answers, added
  // as they are now, then a resolution.
  const splitLifecycle = (splits: number, resolution: 'late' | 'cancel') => {
    const s = new Sim(
      { n: 3, probs: 'balanced', type: 'mc_sumone' },
      'creator',
      1000,
      open([40, 30], true, 1000, true)
    )
    s.refuseDrainedPools = true
    s.refuseUnpricedTrades = true
    s.allowHairTriggers = true
    for (let i = 0; i < splits; i++) s.addAnswer('adder', 100, `new${i}`, true)
    expect(s.answers[s.answers.length - 2].prob).toBeLessThan(1e-15)
    // One of the 15 answers added last (Other is last of all).
    const late = () => s.answers.length - 2 - Math.floor(rng() * 15)
    let refused = 0
    const trade = (fn: () => void) => {
      try {
        fn()
      } catch (e) {
        const message = (e as Error)?.message
        if (
          message !== DRAINED_POOL_REFUSAL &&
          message !== CPMM_MULTI_2_UNPRICED_ERROR
        )
          throw e
        refused++
      }
    }
    for (let k = 0; k < 12; k++) {
      const trader = pick(['alice', 'bob', 'carol'])
      const r = rng()
      if (r < 0.4) {
        trade(() => s.buy(trader, late(), 'YES', logUniform(0.01, 500)))
      } else if (r < 0.55) {
        const outcome = pick(['YES', 'NO'] as const)
        trade(() => s.buy(trader, pick([0, 1]), outcome, logUniform(1, 300)))
      } else if (r < 0.75) {
        const held = s.answers
          .map((_, i) => i)
          .filter((i) => s.sharesOf(trader, i, 'YES') > 1e-6)
        if (held.length) {
          const i = pick(held)
          const shares = s.sharesOf(trader, i, 'YES') * pick([0.5, 1])
          trade(() => s.sell(trader, i, 'YES', shares))
        }
      } else if (r < 0.85) {
        const limit = pick([0.05, 0.1, 0.3])
        s.placeLimit('maker', late(), 'NO', limit, logUniform(5, 100))
      } else if (r < 0.93) {
        s.addLiquidity('lp', logUniform(10, 500))
      } else {
        s.addAnswer('adder', 100, `more${k}`)
      }
      const probSum = sumBy(s.answers, (a) =>
        getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
      )
      expect(Math.abs(probSum - 1)).toBeLessThan(1e-6)
    }
    if (resolution === 'cancel') s.resolve('cancel')
    else s.resolve('one', { winner: late() })
    return refused
  }

  it('and markets whose Other was split 50 times', () => {
    let refused = 0
    for (const resolution of ['late', 'cancel'] as const) {
      rng = seeded(1)
      refused += splitLifecycle(50, resolution)
    }
    expect(refused).toBe(0)
  })

  // Deeper still, an answer bought up from there keeps a pool so close to
  // empty (here 1e-16 a side, at 32%) that no split of a big sale between it
  // and the other answers sums to one at any float: this lifecycle meets one.
  // Such a trade is refused rather than made (a tenth of it sells), and what's
  // made still conserves mana.
  it('and refuses only what it cannot price after 100 splits', () => {
    rng = seeded(6)
    expect(splitLifecycle(100, 'late')).toBeGreaterThan(0)
  })
})
