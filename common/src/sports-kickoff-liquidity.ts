import { Answer, answerP } from './answer'
import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmMulti2SumToOneMaxPayout,
  getCpmmMulti2SumToOneWorstPayout,
  getCpmmProbability,
  MultiPools,
} from './calculate-cpmm'
import { calculateCpmmMultiArbitrageBet } from './calculate-cpmm-arbitrage'
import { Contract, CPMMMultiContract } from './contract'
import { noFees } from './fees'
import { LiquidityProvision } from './liquidity-provision'
import { getJointPending, getLiquidityPoolsValue } from './liquidity-units'
import {
  getLiquidityWithdrawalPlan,
  LiquidityWithdrawalPlan,
  LiquidityWithdrawalRefusal,
  LiquidityWithdrawalRequest,
  LiquidityWithdrawalState,
  LiquidityWithdrawalSwitches,
} from './liquidity-withdrawal'
import { exactDecimalSum, exactSum } from './util/math'

// Kickoff liquidity for @ManifoldSports game markets: the rules of the
// sports-kickoff-liquidity job (backend/shared/src/sports-kickoff-liquidity.ts,
// backend/scheduler/src/jobs/sports-kickoff-liquidity.ts). Pure: no clock,
// no database.
//
// A game market opens with a Ṁ2,000 ante when its line is good and the job's
// switches allow it (live mode, both liquidity code switches on, the funding
// account above its reserve). Two minutes before the kickoff fixed when the
// market was seeded, the job withdraws all pending liquidity (each
// provider's own back to them) and the pools down to a worst-case payout of
// Ṁ1,000, split by LP shares. Every amount comes from the withdrawal's own
// plan (getLiquidityWithdrawalPlan); nothing here works out pools or LP
// shares itself.

// ─── Parameters ──────────────────────────────────────────────────────────────

// The ante on a good line, and so the most the house can ever be credited
// back from one market.
export const KICKOFF_BUDGET = 2000
// What the withdrawal leaves the pools paying in the worst outcome.
export const TARGET_WORST_CASE = 1000
// A line quoted by fewer bookmakers than this is thin: the market opens at
// today's Ṁ1,000.
export const MIN_BOOKS = 3
// The withdrawal is due this long before the seeded kickoff.
export const WITHDRAW_LEAD_MS = 2 * 60 * 1000
// A withdrawal of less than this moves nothing: the action is retained.
export const MIN_WITHDRAWAL = 50
// A withdrawal not landed this long after kickoff is an incident.
export const LATE_ALERT_MS = 5 * 60 * 1000
// No Ṁ2,000 ante may leave @ManifoldSports below this.
export const ANTE_RESERVE = 100_000
// A capped withdrawal is flagged when it leaves the house more than this in
// the market, or pays the house this much less than it asked for.
export const ATTENTION_HOUSE_NET = 1500
export const ATTENTION_HOUSE_SHORTFALL = 500
// Per run: funded withdrawals, and dry-run hypothetical antes (only while
// this much of the run's budget is left).
export const MAX_WITHDRAWALS_PER_RUN = 50
export const MAX_DRY_RUN_ANTES_PER_RUN = 10
export const RUN_BUDGET_MS = 45 * 1000
export const DRY_RUN_ANTE_MIN_REMAINING_MS = 15 * 1000
// A failing hypothetical ante waits 1, 2, 4, 8, then 15 minutes.
export const ANTE_BACKOFF_MS = [1, 2, 4, 8, 15].map((m) => m * 60 * 1000)
// The provider is asked about a funded game every 5 minutes from 30 minutes
// before its kickoff until its withdrawal.
export const PROVIDER_CHECK_WINDOW_MS = 30 * 60 * 1000
export const PROVIDER_CHECK_INTERVAL_MS = 5 * 60 * 1000
// Whether a sport's next check is due: the job runs once a minute, so a
// check counts as five minutes on once it is within half a run of it (a
// run's own timing would otherwise push every check to the sixth minute).
export const isProviderCheckDue = (
  lastChecked: number | undefined,
  now: number
) =>
  lastChecked === undefined ||
  now - lastChecked >= PROVIDER_CHECK_INTERVAL_MS - 30 * 1000
// A provider start time earlier than the seeded one by more than this
// counts as moved earlier.
export const PROVIDER_EARLIER_SLACK_MS = 60 * 1000
// Held withdrawals, incidents and unreadable switches repeat their ERROR at
// most this often.
export const KICKOFF_ERROR_REPEAT_MS = 60 * 60 * 1000
// Every price after a hypothetical bet: the carried market is moved to the
// real one's prices to within this.
const CARRIED_PRICE_TOLERANCE = 1e-7
// What the price impact in a result is measured with.
const PRICE_IMPACT_BET = 100

// ─── Modes and switches ─────────────────────────────────────────────────────

export type KickoffMode = 'off' | 'dry-run' | 'drain' | 'live'
export const KICKOFF_MODES: KickoffMode[] = ['off', 'dry-run', 'drain', 'live']
const MODE_RANK: Record<KickoffMode, number> = {
  off: 0,
  'dry-run': 1,
  drain: 2,
  live: 3,
}
export const isKickoffMode = (x: unknown): x is KickoffMode =>
  typeof x === 'string' && (KICKOFF_MODES as string[]).includes(x)
export const lowestKickoffMode = (...modes: KickoffMode[]): KickoffMode =>
  modes.reduce((a, b) => (MODE_RANK[b] < MODE_RANK[a] ? b : a), 'live')

// The code's cap: going live on prod takes a reviewed change here and a
// scheduler deploy. A local-only build (LOCAL_ONLY, which can't reach
// production) runs live for the local pilot.
export const KICKOFF_LIQUIDITY_MAX_MODE: Record<'DEV' | 'PROD', KickoffMode> = {
  DEV: 'live',
  PROD: 'dry-run',
}
export const getKickoffMaxMode = (env: string, localOnly: boolean) =>
  localOnly
    ? 'live'
    : env === 'DEV'
    ? KICKOFF_LIQUIDITY_MAX_MODE.DEV
    : KICKOFF_LIQUIDITY_MAX_MODE.PROD

// A row of the admin switch (sports_kickoff_liquidity_modes).
export type KickoffModeRow = {
  target: string
  mode: KickoffMode
  liveFrom?: number
  liveUntil?: number
}
export const KICKOFF_GLOBAL_TARGET = 'global'
export const kickoffCompetitionTarget = (competitionId: string) =>
  `competition:${competitionId}`
export const kickoffGameTarget = (contractId: string) => `game:${contractId}`
export const isKickoffModeTarget = (target: string) =>
  target === KICKOFF_GLOBAL_TARGET ||
  /^competition:[a-z0-9-]{1,100}$/.test(target) ||
  /^game:[A-Za-z0-9]{1,40}$/.test(target)

// A row's mode for a kickoff: 'live' holds only inside [liveFrom, liveUntil)
// where those are set, and reads as 'dry-run' outside.
const rowModeAt = (row: KickoffModeRow, kickoffTime: number): KickoffMode => {
  if (row.mode !== 'live') return row.mode
  if (row.liveFrom !== undefined && !(kickoffTime >= row.liveFrom))
    return 'dry-run'
  if (row.liveUntil !== undefined && !(kickoffTime < row.liveUntil))
    return 'dry-run'
  return 'live'
}

// A game's mode: the lowest of the code's cap and its rows. A missing global
// or competition row is 'off', as is a game with no competition; a game row
// only ever lowers it.
export function getKickoffGameMode(args: {
  cap: KickoffMode
  rows: KickoffModeRow[]
  competitionId: string | undefined
  contractId?: string
  kickoffTime: number
}): KickoffMode {
  const { cap, rows, competitionId, contractId, kickoffTime } = args
  const byTarget = new Map(rows.map((r) => [r.target, r]))
  const global = byTarget.get(KICKOFF_GLOBAL_TARGET)
  const competition = competitionId
    ? byTarget.get(kickoffCompetitionTarget(competitionId))
    : undefined
  const game = contractId
    ? byTarget.get(kickoffGameTarget(contractId))
    : undefined
  return lowestKickoffMode(
    cap,
    global ? rowModeAt(global, kickoffTime) : 'off',
    competition ? rowModeAt(competition, kickoffTime) : 'off',
    ...(game ? [rowModeAt(game, kickoffTime)] : [])
  )
}

// The two liquidity code switches of a build, by name, that are off.
export const getKickoffSwitchesOff = (
  switches: LiquidityWithdrawalSwitches
) => [
  ...(switches.lpUnitsEnabled ? [] : ['LP_UNITS_ENABLED']),
  ...(switches.linkedPoolWithdrawalEnabled
    ? []
    : ['LINKED_MULTI_POOL_WITHDRAWAL_ENABLED']),
]
const bothOn = (switches: LiquidityWithdrawalSwitches) =>
  switches.lpUnitsEnabled && switches.linkedPoolWithdrawalEnabled

// What each mode lets run. Funded withdrawals run in every mode but 'off',
// and only with both code switches on (otherwise they are held); a Ṁ2,000
// ante needs 'live' and both switches; hypothetical antes need 'dry-run';
// dry-run withdrawals of funded dry-run games run in every mode but 'off'.
export const kickoffLiveWithdrawalHeldBy = (
  mode: KickoffMode,
  switches: LiquidityWithdrawalSwitches
): string | undefined =>
  mode === 'off'
    ? 'the admin switch is off'
    : !bothOn(switches)
    ? `${getKickoffSwitchesOff(switches).join(' and ')} off in this build`
    : undefined
export const kickoffFundingAllowed = (
  mode: KickoffMode,
  switches: LiquidityWithdrawalSwitches
) => mode === 'live' && bothOn(switches)
export const kickoffHypotheticalAnteAllowed = (mode: KickoffMode) =>
  mode === 'dry-run'
export const kickoffDryRunWithdrawalAllowed = (mode: KickoffMode) =>
  mode !== 'off'

// ─── The ante at creation ────────────────────────────────────────────────────

export const isGoodLine = (bookCount: number | undefined) =>
  typeof bookCount === 'number' &&
  Number.isFinite(bookCount) &&
  bookCount >= MIN_BOOKS

// Whether a game market opens at Ṁ2,000, before the reserve, which creation
// checks under the funding account's row lock (kickoffAnteKeepsReserve).
export function chooseKickoffAnte(args: {
  mode: KickoffMode
  bookCount: number | undefined
  switches: LiquidityWithdrawalSwitches
}): { fund: boolean; reason: string } {
  const { mode, bookCount, switches } = args
  if (mode !== 'live') return { fund: false, reason: `mode is ${mode}` }
  if (!bothOn(switches))
    return {
      fund: false,
      reason: `${getKickoffSwitchesOff(switches).join(' and ')} off`,
    }
  if (!isGoodLine(bookCount))
    return {
      fund: false,
      reason: `thin line (${bookCount ?? 'no'} books, under ${MIN_BOOKS})`,
    }
  return { fund: true, reason: `good line (${bookCount} books)` }
}

export const kickoffAnteKeepsReserve = (
  balance: number,
  ante = KICKOFF_BUDGET,
  reserve = ANTE_RESERVE
) => Number.isFinite(balance) && balance - ante >= reserve

// ─── Actions, keys and schedules ─────────────────────────────────────────────

export type KickoffAction = 'ante' | 'withdraw'
export type KickoffActionState =
  | 'planned'
  | 'failed'
  | 'done'
  | 'retained'
  | 'skipped'
  | 'needs_attention'
export const RUNNABLE_KICKOFF_STATES: KickoffActionState[] = [
  'planned',
  'failed',
]
// The live plan (real mana) and the dry-run plan (a carried market).
export type KickoffPlanKind = 'live' | 'dry-run'

// Written on every provision and txn a live action makes.
export const kickoffActionKey = (
  kind: KickoffPlanKind,
  contractId: string,
  action: KickoffAction,
  cycle: number,
  seq: number
) =>
  `${
    kind === 'live' ? 'kickoff' : 'dry-run'
  }:${contractId}:${action}:${cycle}:${seq}`

export type KickoffScheduleMarket = {
  // The kickoff the market stores now, and its close.
  kickoffTime: number
  closeTime: number
}
export type KickoffSchedule = { dueTime: number; giveUpTime: number }

// The schedule a new row gets: a withdrawal due two minutes before the
// kickoff the market stores (the seeded one: the planner sees a market
// within a minute of its creation) and given up at close; a hypothetical
// ante due now and given up at the withdrawal's due time.
export function initialKickoffSchedule(
  action: KickoffAction,
  market: KickoffScheduleMarket,
  now: number
): KickoffSchedule {
  const withdrawalDue = market.kickoffTime - WITHDRAW_LEAD_MS
  return action === 'withdraw'
    ? { dueTime: withdrawalDue, giveUpTime: market.closeTime }
    : { dueTime: now, giveUpTime: withdrawalDue }
}

// One schedule function for the planner and the executor, for every row
// that can still run. Times only ever move earlier: a kickoff moved later
// changes nothing (decisions 4 and 5); one moved earlier brings the
// withdrawal (and a hypothetical ante's give-up time) forward; an emergency
// trigger makes a withdrawal due at its observed time, whatever kickoff the
// market still stores.
export function scheduleFor(
  action: KickoffAction,
  row: KickoffSchedule & { emergencyObservedTime?: number },
  market: KickoffScheduleMarket,
  // For an ante: its withdrawal's due time now.
  withdrawalDueTime?: number
): KickoffSchedule {
  const fresh = initialKickoffSchedule(action, market, row.dueTime)
  if (action === 'withdraw') {
    const due = Math.min(
      row.dueTime,
      fresh.dueTime,
      row.emergencyObservedTime ?? Infinity
    )
    return {
      dueTime: due,
      giveUpTime: Math.min(row.giveUpTime, fresh.giveUpTime),
    }
  }
  return {
    dueTime: row.dueTime,
    giveUpTime: Math.min(
      row.giveUpTime,
      fresh.giveUpTime,
      withdrawalDueTime ?? Infinity
    ),
  }
}
export const sameKickoffSchedule = (a: KickoffSchedule, b: KickoffSchedule) =>
  a.dueTime === b.dueTime && a.giveUpTime === b.giveUpTime

export const isKickoffActionDue = (
  row: KickoffSchedule & { nextAttemptTime?: number },
  now: number
) =>
  row.dueTime <= now &&
  now < row.giveUpTime &&
  (row.nextAttemptTime === undefined || row.nextAttemptTime <= now)

// When a failing hypothetical ante may try again; withdrawals don't back off.
export const getAnteBackoffMs = (attempts: number) =>
  ANTE_BACKOFF_MS[
    Math.min(ANTE_BACKOFF_MS.length - 1, Math.max(0, Math.floor(attempts) - 1))
  ]

// A withdrawal not landed by kickoff + LATE_ALERT_MS is an incident.
export const isKickoffIncident = (kickoffTime: number, now: number) =>
  now >= kickoffTime + LATE_ALERT_MS

// ─── Which work a run does first ─────────────────────────────────────────────

export type KickoffDueWork = {
  kind: KickoffPlanKind
  id: number
  action: KickoffAction
  dueTime: number
}

// Funded withdrawals first, most overdue first, up to the limit; then
// dry-run withdrawals; then hypothetical antes, up to their limit. Antes run
// only while enough of the run is left (the caller checks the clock before
// each one: kickoffAnteMayStart).
export function orderKickoffWork(due: KickoffDueWork[]): KickoffDueWork[] {
  const by = (kind: KickoffPlanKind, action: KickoffAction) =>
    due
      .filter((w) => w.kind === kind && w.action === action)
      .sort((a, b) => a.dueTime - b.dueTime || a.id - b.id)
  return [
    ...by('live', 'withdraw').slice(0, MAX_WITHDRAWALS_PER_RUN),
    ...by('dry-run', 'withdraw').slice(0, MAX_WITHDRAWALS_PER_RUN),
    ...by('dry-run', 'ante').slice(0, MAX_DRY_RUN_ANTES_PER_RUN),
  ]
}
export const kickoffAnteMayStart = (runStartedAt: number, now: number) =>
  RUN_BUDGET_MS - (now - runStartedAt) >= DRY_RUN_ANTE_MIN_REMAINING_MS

// ─── Funding ─────────────────────────────────────────────────────────────────

// A market is funded when the ledger shows the house's ante at the budget.
export const isKickoffFunded = (
  liquidities: LiquidityProvision[],
  houseId: string
) =>
  liquidities.some(
    (l) =>
      l.userId === houseId &&
      l.isAnte === true &&
      Number.isFinite(l.amount) &&
      l.amount >= KICKOFF_BUDGET
  )

// The house's net in the market: what it has put in less what it has had
// back, as the rows keep it.
export const getProviderNet = (
  liquidities: LiquidityProvision[],
  userId: string
) =>
  exactDecimalSum(
    liquidities.filter((l) => l.userId === userId).map((l) => l.amount)
  )

// ─── The withdrawal ──────────────────────────────────────────────────────────

export const KICKOFF_INTENT: LiquidityWithdrawalRequest = {
  allPendingThenPoolsDownTo: TARGET_WORST_CASE,
}

// Why a market that is due can't be withdrawn from, final: the action is
// skipped. Codes of the plan's refusals that won't change on a retry.
const SKIP_REFUSALS: Partial<
  Record<LiquidityWithdrawalRefusal['code'], string>
> = {
  resolved: 'resolved',
  deleted: 'deleted',
  'resolved-answer': 'resolved',
  'unsupported-market': 'not linked cpmm-multi-2',
}
const ATTENTION_REFUSALS: LiquidityWithdrawalRefusal['code'][] = [
  'settlement',
  'not-permitted',
  'no-liquidity',
  'invalid-pending',
  'no-value',
]

export type KickoffPoolsSummary = {
  [answerId: string]: {
    poolYes: number
    poolNo: number
    p: number
    prob: number
  }
}

// What the job records of a market's state, before and after: its pools,
// the worst and best payouts, the value left at prices now and the price
// after a Ṁ100 bet each way on every answer.
export type KickoffMarketReading = {
  pools: KickoffPoolsSummary
  worstCase: number
  maxPayout: number
  valueLeft: number
  priceImpact: { answerId: string; prob: number; yes: number; no: number }[]
}

export type KickoffCappedBy = {
  userId: string
  due: number
  paid: number
  excess: number
  unitsKept: number
}

export type KickoffEvaluation = {
  wanted: number
  mostWithdrawable: number
  minWithdrawal: number
  totalPending: number
  worstCase: number
  valueLeft: number
  binds: { check: string; userId?: string }[]
  switchesOff: string[]
  request: LiquidityWithdrawalRequest
}

export type KickoffRetainedResult = KickoffEvaluation & {
  reason: 'at target' | 'nothing removable'
  pendingLeft: number
  before: KickoffMarketReading
  refusal?: { code: string; message: string }
}

export type KickoffWithdrawalResult = {
  amount: number
  pendingTaken: number
  poolAmount: number
  planned: number
  pendingLeft: number
  wanted: number
  mostWithdrawable: number
  minWithdrawal: number
  capped: boolean
  reason?: string
  shortfall: number
  houseShortfall: number
  cappedBy: KickoffCappedBy[]
  credits: { [userId: string]: number }
  ownPending: { [userId: string]: number }
  burns: { [userId: string]: number }
  burnFraction: { [userId: string]: number }
  houseCredit: number
  houseNetBefore: number
  houseNetLeft: number
  pendingRows: {
    id: string
    userId: string
    answerId?: string
    before: number
    after: number
    returned: number
  }[]
  provisionIds: string[]
  txnIds: string[]
  poolsBefore: KickoffPoolsSummary
  poolsAfter: KickoffPoolsSummary
  worstCase: { before: number; after: number }
  maxPayout: { before: number; after: number }
  valueLeft: number
  houseValueLeft: number
  priceImpact: KickoffMarketReading['priceImpact']
  attention: boolean
  switchesOff: string[]
  request: LiquidityWithdrawalRequest
  incident?: boolean
  secondsLate?: number
}

export type KickoffWithdrawalDecision =
  // The market can't be withdrawn from, for good: skip the action.
  | { kind: 'skip'; reason: string; refusal: LiquidityWithdrawalRefusal }
  // A refusal that a person has to look at.
  | { kind: 'attention'; reason: string; refusal: LiquidityWithdrawalRefusal }
  // A refusal that may pass on the next attempt (with the most it names).
  | { kind: 'error'; refusal: LiquidityWithdrawalRefusal }
  // Less than MIN_WITHDRAWAL to move: nothing moves, the evaluation is kept.
  | { kind: 'retained'; result: KickoffRetainedResult }
  // A circuit breaker tripped on the plan: nothing moves.
  | {
      kind: 'breach'
      breaches: string[]
      plan: LiquidityWithdrawalPlan
      evaluation: KickoffEvaluation
    }
  // Withdraw as `request`, which the core is to give `plan` for.
  | {
      kind: 'withdraw'
      request: LiquidityWithdrawalRequest
      plan: LiquidityWithdrawalPlan
      evaluation: KickoffEvaluation
    }

const linkedPools = (contract: Contract): MultiPools | undefined => {
  if (!('answers' in contract)) return undefined
  const answers = (contract as CPMMMultiContract).answers
  return Object.fromEntries(
    answers.map((a) => [
      a.id,
      { pool: { YES: a.poolYes, NO: a.poolNo }, p: answerP(a) },
    ])
  )
}

const summarizePools = (pools: MultiPools): KickoffPoolsSummary =>
  Object.fromEntries(
    Object.entries(pools).map(([id, { pool, p }]) => [
      id,
      {
        poolYes: pool.YES,
        poolNo: pool.NO,
        p,
        prob: getCpmmProbability(pool, p),
      },
    ])
  )

// The price of each answer after a bet of `amount` each way, through the
// trading code.
export function getKickoffPriceImpact(
  pools: MultiPools,
  amount = PRICE_IMPACT_BET
): KickoffMarketReading['priceImpact'] {
  const answers = toAnswers(pools)
  return answers.map((answer) => {
    const after = (outcome: 'YES' | 'NO') => {
      const moved = applyBet(answers, answer.id, outcome, amount, undefined)
      return moved.find((a) => a.id === answer.id)?.prob ?? NaN
    }
    return {
      answerId: answer.id,
      prob: answer.prob,
      yes: after('YES'),
      no: after('NO'),
    }
  })
}

export function readKickoffMarket(
  pools: MultiPools,
  jointPending = 0
): KickoffMarketReading {
  return {
    pools: summarizePools(pools),
    worstCase: getCpmmMulti2SumToOneWorstPayout(pools),
    maxPayout: getCpmmMulti2SumToOneMaxPayout(pools),
    valueLeft: getLiquidityPoolsValue(
      { kind: 'linked', answers: pools },
      jointPending
    ),
    priceImpact: getKickoffPriceImpact(pools),
  }
}

// The house's credit stays within the budget and its net; the pools keep at
// least min(P, target) plus what the caps left in them, to the cent; the
// credits are what left the buckets and pools, each positive and within its
// provider's net; and no row returns more pending than it held.
export function checkKickoffCircuitBreakers(
  plan: LiquidityWithdrawalPlan,
  args: { liquidities: LiquidityProvision[]; houseId: string; target?: number }
): string[] {
  const { liquidities, houseId } = args
  const target = args.target ?? TARGET_WORST_CASE
  const breaches: string[] = []
  const house = plan.providers.find((p) => p.userId === houseId)
  const houseCredit = house?.credit ?? 0
  const houseNet = getProviderNet(liquidities, houseId)
  if (!(houseCredit <= KICKOFF_BUDGET + 1e-9))
    breaches.push(
      `house credit ${houseCredit} is over the budget of ${KICKOFF_BUDGET}`
    )
  if (!(houseCredit <= houseNet + 1e-9))
    breaches.push(`house credit ${houseCredit} is over its net of ${houseNet}`)

  const { before, after } = plan.worstCasePayout
  const floor = Math.min(before, target) + plan.heldBack.inPools
  if (!(after >= floor - 0.01))
    breaches.push(
      `the pools are left paying ${after} in the worst case, under ${floor}`
    )

  const credits = exactSum(plan.providers.map((p) => p.credit))
  const left = exactSum([plan.pendingTaken, plan.poolAmount])
  if (!(Math.abs(credits - left) <= 0.001))
    breaches.push(`credits of ${credits} against ${left} out of the market`)
  for (const p of plan.providers) {
    if (!(Number.isFinite(p.credit) && p.credit > 0))
      breaches.push(`credit of ${p.credit} to ${p.userId}`)
    const net = getProviderNet(liquidities, p.userId)
    if (!(p.credit <= net + 1e-9))
      breaches.push(
        `credit of ${p.credit} to ${p.userId} is over their net of ${net}`
      )
  }
  for (const r of plan.pendingRows)
    if (!(r.returned <= r.before + 1e-9 && r.after >= 0))
      breaches.push(`row ${r.id} returns ${r.returned} of ${r.before} pending`)
  return breaches
}

const evaluationOf = (
  args: {
    wanted: number
    mostWithdrawable: number
    totalPending: number
    worstCase: number
    valueLeft: number
    binds: { check: string; userId?: string }[]
    request: LiquidityWithdrawalRequest
  },
  switchesOff: string[]
): KickoffEvaluation => ({
  ...args,
  minWithdrawal: MIN_WITHDRAWAL,
  switchesOff,
})

// Works out the kickoff withdrawal from the market as read under its locks:
// the withdrawal's own plan for all pending and the pools down to the
// target (or, retrying a refusal, the amount it named), then the job's own
// rules on top: less than MIN_WITHDRAWAL wanted or withdrawable moves
// nothing, and a plan that trips a circuit breaker is never carried out.
export function evaluateKickoffWithdrawal(args: {
  state: LiquidityWithdrawalState
  // The switches the plan runs with: the build's for a live withdrawal,
  // both on for a dry run.
  switches: LiquidityWithdrawalSwitches
  // The build's, recorded on the result.
  buildSwitches: LiquidityWithdrawalSwitches
  request?: LiquidityWithdrawalRequest
  // What the intent wanted, when retrying a refusal's named amount.
  wanted?: number
}): KickoffWithdrawalDecision {
  const { state, switches } = args
  const request = args.request ?? KICKOFF_INTENT
  const switchesOff = getKickoffSwitchesOff(args.buildSwitches)
  const plan = getLiquidityWithdrawalPlan(state, request, switches)
  const pools = linkedPools(state.contract)

  if (!plan.ok) {
    const skip = SKIP_REFUSALS[plan.code]
    if (skip) return { kind: 'skip', reason: skip, refusal: plan }
    if (plan.code === 'nothing-to-withdraw' && plan.snapshot && pools) {
      const wanted = args.wanted ?? plan.amountAsked ?? 0
      const before = readKickoffMarket(
        pools,
        getJointPending(plan.snapshot.buckets)
      )
      return {
        kind: 'retained',
        result: {
          ...evaluationOf(
            {
              wanted,
              mostWithdrawable: plan.mostWithdrawable ?? 0,
              totalPending: plan.snapshot.totalPending,
              worstCase: plan.snapshot.worstCasePayout,
              valueLeft: before.valueLeft,
              binds: plan.binds ?? [],
              request,
            },
            switchesOff
          ),
          reason: wanted < MIN_WITHDRAWAL ? 'at target' : 'nothing removable',
          pendingLeft: plan.snapshot.totalPending,
          before,
          refusal: { code: plan.code, message: plan.message },
        },
      }
    }
    if (ATTENTION_REFUSALS.includes(plan.code))
      return { kind: 'attention', reason: plan.code, refusal: plan }
    return { kind: 'error', refusal: plan }
  }

  const wanted = args.wanted ?? plan.amountAsked
  const evaluation = evaluationOf(
    {
      wanted,
      mostWithdrawable: plan.mostWithdrawable,
      totalPending: plan.snapshot.totalPending,
      worstCase: plan.snapshot.worstCasePayout,
      valueLeft: plan.snapshot.poolValue,
      binds: plan.binds,
      request,
    },
    switchesOff
  )
  const retained = (reason: KickoffRetainedResult['reason']) => ({
    kind: 'retained' as const,
    result: {
      ...evaluation,
      reason,
      pendingLeft: plan.snapshot.totalPending,
      before: pools
        ? readKickoffMarket(pools, getJointPending(plan.snapshot.buckets))
        : emptyReading(),
    },
  })
  if (wanted < MIN_WITHDRAWAL) return retained('at target')
  if (plan.mostWithdrawable < MIN_WITHDRAWAL || plan.amountPlanned <= 0)
    return retained('nothing removable')

  const breaches = checkKickoffCircuitBreakers(plan, {
    liquidities: state.liquidities,
    houseId: state.userId,
  })
  if (breaches.length > 0) return { kind: 'breach', breaches, plan, evaluation }
  return { kind: 'withdraw', request, plan, evaluation }
}

const emptyReading = (): KickoffMarketReading => ({
  pools: {},
  worstCase: NaN,
  maxPayout: NaN,
  valueLeft: NaN,
  priceImpact: [],
})

// The pools a plan leaves (the market's own where it doesn't change them).
export const getKickoffPoolsAfter = (
  plan: LiquidityWithdrawalPlan,
  before: MultiPools
): MultiPools =>
  plan.after.answers
    ? Object.fromEntries(
        plan.after.answers.map((a) => [
          a.id,
          { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
        ])
      )
    : before

// The complete result of a withdrawal, from its plan and what the core
// wrote. Every figure is the plan's or the ledger's; the only sums here are
// of what the plan already split (credits, held-back excesses), and the
// house's shares of the shortfall and of the value left, by the LP shares
// the plan says it held.
export function buildKickoffWithdrawalResult(args: {
  plan: LiquidityWithdrawalPlan
  evaluation: KickoffEvaluation
  poolsBefore: MultiPools
  liquidities: LiquidityProvision[]
  houseId: string
  written: { userId: string; provisionId: string; txnId: string }[]
  kickoffTime: number
  finishedTime: number
}): KickoffWithdrawalResult {
  const { plan, evaluation, poolsBefore, liquidities, houseId } = args
  const credits: KickoffWithdrawalResult['credits'] = {}
  const ownPending: KickoffWithdrawalResult['ownPending'] = {}
  const burns: KickoffWithdrawalResult['burns'] = {}
  const burnFraction: KickoffWithdrawalResult['burnFraction'] = {}
  for (const p of plan.providers) {
    credits[p.userId] = p.credit
    ownPending[p.userId] = p.ownPending
    burns[p.userId] = p.sharesBurned
    burnFraction[p.userId] =
      p.sharesBefore > 0 ? p.sharesBurned / p.sharesBefore : 0
  }
  const houseCredit = credits[houseId] ?? 0
  const houseNetBefore = getProviderNet(liquidities, houseId)
  const houseNetLeft = exactDecimalSum([houseNetBefore, -houseCredit])

  // A cap on the withdrawal: a limit of the pools (the floor, the band, a
  // price, the share-shift or settlement check), or the house's own net.
  const caps = plan.binds.filter(
    (b) => b.check !== 'net' || b.userId === houseId
  )
  const capped = caps.length > 0
  const shortfall = Math.max(
    0,
    exactSum([evaluation.wanted, -plan.amountBeforeCaps])
  )
  const houseHeld = plan.heldBack.providers.find((p) => p.userId === houseId)
  const houseShares =
    plan.providers.find((p) => p.userId === houseId)?.sharesBefore ??
    houseHeld?.sharesBefore ??
    0
  const houseWeight =
    plan.snapshot.shares > 0 ? houseShares / plan.snapshot.shares : 0
  const houseShortfall = exactSum([
    shortfall * houseWeight,
    houseHeld?.excess ?? 0,
  ])

  const poolsAfter = getKickoffPoolsAfter(plan, poolsBefore)
  const jointLeft = exactSum(
    plan.buckets.map((b) => Math.max(0, exactSum([b.joint, -b.jointTaken])))
  )
  const after = readKickoffMarket(poolsAfter, jointLeft)
  // The LP shares everyone holds once the withdrawal is written.
  const sharesAfter = exactSum([
    plan.snapshot.shares,
    ...plan.providers.map((p) => -p.sharesBurned),
  ])
  const houseSharesAfter = exactSum([
    houseShares,
    -(plan.providers.find((p) => p.userId === houseId)?.sharesBurned ?? 0),
  ])
  const houseValueLeft =
    sharesAfter > 0 ? (after.valueLeft * houseSharesAfter) / sharesAfter : 0
  const pendingLeft = exactSum(plan.buckets.map((b) => b.after))
  const late = args.finishedTime - args.kickoffTime

  return {
    amount: plan.amountPlanned,
    pendingTaken: plan.pendingTaken,
    poolAmount: plan.poolAmount,
    planned: plan.amountBeforeCaps,
    pendingLeft,
    wanted: evaluation.wanted,
    mostWithdrawable: plan.mostWithdrawable,
    minWithdrawal: MIN_WITHDRAWAL,
    capped,
    ...(capped
      ? {
          reason: caps
            .map((c) => (c.check === 'net' ? 'house net' : c.check))
            .join(', '),
        }
      : {}),
    shortfall,
    houseShortfall,
    cappedBy: plan.heldBack.providers.map((p) => ({
      userId: p.userId,
      due: p.entitled,
      paid: p.paid,
      excess: p.excess,
      unitsKept: p.sharesKept,
    })),
    credits,
    ownPending,
    burns,
    burnFraction,
    houseCredit,
    houseNetBefore,
    houseNetLeft,
    pendingRows: plan.pendingRows,
    provisionIds: args.written.map((w) => w.provisionId),
    txnIds: args.written.map((w) => w.txnId),
    poolsBefore: summarizePools(poolsBefore),
    poolsAfter: after.pools,
    worstCase: {
      before: plan.worstCasePayout.before,
      after: plan.worstCasePayout.after,
    },
    maxPayout: {
      before: getCpmmMulti2SumToOneMaxPayout(poolsBefore),
      after: after.maxPayout,
    },
    valueLeft: after.valueLeft,
    houseValueLeft,
    priceImpact: after.priceImpact,
    attention:
      capped &&
      (houseNetLeft > ATTENTION_HOUSE_NET ||
        houseShortfall > ATTENTION_HOUSE_SHORTFALL),
    switchesOff: evaluation.switchesOff,
    request: evaluation.request,
    ...(late > 0 && isKickoffIncident(args.kickoffTime, args.finishedTime)
      ? { incident: true, secondsLate: Math.round(late / 1000) }
      : {}),
  }
}

// Whether what the core wrote is what the plan said: the same credits, the
// same LP shares burned, and the same add rows lowered. Empty when it is.
export function compareKickoffWritten(
  plan: LiquidityWithdrawalPlan,
  written: {
    providers: { userId: string; credit: number; sharesBurned: number }[]
    pendingRows: { id: string; before: number; after: number }[]
  }
): string[] {
  const differences: string[] = []
  const planned = new Map(plan.providers.map((p) => [p.userId, p]))
  const wrote = new Map(written.providers.map((p) => [p.userId, p]))
  for (const id of new Set([...planned.keys(), ...wrote.keys()])) {
    const a = planned.get(id)
    const b = wrote.get(id)
    if (!a || !b) {
      differences.push(
        `${id}: ${a ? 'planned, not written' : 'written, not planned'}`
      )
      continue
    }
    if (a.credit !== b.credit)
      differences.push(`${id}: credit ${b.credit}, planned ${a.credit}`)
    if (a.sharesBurned !== b.sharesBurned)
      differences.push(
        `${id}: burned ${b.sharesBurned}, planned ${a.sharesBurned}`
      )
  }
  const plannedRows = new Map(plan.pendingRows.map((r) => [r.id, r]))
  const wroteRows = new Map(written.pendingRows.map((r) => [r.id, r]))
  for (const id of new Set([...plannedRows.keys(), ...wroteRows.keys()])) {
    const a = plannedRows.get(id)
    const b = wroteRows.get(id)
    if (!a || !b || a.before !== b.before || a.after !== b.after)
      differences.push(`row ${id}: pending lowered differently`)
  }
  return differences
}

// ─── The dry run's carried market ────────────────────────────────────────────

export type KickoffCarriedProvision = {
  id: string
  userId: string
  amount: number
  shares?: number
  isAnte?: boolean
  hypothetical?: boolean
  createdTime: number
}

// What a dry-run game's hypothetical Ṁ2,000 market holds: its pools, the
// house's provisions (the real ante and the hypothetical one, both par rows;
// then the withdrawal's), and the hypothetical cash, the dry run's change to
// @ManifoldSports's balance.
export type KickoffCarriedMarket = {
  openingProbs: { [answerId: string]: number }
  answers: { id: string; poolYes: number; poolNo: number; p: number }[]
  provisions: KickoffCarriedProvision[]
  cash: number
  // Hypothetical bets that moved it to the real market's prices.
  traded: number
}

// The Ṁ2,000 market creation would have opened: pools for the budget at the
// real market's opening line, and the house's real ante with the rest of
// the budget beside it. Nothing pending, so no LP shares are priced.
export function buildKickoffCarriedMarket(args: {
  answerIds: string[]
  openingProbs: number[]
  houseId: string
  realAnte: number
  now: number
}): KickoffCarriedMarket {
  const { answerIds, openingProbs, houseId, realAnte, now } = args
  const hypothetical = exactSum([KICKOFF_BUDGET, -realAnte])
  const pools = cpmmMulti2SumToOneCreationPools(openingProbs, KICKOFF_BUDGET)
  return {
    openingProbs: Object.fromEntries(
      answerIds.map((id, i) => [id, openingProbs[i]])
    ),
    answers: answerIds.map((id, i) => ({
      id,
      poolYes: pools[i].poolYes,
      poolNo: pools[i].poolNo,
      p: pools[i].p,
    })),
    provisions: [
      {
        id: 'ante',
        userId: houseId,
        amount: realAnte,
        isAnte: true,
        createdTime: now,
      },
      {
        id: 'hypothetical-ante',
        userId: houseId,
        amount: hypothetical,
        hypothetical: true,
        createdTime: now,
      },
    ],
    cash: -hypothetical,
    traded: 0,
  }
}

const toAnswers = (pools: MultiPools): Answer[] =>
  Object.entries(pools).map(
    ([id, { pool, p }], index) =>
      ({
        id,
        index,
        contractId: 'carried',
        userId: 'carried',
        text: id,
        createdTime: 0,
        poolYes: pool.YES,
        poolNo: pool.NO,
        p,
        prob: getCpmmProbability(pool, p),
        subsidyPool: 0,
        totalLiquidity: 0,
        volume: 0,
        probChanges: { day: 0, week: 0, month: 0 },
      } as unknown as Answer)
  )

// One order on one answer, through the trading code (no fees, no other
// orders): the answers after it, and what it spent.
const placeBet = (
  answers: Answer[],
  answerId: string,
  outcome: 'YES' | 'NO',
  amount: number,
  limitProb: number | undefined
): { answers: Answer[]; spent: number } => {
  const answer = answers.find((a) => a.id === answerId)
  if (!answer) return { answers, spent: 0 }
  const result = calculateCpmmMultiArbitrageBet(
    answers,
    answer,
    outcome,
    amount,
    limitProb,
    [],
    {},
    noFees
  )
  const states = [result.newBetResult, ...result.otherBetResults]
  return {
    answers: answers.map((a) => {
      const state = states.find((s) => s.answer.id === a.id)?.cpmmState
      if (!state) return a
      return {
        ...a,
        poolYes: state.pool.YES,
        poolNo: state.pool.NO,
        p: state.p,
        prob: getCpmmProbability(state.pool, state.p),
      }
    }),
    spent: exactSum(result.newBetResult.takers.map((t) => t.amount)),
  }
}
const applyBet = (
  answers: Answer[],
  answerId: string,
  outcome: 'YES' | 'NO',
  amount: number,
  limitProb: number | undefined
) => placeBet(answers, answerId, outcome, amount, limitProb).answers

export const carriedPools = (carried: KickoffCarriedMarket): MultiPools =>
  Object.fromEntries(
    carried.answers.map((a) => [
      a.id,
      { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
    ])
  )

// The carried market moved to the real market's prices with the trading
// code, a limit order on each answer in turn until every price is there.
export function moveKickoffCarriedMarket(
  carried: KickoffCarriedMarket,
  targets: { [answerId: string]: number }
): KickoffCarriedMarket {
  let answers = toAnswers(carriedPools(carried))
  let traded = 0
  const BIG = 1e7
  for (let round = 0; round < 40; round++) {
    let worst = 0
    for (const id of Object.keys(targets)) {
      const answer = answers.find((a) => a.id === id)
      const target = targets[id]
      if (!answer || !Number.isFinite(target)) continue
      const off = Math.abs(answer.prob - target)
      worst = Math.max(worst, off)
      if (off < CARRIED_PRICE_TOLERANCE) continue
      const outcome = target > answer.prob ? 'YES' : 'NO'
      const moved = placeBet(answers, id, outcome, BIG, target)
      if (Number.isFinite(moved.spent)) traded += moved.spent
      answers = moved.answers
    }
    if (worst < CARRIED_PRICE_TOLERANCE) break
  }
  return {
    ...carried,
    answers: answers.map((a) => ({
      id: a.id,
      poolYes: a.poolYes,
      poolNo: a.poolNo,
      p: a.p,
    })),
    traded: carried.traded + traded,
  }
}

// The carried market as the withdrawal's plan reads a market: the real
// market with the carried pools, nothing pending, and the carried
// provisions as its rows.
export function getKickoffCarriedState(
  real: Contract,
  carried: KickoffCarriedMarket,
  houseId: string
): LiquidityWithdrawalState {
  const byId = new Map(carried.answers.map((a) => [a.id, a]))
  const multi = real as CPMMMultiContract
  const contract = {
    ...multi,
    subsidyPool: 0,
    answers: multi.answers.map((a) => {
      const c = byId.get(a.id)
      return c
        ? {
            ...a,
            poolYes: c.poolYes,
            poolNo: c.poolNo,
            p: c.p,
            prob: getCpmmProbability({ YES: c.poolYes, NO: c.poolNo }, c.p),
            subsidyPool: 0,
          }
        : a
    }),
  } as unknown as Contract
  return {
    contract,
    liquidities: carried.provisions.map((p) => ({
      id: p.id,
      userId: p.userId,
      contractId: real.id,
      createdTime: p.createdTime,
      amount: p.amount,
      ...(p.shares !== undefined ? { shares: p.shares } : {}),
      ...(p.isAnte ? { isAnte: true } : {}),
    })),
    userId: houseId,
  }
}

// The carried market once a withdrawal's plan is applied to it, as the core
// would write it: its pools, a negative provision for each provider paid,
// and the house's credit into the hypothetical cash.
export function applyKickoffPlanToCarried(
  carried: KickoffCarriedMarket,
  plan: LiquidityWithdrawalPlan,
  houseId: string,
  now: number
): KickoffCarriedMarket {
  const poolsAfter = getKickoffPoolsAfter(plan, carriedPools(carried))
  const house = plan.providers.find((p) => p.userId === houseId)
  return {
    ...carried,
    answers: carried.answers.map((a) => {
      const x = poolsAfter[a.id]
      return x
        ? { id: a.id, poolYes: x.pool.YES, poolNo: x.pool.NO, p: x.p }
        : a
    }),
    provisions: [
      ...carried.provisions,
      ...plan.providers.map((p, i) => ({
        id: `withdrawal-${now}-${i}`,
        userId: p.userId,
        amount: p.row.amount,
        ...(p.row.shares !== undefined ? { shares: p.row.shares } : {}),
        createdTime: now,
      })),
    ],
    cash: exactSum([carried.cash, house?.credit ?? 0]),
  }
}

// What the dry run still has out per market, as the live figure is worked
// out (Q6): the house's net beyond the Ṁ1,000 a market keeps.
export const getKickoffCarriedOutstanding = (
  carried: KickoffCarriedMarket,
  houseId: string
) =>
  Math.max(
    0,
    exactDecimalSum([
      ...carried.provisions
        .filter((p) => p.userId === houseId)
        .map((p) => p.amount),
      -TARGET_WORST_CASE,
    ])
  )

// Whether the dry-run funding ledger accepts a hypothetical ante: the real
// balance plus the hypothetical cash, less the ante, stays at or above the
// reserve.
export const kickoffHypotheticalAnteAccepted = (args: {
  realBalance: number
  hypotheticalCash: number
  amount: number
}) =>
  kickoffAnteKeepsReserve(
    exactSum([args.realBalance, args.hypotheticalCash]),
    args.amount
  )

// ─── The admin view ──────────────────────────────────────────────────────────

// One row of either plan, as /admin/sports shows it.
export type KickoffAdminRow = {
  run: KickoffPlanKind
  id: number
  contractId: string
  question: string
  action: KickoffAction
  seq: number
  state: KickoffActionState
  kickoffTime: number
  dueTime: number
  finishedTime?: number
  emergencyReason?: string
  attempts: number
  lastError?: string
  // From the result: everything that left the market, the house's part,
  // pending returned to other providers, other providers' credits by units.
  amount?: number
  houseCredit?: number
  othersPending?: number
  othersByUnits?: number
  capped?: boolean
  reason?: string
  attention?: boolean
  incident?: boolean
  secondsLate?: number
}

export type KickoffAdminView = {
  modes: (KickoffModeRow & { updatedBy: string; updatedTime: number })[]
  cap: KickoffMode
  // The liquidity code switches of the API's build (the scheduler's are in
  // its heartbeat line).
  switches: LiquidityWithdrawalSwitches
  next24h: KickoffAdminRow[]
  last48h: KickoffAdminRow[]
  needsAttention: KickoffAdminRow[]
  totals: {
    outstanding: number
    withdrawnToday: number
    dryRunWouldWithdraw: number
  }
}

// ─── Logs ────────────────────────────────────────────────────────────────────

export const KICKOFF_LOG_PREFIX = '[sports-kickoff-liquidity]'

export type KickoffRunCounts = {
  planned: number
  due: number
  done: number
  retained: number
  dryRun: number
  skipped: number
  failed: number
  attention: number
  held: number
  incidents: number
}

export const formatKickoffHeartbeat = (args: {
  globalMode: KickoffMode | 'unreadable'
  switches: LiquidityWithdrawalSwitches
  counts: KickoffRunCounts
  outstanding: number
}) => {
  const { counts: c } = args
  const onOff = (x: boolean) => (x ? 'on' : 'off')
  return `${KICKOFF_LOG_PREFIX} run finished: mode=${
    args.globalMode
  } units=${onOff(args.switches.lpUnitsEnabled)} pools=${onOff(
    args.switches.linkedPoolWithdrawalEnabled
  )} planned=${c.planned} due=${c.due} done=${c.done} retained=${
    c.retained
  } dry_run=${c.dryRun} skipped=${c.skipped} failed=${c.failed} attention=${
    c.attention
  } held=${c.held} incidents=${
    c.incidents
  } outstanding=Ṁ${args.outstanding.toFixed(2)}`
}
