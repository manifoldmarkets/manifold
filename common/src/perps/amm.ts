// Pure AMM math for ManiPerp (paper §2).
// NO I/O. Every function takes a { pool, positions } snapshot and returns a
// new snapshot. Caller (engine.ts) persists deltas.

import { PerpDirection, PerpPosition } from './position'

export type PerpPool = {
  L: number
  S: number
}

export type PerpState = {
  pool: PerpPool
  positions: PerpPosition[]
}

export type AdlSettlement = {
  /** Position immediately before the factor-zero ADL. */
  position: PerpPosition
  /** Remaining margin returned to the user from the position's own pool, less
   * any float dust that pool was short (see debitPool). */
  payout: number
}

/** Current mana available across both sides to back position payouts. */
export const getPerpBackingPool = (poolLong: number, poolShort: number) => {
  if (
    !Number.isFinite(poolLong) ||
    !Number.isFinite(poolShort) ||
    poolLong < 0 ||
    poolShort < 0
  ) {
    return 0
  }
  const total = poolLong + poolShort
  return Number.isFinite(total) ? total : 0
}

/**
 * Floating-point subtraction can leave a pool a few ulps below zero after a
 * fully-backed payout. Clamp only that representational dust; a material
 * deficit remains negative so the engine's solvency checks still fail closed.
 */
const poolAfterDebit = (pool: number, debit: number) => {
  const next = pool - debit
  if (next >= 0) return next === 0 ? 0 : next

  const scale = Math.max(1, Math.abs(pool), Math.abs(debit))
  // The absolute cap prevents a huge corrupted pool from turning a
  // scale-relative tolerance into a meaningful amount of mana.
  const tolerance = Math.min(1e-6, 128 * Number.EPSILON * scale)
  return next >= -tolerance ? 0 : next
}

// -------- core position math --------

export const getLeverage = (size: number, costBasis: number) =>
  costBasis > 0 ? size / costBasis : 0

/**
 * Floor for the leverage a trade request may ask for. The UI never offers
 * sub-1× leverage, and as ℓ → 0 the 1/ℓ term in the liquidation-price
 * formula overflows float64 to ±Infinity, which the state validators
 * (correctly) refuse. Existing positions can still drift below 1× through
 * ADL haircuts — this floor applies to requested leverage only.
 */
export const MIN_PERP_LEVERAGE = 1

/**
 * Liquidation price (paper eq. 1):
 *   long:  P_liq = (1 - 1/ℓ) · P_e
 *   short: P_liq = (1 + 1/ℓ) · P_e
 */
export const liquidationPrice = (
  direction: PerpDirection,
  entryPrice: number,
  leverage: number
) => {
  if (leverage <= 0) return direction === 'long' ? 0 : Infinity
  return direction === 'long'
    ? (1 - 1 / leverage) * entryPrice
    : (1 + 1 / leverage) * entryPrice
}

/**
 * Unrealized equity π (paper eq. 13) for any direction.
 *   long:  π = (P - P_e) / P_e · q
 *   short: π = (P_e - P) / P_e · q
 */
export const getUnrealizedEquity = (position: PerpPosition, price: number) => {
  if (position.size <= 0 || position.entryPrice <= 0) return 0
  const { entryPrice, size, direction } = position
  return direction === 'long'
    ? ((price - entryPrice) / entryPrice) * size
    : ((entryPrice - price) / entryPrice) * size
}

/** Current value of an open position (c + π), floored at 0. */
export const getPositionValue = (position: PerpPosition, price: number) =>
  Math.max(position.costBasis + getUnrealizedEquity(position, price), 0)

/**
 * Entry price of two tranches collapsed into one position, such that the
 * merged position's equity equals the sum of the tranches' equities at every
 * price (see the note on `openPosition`).
 *
 * Because π is linear in the unit count q/Pe, that means adding units:
 *   (q₁ + q₂) / Pe = q₁/Pe₁ + q₂/Pe₂
 * i.e. the units-weighted harmonic mean. Always lies between Pe₁ and Pe₂.
 */
export const mergedEntryPrice = (
  size1: number,
  entryPrice1: number,
  size2: number,
  entryPrice2: number
) => {
  const units = size1 / entryPrice1 + size2 / entryPrice2
  return (size1 + size2) / units
}

/**
 * Inverse of `mergedEntryPrice`: given the merged position and the tranche
 * that was just added, recover the entry price the position had before.
 * Used by period-metric reconstruction to replay `add` events backwards.
 *
 * Returns undefined when the inputs cannot describe a real merge (the unit
 * count of the prior tranche must be strictly positive).
 */
export const unmergeEntryPrice = (
  sizeBefore: number,
  sizeAfter: number,
  entryPriceAfter: number,
  sizeAdded: number,
  addedPrice: number
) => {
  const unitsBefore = sizeAfter / entryPriceAfter - sizeAdded / addedPrice
  if (!(unitsBefore > 0)) return undefined
  const entryPrice = sizeBefore / unitsBefore
  return Number.isFinite(entryPrice) && entryPrice > 0 ? entryPrice : undefined
}

// -------- funding --------

/**
 * Imbalance function I(r) (paper eq. 4).
 * Defined for r >= 1; caller should swap pools when S > L and negate sign.
 *
 *   I(r) = (r - 1) / (r - 1 + k)
 */
export const imbalance = (r: number, k: number) => {
  if (!(k > 0)) return 0
  if (r <= 1) return 0
  return (r - 1) / (r - 1 + k)
}

/**
 * Aggregate open notional per side — the exposure actually at risk.
 *
 * This is NOT interchangeable with the backing pools. A pool holds margin,
 * so pool ratio only tracks exposure ratio when both sides run comparable
 * leverage. Where they don't, the two can disagree in SIGN: on 2026-08-08
 * the BTC market held 454k long vs 348k short of notional (1.30 long-heavy)
 * on pools of 59.6k long vs 83.0k short (0.72 — reading short-heavy), so
 * pool-driven funding paid the crowded side and charged the scarce one.
 */
export const getPerpOpenInterest = (positions: PerpPosition[]) => {
  let long = 0
  let short = 0
  for (const p of positions) {
    if (!Number.isFinite(p.size) || p.size <= 0) continue
    if (p.direction === 'long') long += p.size
    else short += p.size
  }
  return {
    long: Number.isFinite(long) ? long : 0,
    short: Number.isFinite(short) ? short : 0,
  }
}

type Exposure = Pick<PerpPosition, 'size' | 'entryPrice'>

export const getPerpOpenUnits = (
  positions: (Exposure & Pick<PerpPosition, 'direction'>)[]
) => {
  let long = 0
  let short = 0
  for (const p of positions) {
    if (
      !Number.isFinite(p.size) ||
      p.size <= 0 ||
      !Number.isFinite(p.entryPrice) ||
      p.entryPrice <= 0
    )
      continue
    const units = p.size / p.entryPrice
    if (!Number.isFinite(units) || units <= 0) continue
    if (p.direction === 'long') long += units
    else short += units
  }
  return {
    long: Number.isFinite(long) ? long : 0,
    short: Number.isFinite(short) ? short : 0,
  }
}

export const getPerpMarkNotional = (position: Exposure, price: number) =>
  (position.size / position.entryPrice) * price

/**
 * Funding rate for the period, from the two sides' exposure.
 *
 *   Positive rates charge longs. Negative rates charge shorts.
 *
 * Use entry open interest for margin funding and units for notional funding.
 * Both sides share an oracle price, so it cancels in the notional ratio.
 *
 * A side with zero open interest yields a rate of zero: funding transfers
 * between the two sides' positions, so with nobody on one side there is no
 * counterparty to receive it. Inducing entry onto an empty side needs a
 * mechanism that pays from somewhere other than the absent side, which is
 * out of scope here.
 */
export const computeFundingRate = (
  openInterestLong: number,
  openInterestShort: number,
  k: number,
  fMax: number
) => {
  // Keep this display/shared helper total: the engine separately rejects an
  // invalid contract configuration before applying funding. Returning zero
  // here prevents corrupt legacy data from turning a React render into NaN.
  if (
    !Number.isFinite(openInterestLong) ||
    !Number.isFinite(openInterestShort) ||
    !Number.isFinite(k) ||
    !Number.isFinite(fMax) ||
    k <= 0 ||
    fMax <= 0
  )
    return 0
  if (openInterestLong <= 0 || openInterestShort <= 0) return 0
  if (openInterestLong === openInterestShort) return 0

  // Algebraically equivalent to imbalance(high / low, k), but normalizing
  // low by high avoids an overflowing high / low ratio for extreme yet valid
  // finite inputs:
  //   (r - 1) / (r - 1 + k)
  //   = (1 - low/high) / (1 - low/high + k * low/high)
  const high = Math.max(openInterestLong, openInterestShort)
  const low = Math.min(openInterestLong, openInterestShort)
  const lowOverHigh = low / high
  const gap = 1 - lowOverHigh
  const denominator = gap + k * lowOverHigh
  const fraction = denominator > 0 ? gap / denominator : 0
  const magnitude = fraction * fMax
  if (!Number.isFinite(magnitude) || magnitude === 0) return 0
  return openInterestLong > openInterestShort ? magnitude : -magnitude
}

/**
 * Runtime guard for persisted contract economics.
 *
 * New contracts are schema-validated, but old rows bypass that schema. A
 * funding cap of 1 could erase the paying side in one tick, creating
 * zero-margin positions and an unpayable transition. Fail closed instead of
 * silently clamping and changing the contract's stated economics.
 */
export const assertPerpFundingConfig = (config: {
  fundingSensitivity: number
  maxFundingRate: number
}) => {
  const { fundingSensitivity, maxFundingRate } = config
  if (!Number.isFinite(fundingSensitivity) || fundingSensitivity <= 0)
    throw new Error('funding sensitivity must be finite and positive')
  if (
    !Number.isFinite(maxFundingRate) ||
    maxFundingRate <= 0 ||
    maxFundingRate >= 1
  )
    throw new Error('max funding rate must be finite and in (0, 1)')
}

/**
 * Apply a funding event (paper §2.3, eq. 5–9).
 * Pure: returns new pool and updated position list.
 */
export const applyFunding = (state: PerpState, fundingRate: number) => {
  const { L, S } = state.pool
  if (fundingRate === 0 || L <= 0 || S <= 0) return state

  let newL = L
  let newS = S
  let f = 0 // scaling applied to dominant side (haircut)
  let g = 0 // scaling applied to minority side (bonus)
  let dominant: PerpDirection

  if (fundingRate > 0) {
    // Longs pay shorts.
    dominant = 'long'
    f = fundingRate
    const delta = f * L
    newL = (1 - f) * L
    newS = S + delta
    g = delta / S
  } else {
    // Shorts pay longs.
    dominant = 'short'
    f = -fundingRate
    const delta = f * S
    newS = (1 - f) * S
    newL = L + delta
    g = delta / L
  }

  const newPositions = state.positions.map((p) => {
    if (p.size <= 0) return p
    if (p.direction === dominant) {
      // Haircut.
      const size = (1 - f) * p.size
      const costBasis = (1 - f) * p.costBasis
      const leverage = getLeverage(size, costBasis)
      return {
        ...p,
        size,
        costBasis,
        leverage,
        liquidationPrice: liquidationPrice(p.direction, p.entryPrice, leverage),
      }
    }
    // Minority: scale up.
    const size = (1 + g) * p.size
    const costBasis = (1 + g) * p.costBasis
    const leverage = getLeverage(size, costBasis)
    return {
      ...p,
      size,
      costBasis,
      leverage,
      liquidationPrice: liquidationPrice(p.direction, p.entryPrice, leverage),
    }
  })

  return { pool: { L: newL, S: newS }, positions: newPositions }
}

export type FundingClose = {
  position: PerpPosition
  charge: number
  payout: number
}

type FundingChange = {
  // The event needs the charged row even when a liquidation immediately follows.
  position: PerpPosition
  notional: number
  // The rounded change to the stored margin is what reverse replay undoes.
  costBasisDelta: number
} & ({ charge: number } | { credit: number })

/** Compare the remainder to one cent allowing only subtraction roundoff. */
export const isFundingRemainderBelowMinimum = (
  before: number,
  charge: number
) => {
  const rounding = Math.min(
    1e-6,
    4 * Number.EPSILON * Math.max(Math.abs(before), Math.abs(charge))
  )
  return before - charge < PERP_MIN_REMAINDER_COST_BASIS - rounding
}

const withFundingMargin = (position: PerpPosition, costBasis: number) => {
  const { direction, entryPrice, size } = position
  const leverage = getLeverage(size, costBasis)
  return {
    ...position,
    costBasis,
    leverage,
    // A charge can consume all margin at entry. The limiting liquidation
    // price is the entry itself, even for a short whose leverage is now zero.
    liquidationPrice:
      costBasis === 0
        ? entryPrice
        : liquidationPrice(direction, entryPrice, leverage),
  }
}

// A small reserve can be the difference of two much larger numbers. Bound
// cancellation in the funding calculation while those operands are available.
const fundingRoundingBudget = (state: PerpState, price: number) => {
  const scale = state.positions.reduce(
    (sum, p) =>
      sum + p.size + p.costBasis + Math.abs(getUnrealizedEquity(p, price)),
    0
  )
  if (!Number.isFinite(scale)) return 0
  return (
    2 * getPerpSolvencyDust(state, price) +
    Math.min(1e-6, 4 * Number.EPSILON * scale)
  )
}

const fundingPoolMinimum = (
  side: PerpDirection,
  projected: number,
  next: PerpState,
  prior: PerpState,
  price: number
) => {
  const opposite = side === 'long' ? 'short' : 'long'
  const reserve = calculateSideReserve(side, next, price)
  const profit = calculateSideProfit(opposite, next, price)
  const due = reserve + profit
  // Keep a strictly covered book strictly covered even if subtracting
  // reserve from the rounded sum would leave cover one ulp short.
  const minimum =
    due - reserve < profit &&
    calculateAvailableCover(opposite, prior, price) >=
      calculateSideProfit(opposite, prior, price)
      ? due + Number.EPSILON * due
      : due
  const gap = minimum - projected
  assertFiniteNumber('funding pool gap', gap)
  if (gap > 0) {
    const budget =
      fundingRoundingBudget(prior, price) +
      PERP_SOLVENCY_FACTOR_TOLERANCE *
        calculateSideProfit(opposite, prior, price)
    if (gap > budget)
      throw new Error('funding pool shortfall exceeds rounding budget')
  }
  return minimum
}

// Settle against one escrow total. Raising either pool to its minimum
// consumes the other side's surplus first. Only a shortfall across both
// pools can reduce an exit payout.
const reconcileFundingPools = (
  prior: PerpState,
  positions: PerpPosition[],
  payer: PerpDirection,
  payerDebit: number,
  closed: FundingClose[],
  price: number
) => {
  const { L, S } = prior.pool
  const next = { pool: prior.pool, positions }
  const receiver = payer === 'long' ? 'short' : 'long'
  const afterPayouts = (exits: FundingClose[]) =>
    L + S - exits.reduce((sum, exit) => sum + exit.payout, 0)
  const target = afterPayouts(closed)
  const projected = (payer === 'long' ? L : S) - payerDebit
  const payerMin = fundingPoolMinimum(payer, projected, next, prior, price)
  const receiverMin = fundingPoolMinimum(
    receiver,
    target - projected,
    next,
    prior,
    price
  )
  const trim = payerMin + receiverMin - target
  const exits = trimSettlements(closed, payer, trim)
  const total = exits === closed ? target : afterPayouts(exits)

  let paying = Math.max(payerMin, Math.min(projected, total - receiverMin))
  let receiving = Math.max(receiverMin, total - paying)
  // Subtracting the larger pool from escrow is exact (within a factor
  // of two). If it rounded up at the smaller pool's expense, round it
  // down out of surplus first. With no surplus or payouts left, the
  // final solvency check decides whether the residual is tolerable.
  if (paying + receiving !== total) {
    const balanceLarger = (
      large: number,
      minimum: number,
      otherMinimum: number
    ) => {
      const adjusted =
        total - large < otherMinimum
          ? Math.max(minimum, large - Number.EPSILON * large)
          : large
      return Math.min(total, adjusted)
    }
    if (paying >= receiving) {
      paying = balanceLarger(paying, payerMin, receiverMin)
      receiving = total - paying
    } else {
      receiving = balanceLarger(receiving, receiverMin, payerMin)
      paying = total - receiving
    }
  }
  const pool =
    payer === 'long' ? { L: paying, S: receiving } : { L: receiving, S: paying }
  return { pool, closed: exits }
}

/**
 * Funding on mark notional leaves units and unrealized profit unchanged.
 * A charge releases the same amount of refundable reserve on the paying
 * side. A profitable exit instead releases all its margin and the opposing
 * pool's obligation to pay its profit. The receiving pool gets all charges,
 * including those withheld from exits. Receivers earn the rate on their
 * own mark notional, scaled down together if collections fall short.
 * Any excess stays in that pool as house surplus against opposing profits.
 */
export const applyNotionalFunding = (
  state: PerpState,
  fundingRate: number,
  price: number
) => {
  const changes: FundingChange[] = []
  const liquidated: PerpPosition[] = []
  const closed: FundingClose[] = []
  const units = getPerpOpenUnits(state.positions)
  if (fundingRate === 0 || units.long === 0 || units.short === 0)
    return {
      state,
      changes,
      liquidated,
      closed,
      poolLongDelta: 0,
      poolShortDelta: 0,
    }

  const payer = fundingRate > 0 ? 'long' : 'short'
  const receiver = payer === 'long' ? 'short' : 'long'
  let totalCharge = 0
  let payerDebit = 0
  const charged = state.positions.flatMap((p) => {
    if (p.size <= 0 || p.direction !== payer) return [p]
    const notional = getPerpMarkNotional(p, price)
    const profit = getUnrealizedEquity(p, price)
    const value = getPositionValue(p, price)
    assertFiniteNumber('mark notional', notional)
    assertFiniteNumber('position value', value)
    const charge = Math.min(Math.abs(fundingRate) * notional, value)
    totalCharge += charge
    const margin = p.costBasis - charge
    if (profit > 0 && isFundingRemainderBelowMinimum(p.costBasis, charge)) {
      closed.push({ position: p, charge, payout: value - charge })
      payerDebit += p.costBasis
      return []
    }

    payerDebit += charge
    const position = withFundingMargin(p, margin)
    const costBasisDelta = position.costBasis - p.costBasis
    if (costBasisDelta !== 0)
      changes.push({ position, notional, charge, costBasisDelta })
    // A profitable payer still here has at least the minimum margin, and
    // value exceeds margin. Only a flat or losing payer can forfeit dust.
    if (profit <= 0 && isFundingRemainderBelowMinimum(value, charge)) {
      liquidated.push(position)
      return [{ ...position, size: 0, costBasis: 0, leverage: 0 }]
    }
    return [position]
  })
  assertFiniteNumber('total funding', totalCharge)
  const positions = charged.map((p) => {
    if (p.size <= 0 || p.direction !== receiver) return p
    const notional = getPerpMarkNotional(p, price)
    assertFiniteNumber('mark notional', notional)
    // Taking the unit ratio first avoids overflowing D × notional when
    // payers have too little equity to cover the full rate.
    const credit = Math.min(
      Math.abs(fundingRate) * notional,
      totalCharge * (p.size / p.entryPrice / units[receiver])
    )
    const position = withFundingMargin(p, p.costBasis + credit)
    const costBasisDelta = position.costBasis - p.costBasis
    if (costBasisDelta !== 0)
      changes.push({ position, notional, credit, costBasisDelta })
    return position
  })

  const { L, S } = state.pool
  const { pool, closed: exits } = reconcileFundingPools(
    state,
    positions,
    payer,
    payerDebit,
    closed,
    price
  )
  return {
    state: { pool, positions },
    changes,
    liquidated,
    closed: exits,
    poolLongDelta: pool.L - L,
    poolShortDelta: pool.S - S,
  }
}

// -------- liquidation & ADL --------

export const isLiquidated = (position: PerpPosition, price: number) => {
  if (position.size <= 0 || position.leverage <= 0) return false
  return position.direction === 'long'
    ? price <= position.liquidationPrice
    : price >= position.liquidationPrice
}

/**
 * Process liquidations at oracle price P (paper §2.4, eq. 10).
 * Liquidated positions have their size and cost basis zeroed; margin stays in
 * the pool (L unchanged). Returns new state + list of liquidated positions.
 */
export const processLiquidations = (state: PerpState, price: number) => {
  const liquidated: PerpPosition[] = []
  const positions = state.positions.map((p) => {
    if (!isLiquidated(p, price)) return p
    liquidated.push(p)
    return {
      ...p,
      size: 0,
      costBasis: 0,
      leverage: 0,
    }
  })
  return { state: { pool: state.pool, positions }, liquidated }
}

/**
 * Auto-deleverage (paper §2.4, eq. 11–12).
 * Only profitable positions are scaled down; cost basis unchanged.
 */
export const applyADL = (state: PerpState, price: number) => {
  const { L, S } = state.pool
  const longs = state.positions.filter(
    (p) => p.direction === 'long' && p.size > 0
  )
  const shorts = state.positions.filter(
    (p) => p.direction === 'short' && p.size > 0
  )

  const profit = (p: PerpPosition) => getUnrealizedEquity(p, price)

  const EL = longs
    .filter((p) => profit(p) > 0)
    .reduce((s, p) => s + profit(p), 0)
  const ES = shorts
    .filter((p) => profit(p) > 0)
    .reduce((s, p) => s + profit(p), 0)

  const CS = shorts.reduce(
    (s, p) => s + Math.min(p.costBasis, getPositionValue(p, price)),
    0
  )
  const CL = longs.reduce(
    (s, p) => s + Math.min(p.costBasis, getPositionValue(p, price)),
    0
  )

  // Cross-side deficit transfer. Margin refunds are senior to unrealized
  // profits, and the two pools sit behind ONE escrow balance.
  //
  // A side's pool can fall below that side's own refundable margin when
  // realized profits were paid to the opposing side against unrealized
  // losses that later recovered (UK carbon 2026-08-07, and the OpenRouter
  // open-weight share market 2026-08-29). ADL alone cannot repair that
  // state: it scales profits and never cost bases, so the factor clamps to
  // 0, every winner is settled and removed, and the deficit is still there
  // with no profit left to scale against. assertPerpStateSolvent then sees
  // -Infinity and the oracle apply fail-closes — forever, at a stale price.
  //
  // assertPerpEscrowBalance checks L + S against one contract balance, so
  // the L/S split is an accounting convention rather than a custody
  // boundary. Before pricing ADL, if one side is short of its own reserve and
  // the other holds at least that much above its reserve, move the deficit
  // across. At most one direction is non-zero — a side in deficit has no
  // surplus by construction. Total escrow is unchanged and no user balance
  // moves. A book that was already covered transfers exactly zero, so this is
  // inert on every market that was not wedged.
  //
  // All-or-nothing on purpose. A partial transfer cannot make the book
  // representable — the recipient's cover is still negative afterwards, so the
  // assert throws either way — but it DOES change the ADL factors on the way
  // there, and a donor drained to exactly zero pushes the opposing factor to 0,
  // which settles that side and overdraws its pool. Transferring only when the
  // donor fully covers the deficit means this can turn a throw into a success
  // and can never reshape a path that was going to throw regardless.
  const surplusL = L - CL
  const surplusS = S - CS
  // Exact, with no allowance: the donor is held at its reserve below, so any
  // shortfall this let through would be minted into the pools, and a real
  // shortfall small enough to pass on every tick would mint its way past
  // escrow tolerance with no escrow check on a price-only tick. The cost is
  // that a surplus that is the deficit exactly can still round an ulp short
  // of it (64.1 - 0.1 < 64) and be declined, as before.
  const transferToL = surplusL < 0 && surplusS >= -surplusL ? -surplusL : 0
  const transferToS = surplusS < 0 && surplusL >= -surplusS ? -surplusS : 0
  /** Positive = moved S -> L, negative = moved L -> S. */
  const crossSideTransfer = transferToL - transferToS
  // Assign the RECIPIENT its reserve exactly rather than computing
  // `L + (CL - L)`, which is not exactly CL in float and can leave cover one
  // ULP negative. On a side with no profit left that ULP reads as -Infinity.
  //
  // Hold the DONOR at no less than its own reserve, for the same reason. The
  // transfer only happens when the donor's surplus, as computed, covers the
  // deficit, so a donor left under its reserve is short by the rounding of
  // that surplus, an ulp or so of the far larger pool it was: 100,000.01 -
  // 100,000 lands 5e-12 under a 0.01 reserve. Left there it is a gap below a
  // reserve, which funding grows (see debitPool).
  //
  // Each assignment moves escrow by at most about an ULP of the pool it
  // adjusts. assertPerpEscrowBalance tolerates that on pools under about 4e12
  // mana; past that an ULP outgrows its 1e-3 cap, as the recipient's
  // assignment alone always has.
  const adjustedL =
    transferToL > 0 ? CL : transferToS > 0 ? Math.max(L - transferToS, CL) : L
  const adjustedS =
    transferToS > 0 ? CS : transferToL > 0 ? Math.max(S - transferToL, CS) : S

  const sL = EL > 0 ? (adjustedS - CS) / EL : 1
  const sS = ES > 0 ? (adjustedL - CL) / ES : 1

  const adlFactorLong = sL < 1 ? Math.max(sL, 0) : 1
  const adlFactorShort = sS < 1 ? Math.max(sS, 0) : 1

  const settled: AdlSettlement[] = []
  const positions = state.positions
    .map((p) => {
      if (p.size <= 0) return p
      const π = profit(p)
      const factor = p.direction === 'long' ? adlFactorLong : adlFactorShort

      // A zero ADL factor extinguishes all future exposure but must not
      // extinguish the user's retained margin. Settle that margin from the
      // position's own pool and remove the position explicitly; engine
      // callers mirror the pool debit with a user payout transaction.
      if (factor === 0 && π > 0) {
        settled.push({ position: p, payout: p.costBasis })
        return null
      }

      if (p.direction === 'long' && sL < 1 && π > 0) {
        const size = adlFactorLong * p.size
        const leverage = getLeverage(size, p.costBasis)
        return {
          ...p,
          size,
          leverage,
          liquidationPrice: liquidationPrice('long', p.entryPrice, leverage),
        }
      }
      if (p.direction === 'short' && sS < 1 && π > 0) {
        const size = adlFactorShort * p.size
        const leverage = getLeverage(size, p.costBasis)
        return {
          ...p,
          size,
          leverage,
          liquidationPrice: liquidationPrice('short', p.entryPrice, leverage),
        }
      }
      return p
    })
    .filter((p): p is PerpPosition => p != null)

  const longSettlementPayout = settled
    .filter((s) => s.position.direction === 'long')
    .reduce((sum, s) => sum + s.payout, 0)
  const shortSettlementPayout = settled
    .filter((s) => s.position.direction === 'short')
    .reduce((sum, s) => sum + s.payout, 0)

  // Settling can drain a pool far larger than what it leaves, so debitPool
  // absorbs the dust that leaves behind; the settlements on that side pay
  // what actually left their pool.
  const next: PerpState = { pool: state.pool, positions }
  const long = debitPool(
    'long',
    adjustedL,
    longSettlementPayout,
    next,
    state,
    price
  )
  const short = debitPool(
    'short',
    adjustedS,
    shortSettlementPayout,
    next,
    state,
    price
  )

  return {
    state: { pool: { L: long.pool, S: short.pool }, positions },
    adlFactorLong,
    adlFactorShort,
    settled: trimSettlements(
      trimSettlements(settled, 'long', longSettlementPayout - long.paid),
      'short',
      shortSettlementPayout - short.paid
    ),
    crossSideTransfer,
  }
}

/** Takes `trim` off `side`'s settlements, the largest first. */
const trimSettlements = <T extends AdlSettlement>(
  settled: T[],
  side: PerpDirection,
  trim: number
) => {
  if (!(trim > 0)) return settled
  const payouts = settled.map((s) => s.payout)
  const largestFirst = settled
    .map((_, i) => i)
    .filter((i) => settled[i].position.direction === side)
    .sort((a, b) => payouts[b] - payouts[a])
  let rest = trim
  for (const i of largestFirst) {
    const take = Math.min(rest, payouts[i])
    payouts[i] -= take
    rest -= take
    if (!(rest > 0)) break
  }
  return settled.map((s, i) =>
    payouts[i] === s.payout ? s : { ...s, payout: payouts[i] }
  )
}

// -------- open / close --------

export type OpenResult = {
  state: PerpState
  position: PerpPosition
  deltaSize: number
  deltaCostBasis: number
  deltaOriginalCostBasis: number
}

/**
 * Open or add to a position (paper §2.2, eq. 3).
 *
 * The paper keeps every tranche separate (`P' = P ∪ [(d, m·ℓ, m, P)]`). We
 * collapse them into one row per (user, direction), so the merged entry
 * price has to be chosen such that the collapsed position has exactly the
 * same equity as the two tranches would have had.
 *
 * Equity (eq. 13) is π = ±(P − Pe)/Pe · q, where q is mana-NOTIONAL, so the
 * underlying unit count is q/Pe. Merging conserves value only if the units
 * add up: q/Pe = q₁/Pe₁ + q₂/Pe₂, i.e. the merged entry price is the
 * units-weighted HARMONIC mean, not the arithmetic one.
 *
 * Using the arithmetic mean here silently mints equity for shorts and burns
 * it for longs on every add — by q₁·q₂·(1−r)²/(q₁ + r·q₂) with
 * r = P_add/Pe₁, paid out of the opposing pool. See the value-conservation
 * tests in amm.test.ts.
 *
 * `metric-periods.ts` reverses this exact formula to reconstruct historical
 * positions. The two must change together.
 *
 * Caller must enforce one-way mode before calling this.
 */
export const openPosition = (
  state: PerpState,
  userId: string,
  contractId: string,
  direction: PerpDirection,
  mana: number,
  leverage: number,
  oraclePrice: number,
  existing?: PerpPosition,
  now = Date.now()
): OpenResult => {
  const newSize = mana * leverage
  const newCostBasis = mana
  const L = state.pool.L + (direction === 'long' ? mana : 0)
  const S = state.pool.S + (direction === 'short' ? mana : 0)

  let nextPosition: PerpPosition
  if (existing && existing.size > 0) {
    const totalSize = existing.size + newSize
    const entryPrice = mergedEntryPrice(
      existing.size,
      existing.entryPrice,
      newSize,
      oraclePrice
    )
    const costBasis = existing.costBasis + newCostBasis
    const lev = getLeverage(totalSize, costBasis)
    nextPosition = {
      userId,
      contractId,
      direction,
      size: totalSize,
      costBasis,
      originalCostBasis: existing.originalCostBasis + mana,
      takerFeeCostBasis: existing.takerFeeCostBasis ?? 0,
      entryPrice,
      leverage: lev,
      liquidationPrice: liquidationPrice(direction, entryPrice, lev),
      openedTime: existing.openedTime,
      updatedTime: now,
    }
  } else {
    nextPosition = {
      userId,
      contractId,
      direction,
      size: newSize,
      costBasis: newCostBasis,
      originalCostBasis: mana,
      takerFeeCostBasis: 0,
      entryPrice: oraclePrice,
      leverage,
      liquidationPrice: liquidationPrice(direction, oraclePrice, leverage),
      openedTime: now,
      updatedTime: now,
    }
  }

  const newPositions = [
    ...state.positions.filter(
      (p) => !(p.userId === userId && p.direction === direction)
    ),
    nextPosition,
  ]

  return {
    state: { pool: { L, S }, positions: newPositions },
    position: nextPosition,
    deltaSize: newSize,
    deltaCostBasis: newCostBasis,
    deltaOriginalCostBasis: mana,
  }
}

export type CloseResult = {
  state: PerpState
  payout: number // mana paid to user
  pnl: number // π realized on the closed leg
  poolLongDelta: number
  poolShortDelta: number
  /** Fraction actually closed — 1 for a full close, including a partial one
   * promoted to a full close because its remainder would have been dust. */
  fraction: number
  /** The closed leg's share of the row. Equals the row's own values on a
   * full close, so callers can stamp events from these unconditionally. */
  closedSize: number
  closedCostBasis: number
  closedOriginalCostBasis: number
  closedTakerFeeCostBasis: number
  /** The surviving row, or null when the whole position was closed. */
  remainingPosition: PerpPosition | null
}

/**
 * Smallest fraction of a position a partial close may take.
 *
 * Below this the close is not worth the row it writes: it mints an event (and
 * its streak credit) for a change the trader cannot see, and on a small
 * position the payout rounds to nothing. A caller wanting less should not
 * close at all.
 */
export const PERP_MIN_CLOSE_FRACTION = 0.01

/**
 * Margin below which a partial close's REMAINDER is not worth keeping open,
 * so the close is promoted to a full one.
 *
 * Without this, `fraction = 0.9999` leaves a row of a few thousandths of a
 * mana that still accrues funding every period, still shows on the market
 * page, and still has to be closed by hand. The bound is on the remaining
 * COST BASIS rather than on `1 - fraction` because that is the quantity that
 * has to stay meaningful: a fractional rule would strand dust on a large
 * position and delete real margin on a small one.
 */
export const PERP_MIN_REMAINDER_COST_BASIS = 0.01

/**
 * Relative slack between the notional a partial close was sized against and
 * the row the transaction actually locked.
 *
 * Representation dust only — NOT semantic drift. `size` round-trips through a
 * postgres `numeric` and back, and that is the only difference this is here to
 * forgive. Anything that genuinely moved the row (funding scaling it, an ADL
 * haircut, another partial close landing first) must fail the check, because
 * in every one of those cases the fraction the caller chose was chosen against
 * a position that no longer exists, and applying it to the survivor silently
 * executes a different trade than the one they consented to.
 */
export const PERP_EXPECTED_SIZE_TOLERANCE = 1e-9

/**
 * Whether a partial close's `expectedSize` still describes the locked row.
 *
 * Relative, so it means the same thing on an M$10 position and an M$10m one.
 */
export const perpSizeMatchesExpectation = (
  actualSize: number,
  expectedSize: number
) => {
  if (!Number.isFinite(actualSize) || !Number.isFinite(expectedSize))
    return false
  const scale = Math.max(Math.abs(actualSize), Math.abs(expectedSize), 1)
  return (
    Math.abs(actualSize - expectedSize) <= PERP_EXPECTED_SIZE_TOLERANCE * scale
  )
}

/**
 * The fraction a close will ACTUALLY take, given what the caller asked for.
 *
 * Separate from `closePosition` so a caller can price and describe the close
 * ("this closes your whole position") before committing to it, and so the
 * promotion rule has exactly one definition.
 */
export const resolvePerpCloseFraction = (
  position: Pick<PerpPosition, 'size' | 'costBasis'>,
  requested: number
) => {
  if (!Number.isFinite(requested) || requested <= 0 || requested > 1)
    throw new Error('close fraction must be a finite number in (0, 1]')
  if (requested >= 1) return 1
  if (requested < PERP_MIN_CLOSE_FRACTION)
    throw new Error(
      `close fraction must be at least ${PERP_MIN_CLOSE_FRACTION} or exactly 1`
    )
  const remainingSize = position.size - requested * position.size
  const remainingCostBasis = position.costBasis - requested * position.costBasis
  if (remainingSize <= 0 || remainingCostBasis < PERP_MIN_REMAINDER_COST_BASIS)
    return 1
  return requested
}

/**
 * Close all or part of a long or short position at the oracle price (paper
 * §2.5, eq. 13–15). Solvency invariant guarantees the opposing pool can
 * cover π > 0.
 *
 * A partial close is exactly `fraction` of the full one. π is linear in `q`,
 * and the payout and both pool debits are linear in π and `c`, so closing
 * `z` of a row leaves the book in precisely the state it would have been in
 * had the trader opened `1 - z` of that position and closed a separate `z`
 * one — which is why the survivor keeps its entry price, its leverage
 * (ℓ = q/c is invariant under the split) and therefore its liquidation price.
 * Nothing about the risk of the remaining exposure changes.
 */
export const closePosition = (
  state: PerpState,
  position: PerpPosition,
  price: number,
  /** Fraction of the position to close; 1 (the default) closes all of it.
   * A fraction whose remainder would be dust is promoted to a full close, so
   * read `fraction` off the result for what actually happened. */
  requestedFraction = 1,
  now = Date.now()
): CloseResult => {
  const fraction = resolvePerpCloseFraction(position, requestedFraction)
  const isFull = fraction === 1

  const positionFeeBasis = position.takerFeeCostBasis ?? 0
  const closedSize = isFull ? position.size : fraction * position.size
  const closedCostBasis = isFull
    ? position.costBasis
    : fraction * position.costBasis
  const closedOriginalCostBasis = isFull
    ? position.originalCostBasis
    : fraction * position.originalCostBasis
  const closedTakerFeeCostBasis = isFull
    ? positionFeeBasis
    : fraction * positionFeeBasis

  // Priced on the CLOSED leg. On a full close this is the row itself, so the
  // arithmetic below is bit-for-bit what it was before partial closes existed.
  const closedLeg: PerpPosition = isFull
    ? position
    : { ...position, size: closedSize, costBasis: closedCostBasis }

  const π = getUnrealizedEquity(closedLeg, price)
  let poolLongDelta = 0
  let poolShortDelta = 0
  let payout = 0

  if (π <= 0) {
    payout = Math.max(closedCostBasis + π, 0)
    if (position.direction === 'long') poolLongDelta = -payout
    else poolShortDelta = -payout
  } else {
    payout = closedCostBasis + π
    if (position.direction === 'long') {
      poolLongDelta = -closedCostBasis
      poolShortDelta = -π
    } else {
      poolShortDelta = -closedCostBasis
      poolLongDelta = -π
    }
  }

  // The survivor is the row MINUS the closed leg, by subtraction rather than
  // by scaling with (1 - fraction): the two halves must add back up to the
  // original exactly, because metric-periods reconstructs the pre-close row
  // by adding this event's deltas onto the surviving one, and a split that
  // does not conserve leaves that replay drifting on every partial close.
  const remainingPosition: PerpPosition | null = isFull
    ? null
    : (() => {
        const size = position.size - closedSize
        const costBasis = position.costBasis - closedCostBasis
        // Recomputed rather than carried over: ℓ = q/c is invariant under the
        // split in exact arithmetic but can move an ulp in float, and the row
        // has to stay self-consistent for the liquidation scan and for
        // assertPerpPositionNumbers.
        const leverage = getLeverage(size, costBasis)
        return {
          ...position,
          size,
          costBasis,
          originalCostBasis:
            position.originalCostBasis - closedOriginalCostBasis,
          takerFeeCostBasis: positionFeeBasis - closedTakerFeeCostBasis,
          leverage,
          liquidationPrice: liquidationPrice(
            position.direction,
            position.entryPrice,
            leverage
          ),
          updatedTime: now,
        }
      })()

  // Replaced in place rather than filtered and re-appended, so a partial
  // close does not reorder the book.
  const positions = remainingPosition
    ? state.positions.map((p) =>
        p.userId === position.userId && p.direction === position.direction
          ? remainingPosition
          : p
      )
    : state.positions.filter(
        (p) =>
          !(p.userId === position.userId && p.direction === position.direction)
      )

  // A close can pay out far more than its pools keep (a profit that consumes
  // the whole cover leaves only the opposing reserve), so debitPool absorbs
  // the dust that leaves behind while the payment is still known.
  const next: PerpState = { pool: state.pool, positions }
  const long =
    poolLongDelta < 0
      ? debitPool('long', state.pool.L, -poolLongDelta, next, state, price)
      : { pool: state.pool.L + poolLongDelta, paid: 0 }
  const short =
    poolShortDelta < 0
      ? debitPool('short', state.pool.S, -poolShortDelta, next, state, price)
      : { pool: state.pool.S + poolShortDelta, paid: 0 }
  if (poolLongDelta < 0) poolLongDelta = -long.paid
  if (poolShortDelta < 0) poolShortDelta = -short.paid
  // The legs as actually paid: bit-for-bit the payout above unless a pool
  // needed reconciling.
  payout = -poolLongDelta - poolShortDelta

  return {
    state: { pool: { L: long.pool, S: short.pool }, positions },
    payout,
    pnl: π,
    poolLongDelta,
    poolShortDelta,
    fraction,
    closedSize,
    closedCostBasis,
    closedOriginalCostBasis,
    closedTakerFeeCostBasis,
    remainingPosition,
  }
}

// -------- solvency --------

/**
 * Launch guardrail beyond the ManiPerp paper: aggregate exposure on either
 * side may not exceed this multiple of the backing the opposing side provides.
 *
 * This still permits high leverage for small positions, while preventing a
 * freshly opened position (which has no unrealized profit yet) from creating
 * effectively unlimited future claims against a finite pool.
 *
 * Read it as an adverse move of 1/M where M is this multiple: the cap is sized
 * so this side's profit over a 10% move still fits the backing available for
 * it. See `calculateMatchedCredit` for the derivation.
 */
export const PERP_OPEN_INTEREST_COVER_MULTIPLE = 10

export type PerpOpenInterestCapacity = {
  openInterest: number
  availableCover: number
  /** Notional the opposing book funds out of its own losses. */
  matchedCredit: number
  limit: number
  headroom: number
  isWithinLimit: boolean
}

export const isPerpOpenInterestWithinLimit = (
  openInterest: number,
  limit: number
) => {
  assertFiniteNumber('open interest', openInterest)
  assertFiniteNumber('open interest limit', limit)
  if (openInterest < 0 || limit < 0)
    throw new Error('open interest and limit must be non-negative')

  // Accommodate only arithmetic dust at the exact boundary. The absolute cap
  // keeps a very large market from gaining meaningful capacity via tolerance.
  const tolerance = Math.min(
    0.001,
    128 * Number.EPSILON * Math.max(1, Math.abs(openInterest), Math.abs(limit))
  )
  return openInterest <= limit + tolerance
}

/** Refundable value of a side's open positions, each capped at cost basis. */
const calculateSideReserve = (
  side: PerpDirection,
  state: PerpState,
  price: number
) =>
  state.positions
    .filter((p) => p.direction === side && p.size > 0)
    .reduce(
      (sum, p) => sum + Math.min(p.costBasis, getPositionValue(p, price)),
      0
    )

/** A side's unrealized profit: what the opposing pool's cover must pay. */
const calculateSideProfit = (
  side: PerpDirection,
  state: PerpState,
  price: number
) =>
  state.positions
    .filter((p) => p.direction === side && p.size > 0)
    .reduce((s, p) => s + Math.max(getUnrealizedEquity(p, price), 0), 0)

const calculateAvailableCover = (
  side: PerpDirection,
  state: PerpState,
  price: number
) => {
  const opposingPool = side === 'long' ? state.pool.S : state.pool.L
  const oppositeDirection = side === 'long' ? 'short' : 'long'
  return opposingPool - calculateSideReserve(oppositeDirection, state, price)
}

/**
 * Notional the OPPOSING book can fund out of its own losses.
 *
 * The cap exists to bound the drain on the opposing pool from this side's
 * profits over an adverse move of x = 1 / PERP_OPEN_INTEREST_COVER_MULTIPLE.
 * Over such a move:
 *
 *   this side's profit ≈ x · OI(side)
 *   released           = R(opp, P) − R(opp, P'), the opposing reserve that
 *                        actually stops being reserved as the move goes
 *                        against them — and it is released INTO the very pool
 *                        that pays this side.
 *   net drain          ≈ x · OI(side) − released
 *
 * Requiring `net drain ≤ availableCover` and multiplying through by the
 * multiple M = 1/x gives
 *
 *   OI(side) ≤ M · availableCover + M · released
 *
 * and the second term is this credit.
 *
 * ⚠️ `released` must be evaluated at BOTH prices. R is
 * `min(costBasis, positionValue)`, which is FLAT in price wherever the
 * opposing position is in profit — value exceeds cost basis, the `min` clamps
 * to cost basis, and an adverse move releases nothing at all. Crediting
 * `M · R(opp, P)` instead (the first version of this) hands out capacity
 * against margin that the move never frees: mark 100, a short of size 1000 at
 * entry 200 with 100 of basis against a 100 short pool reserves its whole 100,
 * so the naive form credits 1000 of long notional — and at mark 110 that short
 * is still deeply profitable, still reserves the entire pool, and the new long
 * has zero cover and is factor-zero ADL'd on its first profitable tick.
 *
 * Because R is non-increasing over an adverse move and can fall by at most the
 * position's own loss, `released ≤ x · OI(opp)`, so `M · released ≤ OI(opp)`;
 * the explicit `min` against opposing OI below is therefore belt-and-braces
 * against float, not the binding constraint. And since `released ≤ R(opp, P)`,
 * the two terms telescope wherever cover is non-negative:
 *
 *   M · (pool − R) + M · released  ≤  M · pool
 *
 * so the cap can never promise more than the whole opposing pool over the move
 * it is sized for.
 *
 * Without this term the cap compares a NOTIONAL quantity against a MARGIN one
 * and never looks at opposing notional at all, so a market can refuse the
 * trade that would balance it while still accepting the trade that worsens
 * the imbalance. Measured on prod 2026-08-31: the BTC market held 734,349
 * long vs 928,994 short of notional — a short-heavy book — with 1,129 of long
 * headroom against 544,752 of short headroom, and was rejecting M$110 longs.
 */
const calculateMatchedCredit = (
  side: PerpDirection,
  state: PerpState,
  price: number
) => {
  const oppositeDirection = side === 'long' ? 'short' : 'long'
  const opposing = state.positions.filter(
    (p) => p.direction === oppositeDirection && p.size > 0
  )
  // The move this cap is sized for, in the direction that hurts the opposing
  // side: up for a long book, down for a short one.
  const x = 1 / PERP_OPEN_INTEREST_COVER_MULTIPLE
  const movedPrice = side === 'long' ? price * (1 + x) : price * (1 - x)

  const openInterest = opposing.reduce((sum, p) => sum + p.size, 0)
  // Per position, and floored at zero: one holder whose reserve does not move
  // must not have another's release netted away against it.
  const released = opposing.reduce(
    (sum, p) =>
      sum +
      Math.max(
        Math.min(p.costBasis, getPositionValue(p, price)) -
          Math.min(p.costBasis, getPositionValue(p, movedPrice)),
        0
      ),
    0
  )
  return Math.min(openInterest, released * PERP_OPEN_INTEREST_COVER_MULTIPLE)
}

/**
 * Aggregate side capacity at the current oracle price.
 *
 * `availableCover` deliberately deducts each opposite-side position's current
 * refundable value, capped at its cost basis. This is the same reserve used by
 * the ADL solvency calculation, so committed trader margin is not counted as
 * free backing for new exposure. `matchedCredit` then adds back the exposure
 * the opposing book funds out of its own losses — see above.
 */
export const getPerpOpenInterestCapacity = (
  side: PerpDirection,
  state: PerpState,
  price: number
): PerpOpenInterestCapacity => {
  assertPerpStateNumbers(state, price)

  const openInterest = state.positions
    .filter((p) => p.direction === side && p.size > 0)
    .reduce((sum, p) => sum + p.size, 0)
  assertFiniteNumber(`${side} open interest`, openInterest)

  const availableCover = calculateAvailableCover(side, state, price)
  assertFiniteNumber(`${side} available cover`, availableCover)

  const matchedCredit = calculateMatchedCredit(side, state, price)
  assertFiniteNumber(`${side} matched credit`, matchedCredit)

  // The telescoping above holds only where cover is non-negative. On a book
  // that is already short of its own reserve, cover floors at 0 while the
  // credit keeps counting reserved value the pool does not actually hold, so
  // bound the result explicitly: over a 1/M move this side's profit is OI/M,
  // and the most the opposing side can ever fund is its entire pool. This is a
  // no-op on every healthy book.
  const opposingPool = side === 'long' ? state.pool.S : state.pool.L
  const limit = Math.min(
    Math.max(availableCover, 0) * PERP_OPEN_INTEREST_COVER_MULTIPLE +
      matchedCredit,
    Math.max(opposingPool, 0) * PERP_OPEN_INTEREST_COVER_MULTIPLE
  )
  assertFiniteNumber(`${side} open interest limit`, limit)

  return {
    openInterest,
    availableCover,
    matchedCredit,
    limit,
    headroom: Math.max(limit - openInterest, 0),
    isWithinLimit: isPerpOpenInterestWithinLimit(openInterest, limit),
  }
}

/**
 * Capacity seen by the opening leg of a trade.
 *
 * A flip closes the trader's opposite-side position first. That close changes
 * both the opposing pool and the opposing open interest used by the cap, so a
 * client preview against the unmodified book can promise headroom that the
 * atomic engine correctly rejects after performing the close.
 */
export const getPerpOpenInterestCapacityForOpen = (
  side: PerpDirection,
  state: PerpState,
  price: number,
  positionToClose?: PerpPosition
): PerpOpenInterestCapacity => {
  // Validate before closing so a malformed row cannot disappear during the
  // simulated transition and turn into a plausible-looking preview.
  assertPerpStateNumbers(state, price)
  if (positionToClose?.direction === side)
    throw new Error('capacity preview may only close the opposite side')
  const stateBeforeOpen = positionToClose
    ? closePosition(state, positionToClose, price).state
    : state
  return getPerpOpenInterestCapacity(side, stateBeforeOpen, price)
}

/**
 * Solvency factor for a side: cover over profit, >= 1 when every winner could
 * close now and be paid in full. This is the raw ratio, the same scale ADL
 * applies, and it words the errors. The pass/fail decision is
 * isPerpSideSolvent, which also forgives float dust that this ratio magnifies
 * without bound as the profit shrinks toward zero.
 */
export const solvencyFactor = (
  side: PerpDirection,
  state: PerpState,
  price: number
) => {
  const E = calculateSideProfit(side, state, price)
  const availableCover = calculateAvailableCover(side, state, price)
  if (E <= 0) return availableCover >= 0 ? Infinity : -Infinity
  return availableCover / E
}

/**
 * Relative tolerance for the post-correction solvency ratio. ADL targets
 * exactly 1, so a small allowance is needed for floating-point division.
 */
export const PERP_SOLVENCY_FACTOR_TOLERANCE = 1e-12

/**
 * Mana by which a side's cover may fall short of its profit and still pass:
 * float residue, which the RELATIVE tolerance above stops absorbing once the
 * profit it is measured against is tiny or zero. Cover an ulp below zero with
 * no profit reads as -Infinity; cover an ulp of a 100-mana pool short of a
 * 5e-6 profit reads as 1 - 3e-9.
 *
 * Scaled to the book the way poolAfterDebit scales pool dust, under the same
 * 1e-6 cap: 1e-12 of the largest pool, reserve or profit. That is rounding at
 * the book's OWN scale. Dust from an operand that has already left the book
 * can be far larger (a 50,000 profit paid from a 50,001 pool leaves 7e-12 on
 * a book whose largest number is 1), so debitPool absorbs it in the
 * transition that makes it, and it never reaches this check.
 */
export const getPerpSolvencyDust = (state: PerpState, price: number) => {
  const scale = Math.max(
    1,
    Math.abs(state.pool.L),
    Math.abs(state.pool.S),
    calculateSideReserve('long', state, price),
    calculateSideReserve('short', state, price),
    calculateSideProfit('long', state, price),
    calculateSideProfit('short', state, price)
  )
  // A book whose magnitudes are not even finite forgives nothing.
  if (!Number.isFinite(scale)) return 0
  return Math.min(1e-6, PERP_SOLVENCY_FACTOR_TOLERANCE * scale)
}

/**
 * What one side's pool owes: that side's own refundable reserve, plus the
 * other side's profit, which it pays.
 */
const calculatePoolObligations = (
  side: PerpDirection,
  state: PerpState,
  price: number
) =>
  calculateSideReserve(side, state, price) +
  calculateSideProfit(side === 'long' ? 'short' : 'long', state, price)

/**
 * Debits `side`'s pool, landing it on what it owes when the debit would leave
 * it dust-short. Returns the pool and what the debited leg actually pays.
 *
 * ADL lands a side's factor a few ulps under 1 about a quarter of the time,
 * and a debit far larger than the pool it leaves turns ulps of the operand
 * into a shortfall that dwarfs the book that remains. Paying a winner its
 * whole profit leaves the opposing pool ulps under the reserve it still
 * holds; a factor-zero settlement does the same to its own pool. Tolerating
 * that does not work: nothing left in the book can size it, the later debit
 * that drains the pool is far smaller than the one that made it, and funding
 * scales a receiving pool and its positions by the same 1 + g, so a gap below
 * a reserve grows with the pool until it is no longer dust.
 *
 * So the transition that makes the gap absorbs it while the payment is still
 * known: the pool is assigned exactly what it owes and the leg pays what
 * actually left the pool, never more than `debit`. Like the cross-side
 * transfer, that keeps escrow within an ulp of the leg. The gap may be at
 * most what the solvency check could already have passed on `prior` (its
 * dust, plus the relative tolerance on the profit this pool pays), plus that
 * dust again for this transition's own rounding. Anything larger is a real
 * deficit, debited as is for assertPerpStateSolvent to refuse.
 */
const debitPool = (
  side: PerpDirection,
  before: number,
  debit: number,
  /** The book with this transition's positions; its pools are not read. */
  next: PerpState,
  prior: PerpState,
  price: number
) => {
  const after = poolAfterDebit(before, debit)
  const obligations = calculatePoolObligations(side, next, price)
  const gap = obligations - after
  // Finite or nothing: a profit that overflows makes both the gap and the
  // budget Infinity, and reconciling that would pay out the whole pool.
  const budget = () => {
    const allowed =
      2 * getPerpSolvencyDust(prior, price) +
      PERP_SOLVENCY_FACTOR_TOLERANCE *
        calculateSideProfit(side === 'long' ? 'short' : 'long', prior, price)
    return Number.isFinite(allowed) ? allowed : 0
  }
  if (
    !Number.isFinite(after) ||
    !Number.isFinite(obligations) ||
    !(gap > 0) ||
    !(obligations <= before) ||
    !(gap <= budget())
  )
    return { pool: after, paid: debit }
  return { pool: obligations, paid: Math.min(debit, before - obligations) }
}

/**
 * Whether `side`'s profit is covered: its cover reaches (1 - tolerance) of
 * that profit, less getPerpSolvencyDust. The single solvency decision, shared
 * by the assert below and the engine's open check, so a book the assert lets
 * through cannot then refuse every open on that side until the next tick.
 */
export const isPerpSideSolvent = (
  side: PerpDirection,
  state: PerpState,
  price: number,
  tolerance = PERP_SOLVENCY_FACTOR_TOLERANCE
) =>
  calculateAvailableCover(side, state, price) +
    getPerpSolvencyDust(state, price) >=
  (1 - tolerance) * calculateSideProfit(side, state, price)

const assertFiniteNumber = (label: string, value: number) => {
  if (!Number.isFinite(value)) throw new Error(`${label} must be finite`)
}

/**
 * Row-level sanity for one stored position. Extracted from
 * assertPerpStateNumbers (which still calls it, so the two can never drift)
 * because callers that touch a SINGLE row need the same rules before they act
 * on it — notably the engine, which must reject a corrupt row BEFORE closing
 * it or pricing a fee against it. Both operations read entryPrice through
 * getUnrealizedEquity, which silently returns 0 for a non-positive entry
 * price: a corrupt row would otherwise mark as flat and pay out its full
 * cost basis no matter where the oracle actually is.
 */
export const assertPerpPositionNumbers = (
  position: PerpPosition,
  label = 'position'
) => {
  assertFiniteNumber(`${label} size`, position.size)
  assertFiniteNumber(`${label} cost basis`, position.costBasis)
  assertFiniteNumber(`${label} original cost basis`, position.originalCostBasis)
  const takerFeeCostBasis = position.takerFeeCostBasis ?? 0
  assertFiniteNumber(`${label} taker fee cost basis`, takerFeeCostBasis)
  assertFiniteNumber(`${label} entry price`, position.entryPrice)
  assertFiniteNumber(`${label} leverage`, position.leverage)
  assertFiniteNumber(`${label} liquidation price`, position.liquidationPrice)
  assertFiniteNumber(`${label} opened time`, position.openedTime)
  assertFiniteNumber(`${label} updated time`, position.updatedTime)

  if (
    position.size < 0 ||
    position.costBasis < 0 ||
    position.originalCostBasis < 0 ||
    takerFeeCostBasis < 0
  )
    throw new Error(`${label} amounts must be non-negative`)
  if (position.entryPrice <= 0)
    throw new Error(`${label} entry price must be positive`)

  if (position.size === 0) {
    if (position.costBasis !== 0 || position.leverage !== 0)
      throw new Error(`${label} has margin without active exposure`)
  } else if (position.costBasis <= 0 || position.leverage <= 0) {
    throw new Error(`${label} active exposure must have positive margin`)
  }
}

/**
 * Structural / numeric sanity for a whole state: finite non-negative pools, a
 * positive price, and every row passing assertPerpPositionNumbers.
 *
 * Exported separately from assertPerpStateSolvent because the two answer
 * different questions and belong at different points in a transition.
 * SOLVENCY is a property the risk transitions are allowed to REPAIR —
 * processLiquidations and applyADL exist precisely to bring an insolvent book
 * back to factor 1, so asserting it on their input would fail closed on the
 * exact states they are there to fix. STRUCTURE is not repairable and must
 * hold going IN: a malformed row that reaches processLiquidations/applyADL
 * can be zeroed or removed by them, after which the post-transition assert
 * inspects a state the corrupt row has already left and passes.
 */
export const assertPerpStateNumbers = (state: PerpState, price: number) => {
  assertFiniteNumber('oracle price', price)
  if (price <= 0) throw new Error('oracle price must be positive')

  const { L, S } = state.pool
  assertFiniteNumber('long pool', L)
  assertFiniteNumber('short pool', S)
  if (L < 0 || S < 0) throw new Error('perp pools must be non-negative')
  assertFiniteNumber('total pool', L + S)

  state.positions.forEach((position, index) =>
    assertPerpPositionNumbers(position, `position ${index}`)
  )
}

/**
 * Fail closed before a PERP state is persisted or used for payouts.
 *
 * isPerpSideSolvent decides; the factor only words the error. Positive
 * Infinity is the valid no-profit case. Negative Infinity means the opposing
 * pool cannot even reserve the other side's current position values, by more
 * than float dust.
 */
export const assertPerpStateSolvent = (
  state: PerpState,
  price: number,
  tolerance = PERP_SOLVENCY_FACTOR_TOLERANCE
) => {
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance >= 1)
    throw new Error('solvency tolerance must be finite and in [0, 1)')

  assertPerpStateNumbers(state, price)

  for (const side of ['long', 'short'] as const) {
    if (isPerpSideSolvent(side, state, price, tolerance)) continue
    const factor = solvencyFactor(side, state, price)
    if (!Number.isFinite(factor))
      throw new Error(`${side} solvency factor must be finite or +Infinity`)
    throw new Error(
      `${side} solvency factor ${factor} is below ${1 - tolerance}`
    )
  }
}

/**
 * Immediate funding-safety containment.
 *
 * Funding can increase a receiving side's existing mark-to-market profit.
 * Re-run ADL at the unchanged oracle price, then validate the corrected state
 * before the caller builds any persistence queries.
 *
 * A factor-zero ADL explicitly settles the position's retained cost basis
 * from its own pool. Callers must mirror each returned settlement with the
 * corresponding user payout before persisting the reduced pool.
 */
export const applyFundingWithSolvency = (
  state: PerpState,
  fundingRate: number,
  price: number
) => {
  assertFiniteNumber('funding rate', fundingRate)
  if (Math.abs(fundingRate) >= 1)
    throw new Error('absolute funding rate must be below 1')
  // Funding must not silently repair and misattribute an insolvency left by
  // an earlier oracle transition. Its input is expected to be the fully
  // liquidated/ADL-corrected state from the immediately preceding tick.
  assertPerpStateSolvent(state, price)

  const funded = applyFunding(state, fundingRate)
  assertPerpStateNumbers(funded, price)

  const corrected = applyADL(funded, price)

  if (
    !Number.isFinite(corrected.adlFactorLong) ||
    !Number.isFinite(corrected.adlFactorShort)
  )
    throw new Error('funding ADL factors must be finite')

  assertPerpStateSolvent(corrected.state, price)
  return { ...corrected, fundedState: funded }
}

export const applyNotionalFundingWithSolvency = (
  state: PerpState,
  fundingRate: number,
  price: number
) => {
  assertFiniteNumber('funding rate', fundingRate)
  if (Math.abs(fundingRate) >= 1)
    throw new Error('absolute funding rate must be below 1')
  assertPerpStateSolvent(state, price)
  const funded = applyNotionalFunding(state, fundingRate, price)
  // Fixed units preserve unrealized profit. A strict ADL pass here would
  // settle positions over rounding dust already accepted by both checks.
  assertPerpStateSolvent(funded.state, price)
  return {
    ...funded,
    fundedState: funded.state,
    adlFactorLong: 1,
    adlFactorShort: 1,
    crossSideTransfer: 0,
    settled: [],
  }
}
