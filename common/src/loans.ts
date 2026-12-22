import {
  countBy,
  groupBy,
  keyBy,
  orderBy,
  partition,
  range,
  sum,
  sumBy,
} from 'lodash'
import { PortfolioMetrics } from './portfolio-metrics'
import { ContractMetric } from './contract-metric'
import { Answer } from './answer'
import { Contract, ContractToken, isMultiCpmm } from './contract'
import { filterDefined } from './util/array'
import {
  addDecimals,
  alignDecimals,
  Decimal,
  multiplyDecimals,
  subtractDecimals,
  toDecimal,
} from './util/decimal'
import { EPSILON, floatingLesserEqual } from './util/math'
import { pacificStartOfDayMs } from './streak-snapshot'

export type LoanTrackingRow = {
  id?: number
  user_id: string
  contract_id: string
  answer_id: string | null
  loan_day_integral: number
  last_loan_update_time: number
}

export const MAX_LOAN_NET_WORTH_PERCENT = 1.0 // 100% max total for all loans (free + margin)
export const DAILY_LOAN_NET_WORTH_PERCENT = 0.1 // 10% max per day for general loans
export const MAX_MARKET_LOAN_NET_WORTH_PERCENT = 0.05 // 5% of net worth per market
export const LOAN_DAILY_INTEREST_RATE = 0.0003 // 0.03% per day (margin loans only)
export const FREE_LOAN_POSITION_PERCENT = 0.01 // 1% of position value for daily free loan
export const MS_PER_DAY = 24 * 60 * 60 * 1000
export const MIN_TRADERS_FOR_MARKET_LOAN = 10
export const MIN_AGE_HOURS_FOR_MARKET_LOAN = 24

// Pacific timezone offset handling for daily free loan reset
export const PACIFIC_TIMEZONE = 'America/Los_Angeles'

/**
 * The instant the Pacific day containing `date` began (00:00 PT), the daily
 * loan reset. Uses the streak day boundary, which reads the UTC offset at
 * midnight itself. The previous version read it at noon UTC, after the 2am
 * clock change on both DST days: on the fall-back day it returned 01:00 PDT,
 * an hour in the future during the first hour of the day (daily limit and
 * free-loan claim not enforced), and on the spring-forward day 23:00 PST the
 * evening before (that hour's loans counted twice).
 */
export const getMidnightPacific = (date: Date = new Date()): Date =>
  new Date(pacificStartOfDayMs(date))

/**
 * Check if user can claim daily free loan (hasn't claimed since midnight PT today).
 */
export const canClaimDailyFreeLoan = (
  lastClaimTime: Date | null | undefined,
  now: Date = new Date()
): boolean => {
  if (!lastClaimTime) return true
  const midnightPT = getMidnightPacific(now)
  return new Date(lastClaimTime) < midnightPT
}

/**
 * Calculate free loan available for a single position.
 * Free loan = min(X% of payout value, cost basis/invested amount)
 * Rate is tier-based: Free/Plus=1%, Pro=2%, Premium=3%
 */
export const calculatePositionFreeLoan = (
  positionPayout: number,
  invested: number,
  freeLoanRate: number = FREE_LOAN_POSITION_PERCENT
): number => {
  if (positionPayout <= 0 || invested <= 0) return 0
  return Math.min(positionPayout * freeLoanRate, invested)
}

/**
 * Calculate total free loan available across all eligible positions.
 */
export const calculateTotalFreeLoanAvailable = (
  metrics: Array<{ payout: number; invested: number }>,
  freeLoanRate: number = FREE_LOAN_POSITION_PERCENT
): number => {
  return sumBy(metrics, (m) =>
    calculatePositionFreeLoan(m.payout, m.invested, freeLoanRate)
  )
}

export type MarketLoanEligibility = {
  eligible: boolean
  reason?: string
}

/**
 * Check if a market is eligible for new loans.
 * Criteria:
 * - Market must be listed (visibility = 'public')
 * - Market must be ranked (isRanked != false)
 * - Market must have > 10 traders
 * - Market must have existed for 24+ hours
 */
export const isMarketEligibleForLoan = (market: {
  visibility: string
  isRanked?: boolean
  uniqueBettorCount: number
  createdTime: number
}): MarketLoanEligibility => {
  const now = Date.now()
  const ageHours = (now - market.createdTime) / (1000 * 60 * 60)

  if (market.visibility !== 'public') {
    return { eligible: false, reason: 'Market must be listed (public)' }
  }

  if (market.isRanked === false) {
    return { eligible: false, reason: 'Market must be ranked' }
  }

  if (market.uniqueBettorCount <= MIN_TRADERS_FOR_MARKET_LOAN) {
    return {
      eligible: false,
      reason: `Market must have more than ${MIN_TRADERS_FOR_MARKET_LOAN} traders`,
    }
  }

  if (ageHours < MIN_AGE_HOURS_FOR_MARKET_LOAN) {
    return {
      eligible: false,
      reason: `Market must be at least ${MIN_AGE_HOURS_FOR_MARKET_LOAN} hours old`,
    }
  }

  return { eligible: true }
}

export const overLeveraged = (loanTotal: number, investmentValue: number) =>
  loanTotal / investmentValue >= 8

/**
 * Calculate equity (portfolio value minus outstanding loans).
 * Equity represents the user's true ownership stake in positions and is used for loan limit calculations.
 * This breaks the feedback loop where borrowing more would increase borrowing capacity.
 * Note: Balance is not included since loans are taken against positions, not balance.
 */
export const calculateEquity = (
  portfolioValue: number,
  loanTotal: number
): number => {
  return Math.max(0, portfolioValue - loanTotal)
}

/**
 * Metrics that count as collateral for loan limits. Perp positions are
 * excluded: they are internally leveraged, can be liquidated to zero before
 * any loan is recovered, and never carry loans themselves — so counting their
 * oracle-marked value in equity would let users re-leverage perp exposure
 * into borrowing capacity against unrelated positions.
 */
export const filterLoanEquityMetrics = <M extends { contractId: string }>(
  metrics: M[],
  contractsById: Record<string, Pick<Contract, 'mechanism'> | undefined>
): M[] => {
  return metrics.filter(
    (m) => contractsById[m.contractId]?.mechanism !== 'perp'
  )
}

/**
 * The metrics with every negative free or margin loan counted as zero, for
 * adding up equity and debt against the loan limits. Some rows hold a negative
 * loan by mistake. Netted in, it raises equity and hides as much of the debt
 * on other positions, so the user could borrow past their limits. NaN stays
 * NaN, which refuses the loan.
 *
 * getMarginLoanPositions takes the metrics as they are: it leaves such a
 * position out.
 */
export const withoutNegativeLoans = <
  M extends Pick<ContractMetric, 'loan' | 'marginLoan'>
>(
  metrics: M[]
): M[] =>
  metrics.map((m) => ({
    ...m,
    loan: Math.max(0, m.loan ?? 0),
    marginLoan: Math.max(0, m.marginLoan ?? 0),
  }))

/**
 * The position value that `filterLoanEquityMetrics` removes from the equity
 * base, for the given token. Purely informational: the loan endpoints return
 * it so the UI can explain why the portfolio value it shows is lower than the
 * one shown everywhere else on the site.
 */
export const sumExcludedPerpEquity = (
  metrics: { contractId: string; payout?: number }[],
  contractsById: Record<
    string,
    Pick<Contract, 'mechanism' | 'token'> | undefined
  >,
  token: ContractToken = 'MANA'
): number => {
  const total = sumBy(metrics, (m) => {
    const contract = contractsById[m.contractId]
    if (contract?.mechanism !== 'perp' || contract.token !== token) return 0
    const payout = m.payout ?? 0
    return Number.isFinite(payout) ? payout : 0
  })
  return Math.max(0, total)
}

/**
 * Whether a user's bonusEligibility state permits taking loans (daily free
 * loans, and margin loans subject to their subscription entitlements).
 *
 * Loans are borrowed against the user's own positions rather than granted, so
 * never-verified users (bonusEligibility undefined) can take them — the same
 * accounts hasFullBonusAccess admits, but kept as its own predicate so this
 * module needs no User import and borrowing can diverge from bonuses later.
 *
 * Both explicit deny states stay denied, because bonusEligibility is overloaded
 * and they are the field's only load-bearing authorization signals:
 *
 *   'requires_verification' — admin/system flag for suspected alts and accounts
 *       under manual review; frozen pending that review.
 *   'ineligible' — superBanUserCore writes it alongside permanent bans, and
 *       older rows came from failed/expired iDenfy sessions (the callback no
 *       longer touches bonusEligibility on denial, so a flagged account can't
 *       launder its hold by letting a session expire). Allowing it would
 *       restore borrowing to superbanned users.
 *
 * This predicate is necessary but not sufficient: bonusEligibility is not a ban
 * record, so callers must ALSO check user_bans independently (see
 * claim-free-loan). Don't let this function grow into the ban check.
 *
 * Takes just the one field it reads, so this module needs no User import.
 */
export const canTakeLoans = (user: {
  bonusEligibility?: string | undefined
}): boolean =>
  user.bonusEligibility !== 'requires_verification' &&
  user.bonusEligibility !== 'ineligible'

export const isUserEligibleForLoan = (portfolio: PortfolioMetrics) => {
  const { investmentValue, loanTotal } = portfolio
  return investmentValue > 0 && !overLeveraged(loanTotal ?? 0, investmentValue)
}

export type GeneralLoanHeadroom = {
  maxLoan: number
  dailyLimit: number
  // What's left under each limit.
  availableTotal: number
  availableToday: number
}

/**
 * The room left under the total and daily general loan limits. Both
 * get-next-loan-amount (which shows it) and request-loan (which checks it)
 * use this, so a figure the UI shows passes the check when sent back.
 * Using equity instead of net worth prevents the feedback loop.
 */
export const getGeneralLoanHeadroom = (
  equity: number,
  maxLoanPercent: number,
  currentLoan: number,
  todayLoans: number
): GeneralLoanHeadroom => {
  const maxLoan = calculateMaxGeneralLoanAmount(equity, maxLoanPercent)
  const dailyLimit = calculateDailyLoanLimit(equity)
  return {
    maxLoan,
    dailyLimit,
    availableTotal: Math.max(0, maxLoan - currentLoan),
    availableToday: Math.max(0, dailyLimit - todayLoans),
  }
}

/**
 * Sizes a general loan request against the live headroom.
 *
 * Without clampToLimit the loan is `amount`, or fails. With it, the loan is
 * cut to the headroom instead of failing, as long as that leaves at least M$1
 * (or `amount`, if less). The loan modal's max is a snapshot: equity moves
 * with every price change, so by the time a max request lands the live limit
 * is often a fraction lower. Either way distributeMarginLoan then drops
 * anything finer than a millionth of a mana.
 *
 * availableRoom, when given, is the room under each eligible position's
 * loan-to-value cap (getMarginLoanCapacity) and bounds the loan like the
 * other two. The loan never exceeds it, even within the float tolerance:
 * distributeMarginLoan stops there, so more would be paid but not recorded.
 */
export const sizeGeneralLoan = (
  amount: number,
  clampToLimit: boolean,
  headroom: Pick<GeneralLoanHeadroom, 'availableTotal' | 'availableToday'> & {
    availableRoom?: number
  }
): { loanAmount: number } | { exceeded: 'total' | 'daily' | 'room' } => {
  const { availableTotal, availableToday, availableRoom } = headroom
  // An infinite request must not clamp down to the max as if it were one.
  if (!Number.isFinite(amount)) return { exceeded: 'total' }
  const exceeds = (available: number) =>
    !Number.isFinite(available) ||
    available <= 0 ||
    (clampToLimit
      ? available < Math.min(amount, 1)
      : !floatingLesserEqual(amount, available))

  if (exceeds(availableTotal)) return { exceeded: 'total' }
  if (exceeds(availableToday)) return { exceeded: 'daily' }
  if (availableRoom !== undefined && exceeds(availableRoom)) {
    return { exceeded: 'room' }
  }
  const loanAmount = clampToLimit
    ? Math.min(amount, availableTotal, availableToday)
    : amount
  return {
    loanAmount:
      availableRoom === undefined
        ? loanAmount
        : Math.min(loanAmount, availableRoom),
  }
}

/**
 * Check if user is eligible for a loan on a specific market based on equity.
 * Using equity ensures per-market limits don't inflate with outstanding loans.
 */
export const isUserEligibleForMarketLoan = (
  currentMarketLoan: number,
  requestedAmount: number,
  equity: number
): boolean => {
  const maxLoan = calculateMarketLoanMax(equity)
  return currentMarketLoan + requestedAmount <= maxLoan
}

export type LoanWithInterest = {
  contractId: string
  answerId: string | null
  principal: number
  interest: number
  total: number
  lastUpdateTime: number
}

/**
 * Calculate margin loan with accrued interest.
 * Only margin loans (marginLoan field) accrue interest.
 * Free loans (loan field) are interest-free forever.
 */
export const calculateLoanWithInterest = (
  metric: ContractMetric,
  tracking: LoanTrackingRow | undefined,
  now: number = Date.now()
): LoanWithInterest => {
  // Only margin loans accrue interest
  const principal = metric.marginLoan ?? 0
  if (principal === 0) {
    return {
      contractId: metric.contractId,
      answerId: metric.answerId,
      principal: 0,
      interest: 0,
      total: 0,
      lastUpdateTime: now,
    }
  }

  if (!tracking) {
    // Margin loan without tracking - treat as no interest yet
    return {
      contractId: metric.contractId,
      answerId: metric.answerId,
      principal,
      interest: 0,
      total: principal,
      lastUpdateTime: now,
    }
  }

  const daysSinceLastUpdate =
    (now - tracking.last_loan_update_time) / MS_PER_DAY
  const finalIntegral =
    tracking.loan_day_integral + principal * daysSinceLastUpdate
  const interest = finalIntegral * LOAN_DAILY_INTEREST_RATE

  return {
    contractId: metric.contractId,
    answerId: metric.answerId,
    principal,
    interest,
    total: principal + interest,
    lastUpdateTime: tracking.last_loan_update_time,
  }
}

/**
 * Get total loan amount (free + margin) for a metric.
 */
export const getTotalLoan = (metric: ContractMetric): number => {
  return (metric.loan ?? 0) + (metric.marginLoan ?? 0)
}

export type RepaymentDistribution = {
  contractId: string
  answerId: string | null
  amountRepaid: number
  principalRepaid: number
  interestRepaid: number
}

/**
 * Calculate the maximum general loan amount based on equity.
 * Using equity (net worth minus loans) instead of net worth prevents
 * the compounding loop where borrowing increases borrowing capacity.
 */
export const calculateMaxGeneralLoanAmount = (
  equity: number,
  maxLoanPercent: number = MAX_LOAN_NET_WORTH_PERCENT
): number => {
  return equity * maxLoanPercent
}

/**
 * Calculate the daily loan limit based on equity.
 * Using equity ensures borrowing doesn't inflate the daily limit.
 */
export const calculateDailyLoanLimit = (equity: number): number => {
  return equity * DAILY_LOAN_NET_WORTH_PERCENT
}

/**
 * Calculate the maximum loan per market based on equity.
 * Using equity prevents per-market limits from growing with outstanding loans.
 */
export const calculateMarketLoanMax = (equity: number): number => {
  return equity * MAX_MARKET_LOAN_NET_WORTH_PERCENT
}

export type LoanDistribution = {
  contractId: string
  answerId: string | null
  loanAmount: number
}

/**
 * The most a position may owe (free + margin loan), as a share of its current
 * value, for it to take more margin loan.
 *
 * A user at their tier's total limit owes maxLoanPercent × equity, which is
 * maxLoanPercent / (1 + maxLoanPercent) of their portfolio's value. Capping
 * each position at that same ratio (100% → 50%, 200% → 67%, 300% → 75%) puts
 * the cap where the tier's leverage already says it is, and keeps it under
 * 100%: right after a margin loan, selling a position that took some of it
 * at its current value repays its loan with room to spare for slippage.
 * Later price moves can still push a position's loan past its value.
 */
export const getMaxPositionLoanToValue = (maxLoanPercent: number): number =>
  Number.isFinite(maxLoanPercent) && maxLoanPercent > 0
    ? maxLoanPercent / (1 + maxLoanPercent)
    : 0

/**
 * What is owed on a position (free and margin loans together) and an answer's
 * probability, as the decimals the database holds. Those can have more digits
 * than a number keeps, and billions of shares multiply what is lost. Shares and
 * a binary market's probability are JSON that only our code writes, from
 * numbers, so reading them as numbers loses nothing.
 */
export type ExactDebt = { exactDebt?: string }
export type ExactProb = { exactProb?: string }

/**
 * Whether a new loan on a position would be collected when its market
 * resolves: once, and from the borrower. Broken rows in the database could
 * lose it, charge it twice or keep the market from resolving, and a bounty
 * never collects any, so no loan goes on those.
 */
export type Collectable = { collectable?: boolean }

/** Whether a position's shares are numbers. A side it doesn't hold is none. */
export const hasValidShares = ({
  totalShares,
}: Pick<ContractMetric, 'totalShares'>): boolean =>
  !!totalShares &&
  [totalShares.YES ?? 0, totalShares.NO ?? 0].every(Number.isFinite)

/**
 * Contracts keyed by id, with each multiple choice contract's answers
 * replaced by `answers`: the unresolved answers read from the answers table
 * for the positions being valued. The copy denormalized onto the contract
 * can lag a trade or a resolution, so it isn't used even as a fallback: an
 * answer the live read didn't return (say it resolved between reads, or has no
 * valid probability) is worth nothing to equity or as collateral.
 */
export const keyContractsWithLiveAnswers = <C extends Contract>(
  contracts: C[],
  answers: (Answer & ExactProb)[]
): Record<string, C> => {
  const answersByContractId = groupBy(answers, (a) => a.contractId)
  return keyBy(
    contracts.map((contract) =>
      isMultiCpmm(contract)
        ? { ...contract, answers: answersByContractId[contract.id] ?? [] }
        : contract
    ),
    (c) => c.id
  )
}

/**
 * The probability to value a position at: its answer's, or its market's.
 * Undefined if it can't be valued, which makes it worth nothing. What is owed
 * on it still counts.
 *
 * Its answer may be gone or resolved, or its market may not have a probability
 * (a bounty). A broken row may have one that isn't from 0 to 1, or shares that
 * aren't numbers. Any of those could make the whole portfolio's value wrong.
 */
export const getPositionProb = (
  metric: Pick<ContractMetric, 'answerId' | 'totalShares'>,
  contract: Contract | undefined
): ({ prob: number } & ExactProb) | undefined => {
  if (!contract || !hasValidShares(metric)) return undefined

  const priced: ({ prob: number } & ExactProb) | undefined = isMultiCpmm(
    contract
  )
    ? contract.answers?.find(
        (a) => a.id === metric.answerId && !a.resolution && !a.resolutionTime
      )
    : contract.mechanism === 'cpmm-1'
    ? { prob: contract.prob }
    : undefined
  if (!priced) return undefined

  const { prob } = priced
  return Number.isFinite(prob) && prob >= 0 && prob <= 1 ? priced : undefined
}

export type MarginLoanPosition = {
  contractId: string
  answerId: string | null
  // What the position is worth as collateral (getCollateralValue).
  value: Decimal
  // What the position already owes, free and margin loans together.
  owed: Decimal
}

/**
 * What a position's sale is sure to bring in at the current probability.
 * A sale of one outcome repays the loan × the share of that outcome sold
 * (sell-shares' calculateSellResult), so a position holding both YES and NO
 * is only as good as its smaller side. Trades redeem YES/NO pairs, so this is
 * almost always just the payout. Holdings too small to sell don't count.
 *
 * Some old positions hold one side and owe shares of the other. Those count
 * against what they hold, as they do in the payout, however few they are.
 */
const getCollateralValue = (
  totalShares: { [outcome: string]: number },
  prob: Decimal
): Decimal => {
  const sides = [
    { shares: totalShares.YES ?? 0, price: prob },
    {
      shares: totalShares.NO ?? 0,
      price: subtractDecimals(toDecimal(1), prob),
    },
  ].filter(({ shares }) => shares < 0 || shares > EPSILON)
  const [held, owed] = partition(sides, (s) => s.shares > 0).map((side) =>
    side.map((s) => multiplyDecimals(toDecimal(s.shares), s.price))
  )
  const [first = toDecimal(0), second = first] = held
  const smaller = subtractDecimals(first, second).digits > 0 ? second : first
  return owed.reduce(addDecimals, smaller)
}

/**
 * The positions a new margin loan can go on, valued at the current
 * probability: unresolved, ranked, listed MANA markets (and answers) with
 * enough traders and age (isMarketEligibleForLoan). Perps never take loans.
 * Positions are per answer on multiple choice markets, because a sale repays
 * only the sold answer's loan. Pass contracts through
 * keyContractsWithLiveAnswers so answers are valued at their live probability.
 *
 * A position whose free or margin loan is negative or not finite is left
 * out: incrementLoanFieldsQuery floors each column at zero separately, so
 * netting a bad value against the other would record less debt than paid. A
 * position that a loan couldn't be collected from is left out too.
 */
export const getMarginLoanPositions = (
  metrics: (ContractMetric & ExactDebt & Collectable)[],
  contractsById: Record<string, Contract | undefined>
): MarginLoanPosition[] =>
  filterDefined(
    metrics.map((m) => {
      if (m.collectable === false) return undefined

      const contract = contractsById[m.contractId]
      if (!contract || contract.isResolved || contract.token !== 'MANA') {
        return undefined
      }
      if (
        !isMarketEligibleForLoan({
          visibility: contract.visibility,
          isRanked: contract.isRanked,
          uniqueBettorCount: contract.uniqueBettorCount ?? 0,
          createdTime: contract.createdTime,
        }).eligible
      ) {
        return undefined
      }

      const freeLoan = m.loan ?? 0
      const marginLoan = m.marginLoan ?? 0
      if (
        !Number.isFinite(freeLoan) ||
        !Number.isFinite(marginLoan) ||
        freeLoan < 0 ||
        marginLoan < 0
      ) {
        return undefined
      }

      const priced = getPositionProb(m, contract)
      if (!priced) return undefined

      return {
        contractId: m.contractId,
        answerId: m.answerId,
        value: getCollateralValue(
          m.totalShares,
          toDecimal(priced.exactProb ?? priced.prob)
        ),
        owed: m.exactDebt
          ? toDecimal(m.exactDebt)
          : addDecimals(toDecimal(freeLoan), toDecimal(marginLoan)),
      }
    })
  )

// Margin loans are made in whole millionths of a mana. The database adds loans
// up as decimals, so parts in whole units add up to exactly what is paid out.
// Parts with a double's full precision can miss it by a rounding.
const LOAN_UNITS_PER_MANA = 1_000_000

// One loan is at most a hundred million. Past a few billion, a double can't
// hold millionths.
const MAX_LOAN = 100_000_000

// The whole units in a requested amount, rounded down: rounded, then one less
// if that went over. (1.005 × 1,000,000 is a bit less than 1,005,000.)
const toLoanUnits = (amount: number) => {
  const units = Math.round(amount * LOAN_UNITS_PER_MANA)
  return units / LOAN_UNITS_PER_MANA > amount ? units - 1 : units
}

const sumUnits = (units: bigint[]) =>
  units.reduce((total, n) => total + n, BigInt(0))

/**
 * How many more loan units each position with room can take before it owes
 * maxLoanPercent / (1 + maxLoanPercent) of its value. They add up to the room
 * the positions have together, to the nearest unit.
 *
 * Any less could hide the last M$1 from a whole-mana slider, so this is worked
 * out in decimals: 75% of M$1.40 is 1.0499999999999998 in doubles. And rounding
 * each position down by itself would lose it too. Three positions with room for
 * a third of a mana each would add up to 0.999999. So the units lost that way
 * go back to the positions with the largest fractions, one each. That can take
 * a position over its cap, by less than a unit, and then it has no room left.
 *
 * A position listed more than once gets none: the loan increments for one key
 * are merged into one row, so counting its room twice could push that row past
 * its cap.
 */
const getRoomUnits = (
  positions: MarginLoanPosition[],
  maxLoanPercent: number
) => {
  if (!Number.isFinite(maxLoanPercent) || maxLoanPercent <= 0) return []

  const key = (p: MarginLoanPosition) => `${p.contractId}-${p.answerId ?? ''}`
  const counts = countBy(positions, key)
  // Two thirds of a value may never end as a decimal. Three times that does,
  // so the rooms and the unit are both times 1 + maxLoanPercent.
  const percent = toDecimal(maxLoanPercent)
  const factor = addDecimals(toDecimal(1), percent)
  const withRoom = positions
    .filter((p) => counts[key(p)] === 1)
    .map((position) => ({
      position,
      room: subtractDecimals(
        multiplyDecimals(position.value, percent),
        multiplyDecimals(position.owed, factor)
      ),
    }))
    .filter(({ room }) => room.digits > 0)
  const [unit, ...rooms] = alignDecimals([
    multiplyDecimals(toDecimal(1 / LOAN_UNITS_PER_MANA), factor),
    ...withRoom.map(({ room }) => room),
  ])

  const units = rooms.map((room) => room / unit)
  const total = (sumUnits(rooms) + unit / BigInt(2)) / unit
  const lost = Number(total - sumUnits(units))
  const roundedUp = new Set(
    orderBy(range(rooms.length), (i) => rooms[i] % unit, 'desc').slice(0, lost)
  )
  return withRoom.map(({ position }, i) => ({
    position,
    units: roundedUp.has(i) ? units[i] + BigInt(1) : units[i],
  }))
}

/** The most margin loan the positions can take, summed over their room. */
export const getMarginLoanCapacity = (
  positions: MarginLoanPosition[],
  maxLoanPercent: number
): number => {
  const units = getRoomUnits(positions, maxLoanPercent).map((p) => p.units)
  return Math.min(MAX_LOAN, Number(sumUnits(units)) / LOAN_UNITS_PER_MANA)
}

/**
 * Spreads a margin loan over the positions in proportion to their room, so
 * every position uses up the same share of its room and none takes more than
 * it has. Positions already at their cap take nothing.
 *
 * The parts add up to the loan amount, cut to a whole millionth of a mana and
 * to the positions' capacity. Pay out what they add up to (exactDecimalSum),
 * so that all of it is owed.
 */
export const distributeMarginLoan = (
  loanAmount: number,
  positions: MarginLoanPosition[],
  maxLoanPercent: number
): LoanDistribution[] => {
  if (!Number.isFinite(loanAmount) || loanAmount <= 0) return []

  const withRoom = getRoomUnits(positions, maxLoanPercent).filter(
    (p) => p.units > 0
  )
  const capacity = sumUnits(withRoom.map((p) => p.units))
  const total = Math.min(
    toLoanUnits(loanAmount),
    Number(capacity),
    MAX_LOAN * LOAN_UNITS_PER_MANA
  )
  if (!(total > 0)) return []

  // Rounding each share down leaves less than a unit per position over, which
  // the first ones take, one each. They have the room: unless the loan fills
  // every position (and nothing is left over), each share is at least a unit
  // under its position's room.
  const shares = withRoom.map((p) =>
    Number((p.units * BigInt(total)) / capacity)
  )
  const leftOver = total - sum(shares)
  return withRoom
    .map(({ position }, i) => ({
      contractId: position.contractId,
      answerId: position.answerId,
      loanAmount: (shares[i] + (i < leftOver ? 1 : 0)) / LOAN_UNITS_PER_MANA,
    }))
    .filter((d) => d.loanAmount > 0)
}

export const distributeRepaymentProportionally = (
  repaymentAmount: number,
  loans: LoanWithInterest[]
): RepaymentDistribution[] => {
  // Filter to loans with positive total
  const activeLoans = loans.filter((loan) => loan.total > 0)

  if (activeLoans.length === 0) {
    return []
  }

  // Calculate total loan amount
  const totalLoan = sumBy(activeLoans, (loan) => loan.total)

  if (totalLoan <= 0) {
    return []
  }

  // Distribute proportionally
  const distributions: RepaymentDistribution[] = []
  for (const loan of activeLoans) {
    const proportion = loan.total / totalLoan
    const amountToRepay = repaymentAmount * proportion
    const principalRatio = loan.principal / loan.total
    const interestRatio = loan.interest / loan.total

    distributions.push({
      contractId: loan.contractId,
      answerId: loan.answerId,
      amountRepaid: amountToRepay,
      principalRepaid: amountToRepay * principalRatio,
      interestRepaid: amountToRepay * interestRatio,
    })
  }

  return distributions
}
