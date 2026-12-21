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
// Two kinds of game market take part, each by its own controls:
// - legacy Odds API markets (sportsEventId 'odds:…'), by competition on the
//   kickoff liquidity switch: auto-add opens a market on a good line at the
//   competition's ante (Ṁ2,000 by default) when the job's switches allow it
//   (live mode, both liquidity code switches on, the funding account above
//   its reserve); auto-withdraw, with the amount left at kickoff (Ṁ1,000 by
//   default), whatever ante the market opened at;
// - BALLDONTLIE moneylines (sportsEventId 'bdl:…'), by league in Sports
//   Admin: "Left at kickoff (Ṁ)" beside the league's ante (blank is off).
// Two minutes before the kickoff the withdrawal follows, the job withdraws
// all pending liquidity (each provider's own back to them) and the pools
// down to a worst-case payout of that amount, split by LP shares; a market
// whose pools already pay no more than it keeps them. Every amount comes
// from the withdrawal's own plan (getLiquidityWithdrawalPlan); nothing here
// works out pools or LP shares itself.

// ─── Parameters ──────────────────────────────────────────────────────────────

// The default ante auto-add opens a legacy Odds market at on a good line.
export const KICKOFF_BUDGET = 2000
export const DEFAULT_KICKOFF_ADD_ANTE = KICKOFF_BUDGET
// The most a competition's auto-add ante can be (a typo must not open
// markets with a huge house stake; MAX_SPORTS_BASE_ANTE's bound).
export const MAX_KICKOFF_ADD_ANTE = 10_000
// What auto-withdraw leaves a legacy Odds market's pools paying in the
// worst outcome by default: Ṁ1,000, as a Ṁ2,000 opening comes down to.
export const TARGET_WORST_CASE = 1000
export const DEFAULT_KICKOFF_WITHDRAW_TO = TARGET_WORST_CASE
// The most an amount left at kickoff can be (a PostgreSQL integer).
export const MAX_KICKOFF_WITHDRAW_TO = 2147483647
// A line quoted by fewer bookmakers than this is thin: the market opens at
// today's Ṁ1,000.
export const MIN_BOOKS = 3
// The withdrawal is due this long before the seeded kickoff.
export const WITHDRAW_LEAD_MS = 2 * 60 * 1000
// A withdrawal of less than this moves nothing: the action is retained.
export const MIN_WITHDRAWAL = 50
// The fewest shares a pool side keeps after a kickoff withdrawal. Other
// withdrawals keep MINIMUM_LIQUIDITY (100). At 100 a fight's draw, whose NO
// side opens with about 7-30 shares, stopped every UFC withdrawal; a soccer
// underdog's side stopped three-way games at a fraction of what they asked
// for; and two-answer games kept about Ṁ200, not their target. What the
// pools are left paying (the target) is what bounds the house's loss. One
// share is under what a fight's 2% draw keeps at its Ṁ250 target (about 1.4)
// and far under any other league's thinnest side, and it keeps every side
// out of the sub-share pools where trading's tolerances stop holding (at
// 0.01 shares a side a Ṁ1 bet beside a resting order fails to price).
export const KICKOFF_POOL_FLOOR = 1
// The switches a kickoff withdrawal plans and writes with: the build's,
// with the kickoff floor.
export const withKickoffPoolFloor = (
  switches: LiquidityWithdrawalSwitches
): LiquidityWithdrawalSwitches => ({
  ...switches,
  poolFloor: KICKOFF_POOL_FLOOR,
})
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

// The code's cap. Prod is capped at live: what a game runs in is then up
// to its controls, and a live withdrawal or ante still moves mana only with
// both liquidity code switches on in the build (LP_UNITS_ENABLED and
// LINKED_MULTI_POOL_WITHDRAWAL_ENABLED, both off until their switch-on).
// A local-only build (LOCAL_ONLY, which can't reach production) runs live.
export const KICKOFF_LIQUIDITY_MAX_MODE: Record<'DEV' | 'PROD', KickoffMode> = {
  DEV: 'live',
  PROD: 'live',
}
export const getKickoffMaxMode = (env: string, localOnly: boolean) =>
  localOnly
    ? 'live'
    : env === 'DEV'
    ? KICKOFF_LIQUIDITY_MAX_MODE.DEV
    : KICKOFF_LIQUIDITY_MAX_MODE.PROD

// A row of the admin switch (sports_kickoff_liquidity_modes). A legacy Odds
// competition's row also carries its controls: auto-add (and its ante) and
// auto-withdraw (and the amount left at kickoff), each off unless set.
export type KickoffCompetitionControls = {
  autoAdd: boolean
  addAnte: number
  autoWithdraw: boolean
  withdrawTo: number
}
export type KickoffModeRow = {
  target: string
  mode: KickoffMode
  liveFrom?: number
  liveUntil?: number
} & Partial<KickoffCompetitionControls>
// An amount left at kickoff: whole mana from 0 (as much as the pools allow).
export const isKickoffWithdrawTo = (x: unknown): x is number =>
  typeof x === 'number' &&
  Number.isInteger(x) &&
  x >= 0 &&
  x <= MAX_KICKOFF_WITHDRAW_TO
export const isKickoffAddAnte = (x: unknown): x is number =>
  typeof x === 'number' &&
  Number.isInteger(x) &&
  x >= 1 &&
  x <= MAX_KICKOFF_ADD_ANTE
export const KICKOFF_GLOBAL_TARGET = 'global'
export const kickoffCompetitionTarget = (competitionId: string) =>
  `competition:${competitionId}`
export const kickoffGameTarget = (contractId: string) => `game:${contractId}`
export const isKickoffModeTarget = (target: string) =>
  target === KICKOFF_GLOBAL_TARGET ||
  /^competition:[a-z0-9-]{1,100}$/.test(target) ||
  /^game:[A-Za-z0-9]{1,40}$/.test(target)

// A row's mode for a kickoff: 'live' holds only inside [liveFrom, liveUntil)
// where those are set, and reads as 'dry-run' outside. Given several
// kickoffs (the one seeded and the one a withdrawal follows now), 'live'
// holds only if every one of them is inside.
const rowModeAt = (
  row: KickoffModeRow,
  kickoffTime: number | number[]
): KickoffMode => {
  if (row.mode !== 'live') return row.mode
  const times = Array.isArray(kickoffTime) ? kickoffTime : [kickoffTime]
  if (times.length === 0) return 'dry-run'
  for (const t of times) {
    if (row.liveFrom !== undefined && !(t >= row.liveFrom)) return 'dry-run'
    if (row.liveUntil !== undefined && !(t < row.liveUntil)) return 'dry-run'
  }
  return 'live'
}

// A game's mode: the lowest of the code's cap and its rows. A missing global
// or competition row is 'off', as is a game with no competition; a game row
// only ever lowers it. A withdrawal passes every kickoff it has followed.
export function getKickoffGameMode(args: {
  cap: KickoffMode
  rows: KickoffModeRow[]
  competitionId: string | undefined
  contractId?: string
  kickoffTime: number | number[]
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

// What a competition's editor saves: only what differs from the row as it
// was loaded (from a new row's defaults where there was none), with that
// row's updated time, so a save from a stale view is refused (409) and a
// save of the controls never touches the mode.
export type KickoffCompetitionDraft = {
  mode: KickoffMode
} & KickoffCompetitionControls
export function kickoffCompetitionSave(
  loaded: (KickoffModeRow & { updatedTime: number }) | undefined,
  draft: KickoffCompetitionDraft
): Partial<KickoffCompetitionDraft> & { expectedUpdatedTime: number } {
  const was: KickoffCompetitionDraft = {
    mode: loaded?.mode ?? 'off',
    autoAdd: loaded?.autoAdd ?? false,
    addAnte: loaded?.addAnte ?? DEFAULT_KICKOFF_ADD_ANTE,
    autoWithdraw: loaded?.autoWithdraw ?? false,
    withdrawTo: loaded?.withdrawTo ?? DEFAULT_KICKOFF_WITHDRAW_TO,
  }
  const keys = Object.keys(was) as (keyof KickoffCompetitionDraft)[]
  return {
    ...Object.fromEntries(
      keys.filter((k) => draft[k] !== was[k]).map((k) => [k, draft[k]])
    ),
    expectedUpdatedTime: loaded?.updatedTime ?? 0,
  }
}

// A competition editor's save: what changed against the row as it was when
// the editor opened (its snapshot, never the row as reloaded since), with
// that snapshot's updated time. A row that changed since the editor opened
// (another admin, or this one's Switch section) sends nothing: the editor
// shows the row as it is now instead, so a stale editor never sends a
// field it didn't change, nor a newer expected time.
type KickoffModeRowSeen = KickoffModeRow & { updatedTime: number }
export function kickoffCompetitionEditorSave(args: {
  opened: KickoffModeRowSeen | undefined
  current: KickoffModeRowSeen | undefined
  draft: KickoffCompetitionDraft
}):
  | { stale: true }
  | { stale: false; change: ReturnType<typeof kickoffCompetitionSave> } {
  const { opened, current, draft } = args
  if ((opened?.updatedTime ?? 0) !== (current?.updatedTime ?? 0))
    return { stale: true }
  return { stale: false, change: kickoffCompetitionSave(opened, draft) }
}

// ─── A market's controls ────────────────────────────────────────────────────

export type KickoffProvider = 'odds' | 'bdl'
// The markets the job takes part in, by their event id.
export const kickoffProviderOf = (
  eventId: string | undefined | null
): KickoffProvider | undefined =>
  eventId?.startsWith('odds:')
    ? 'odds'
    : eventId?.startsWith('bdl:')
    ? 'bdl'
    : undefined

// What a game market runs by: its mode, the worst case its withdrawal at
// kickoff leaves (undefined: it takes no part), and for a legacy Odds
// market, auto-add and its ante.
export type KickoffPolicy = {
  provider: KickoffProvider
  mode: KickoffMode
  withdrawTo: number | undefined
  autoAdd: boolean
  addAnte: number
}

// A legacy Odds market's controls are its competition's row; its mode the
// lowest of the code's cap and the global, competition and game rows (a
// missing global or competition row is off). A BALLDONTLIE market's amount
// is its league's "Left at kickoff (Ṁ)", and its mode the lowest of the
// code's cap, live while that amount is set (off while blank), and the
// global and game rows where they exist: no competition row applies, and a
// missing global row doesn't stop it.
export function getKickoffPolicy(args: {
  provider: KickoffProvider
  cap: KickoffMode
  rows: KickoffModeRow[]
  competitionId: string | undefined
  contractId?: string
  kickoffTime: number | number[]
  // A BALLDONTLIE league's setting (null: off).
  leagueKeepAmount?: number | null
}): KickoffPolicy {
  const { provider, cap, rows, contractId, kickoffTime } = args
  if (provider === 'bdl') {
    const keep = isKickoffWithdrawTo(args.leagueKeepAmount)
      ? args.leagueKeepAmount
      : undefined
    const byTarget = new Map(rows.map((r) => [r.target, r]))
    const global = byTarget.get(KICKOFF_GLOBAL_TARGET)
    const game = contractId
      ? byTarget.get(kickoffGameTarget(contractId))
      : undefined
    return {
      provider,
      mode: lowestKickoffMode(
        cap,
        keep !== undefined ? 'live' : 'off',
        ...(global ? [rowModeAt(global, kickoffTime)] : []),
        ...(game ? [rowModeAt(game, kickoffTime)] : [])
      ),
      withdrawTo: keep,
      autoAdd: false,
      addAnte: 0,
    }
  }
  const competition = args.competitionId
    ? rows.find(
        (r) => r.target === kickoffCompetitionTarget(args.competitionId!)
      )
    : undefined
  return {
    provider,
    mode: getKickoffGameMode(args),
    withdrawTo:
      competition?.autoWithdraw === true &&
      isKickoffWithdrawTo(competition.withdrawTo ?? DEFAULT_KICKOFF_WITHDRAW_TO)
        ? competition.withdrawTo ?? DEFAULT_KICKOFF_WITHDRAW_TO
        : undefined,
    autoAdd: competition?.autoAdd === true,
    addAnte: isKickoffAddAnte(competition?.addAnte)
      ? competition!.addAnte!
      : DEFAULT_KICKOFF_ADD_ANTE,
  }
}

// What a market's house ante was when it opened: what @ManifoldSports paid
// at creation, as its ante rows record it (never a setting as it is now).
export const getKickoffOpeningAnte = (
  liquidities: LiquidityProvision[],
  houseId: string
) =>
  exactDecimalSum(
    liquidities
      .filter(
        (l) =>
          l.userId === houseId && l.isAnte === true && Number.isFinite(l.amount)
      )
      .map((l) => l.amount)
  )

// What a withdrawal is held to, from a market's controls and its ledger:
// nothing where it takes no part or has no opening ante; else down to the
// amount it leaves (used as it is, never worked out from the ante), the
// house credited no more than its opening ante.
export type KickoffWithdrawalTerms =
  | { ok: true; openingAnte: number; target: number }
  | { ok: false; reason: string }
export function getKickoffWithdrawalTerms(
  policy: Pick<KickoffPolicy, 'withdrawTo'>,
  liquidities: LiquidityProvision[],
  houseId: string
): KickoffWithdrawalTerms {
  if (!isKickoffWithdrawTo(policy.withdrawTo))
    return { ok: false, reason: 'withdraw at kickoff is off' }
  const openingAnte = getKickoffOpeningAnte(liquidities, houseId)
  if (!(openingAnte > 0)) return { ok: false, reason: 'no opening ante' }
  return { ok: true, openingAnte, target: policy.withdrawTo }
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

// What each mode lets run. A real withdrawal moves mana only in 'live' or
// 'drain' (drain recovers what is out), and only with both code switches on;
// otherwise it is held. So a 'dry-run' cap never moves mana, whatever the
// switches say. A Ṁ2,000 ante needs 'live' and both switches; hypothetical
// antes need 'dry-run'; dry-run withdrawals of funded dry-run games run in
// every mode but 'off'.
export const kickoffLiveWithdrawalHeldBy = (
  mode: KickoffMode,
  switches: LiquidityWithdrawalSwitches
): string | undefined =>
  mode === 'off'
    ? 'the admin switch is off'
    : mode !== 'live' && mode !== 'drain'
    ? `the mode is ${mode}: only live or drain moves mana`
    : !bothOn(switches)
    ? `${getKickoffSwitchesOff(switches).join(' and ')} off in this build`
    : undefined
// The last check before mana moves (the executor's, just before the shared
// core): a dry run, or a build with a code switch off, never gets past it.
export function assertKickoffMovesMana(
  mode: KickoffMode,
  switches: LiquidityWithdrawalSwitches
) {
  const held = kickoffLiveWithdrawalHeldBy(mode, switches)
  if (held) throw new Error(`no mana moves: ${held}`)
}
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

// Whether a legacy Odds market opens at its competition's auto-add ante,
// before the reserve, which creation checks under the funding account's row
// lock (kickoffAnteKeepsReserve).
export function chooseKickoffAnte(args: {
  mode: KickoffMode
  autoAdd: boolean
  bookCount: number | undefined
  switches: LiquidityWithdrawalSwitches
}): { fund: boolean; reason: string } {
  const { mode, bookCount, switches } = args
  if (!args.autoAdd) return { fund: false, reason: 'auto-add is off' }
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

// A withdrawal still outstanding at kickoff + LATE_ALERT_MS pages: an
// ERROR, then hourly. (Any payment after kickoff is recorded as an incident;
// isKickoffPaymentLate.)
export const isKickoffIncident = (kickoffTime: number, now: number) =>
  now >= kickoffTime + LATE_ALERT_MS

// The earliest the game is known to start: the seeded kickoff, the one the
// market stores if creation moved it earlier, a start the provider listed
// earlier, for a game the provider showed as started, when that was seen,
// and for a follow-up, the earliest known to the withdrawals before it.
export const getEarliestKnownKickoff = (args: {
  seededKickoff: number
  storedKickoff?: number
  emergencyReason?: string
  emergencyObservedTime?: number
  providerListedStart?: number
  knownStart?: number
}) =>
  Math.min(
    args.seededKickoff,
    ...[
      args.storedKickoff,
      args.emergencyReason === 'started'
        ? args.emergencyObservedTime
        : undefined,
      args.providerListedStart,
      args.knownStart,
    ].filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
  )
// A payment that completed after the earliest known start is late.
export const isKickoffPaymentLate = (
  earliestKickoff: number,
  completedAt: number
) => completedAt > earliestKickoff

// ─── Which work a run does first ─────────────────────────────────────────────

export type KickoffDueWork = {
  kind: KickoffPlanKind
  id: number
  action: KickoffAction
  dueTime: number
  // When it last failed, for a row whose last attempt failed.
  lastFailedTime?: number
  contractId?: string
}

// Funded withdrawals first; then dry-run withdrawals; then hypothetical
// antes. Within each, rows not yet tried (or only held) first, most overdue
// first, then rows that failed, the one that failed longest ago first: a
// row that keeps failing goes behind the rest on the next run, so rows that
// fail every time (a lock that times out) can't use up every run ahead of
// one that would pass. Nothing is cut here: the limits count only work an
// action actually did (kickoffWorkCounts), so held, waiting or failing rows
// can't take the places of eligible ones. Antes run only while enough of the
// run is left (kickoffAnteMayStart).
export function orderKickoffWork(due: KickoffDueWork[]): KickoffDueWork[] {
  const failed = (w: KickoffDueWork) => w.lastFailedTime !== undefined
  const by = (kind: KickoffPlanKind, action: KickoffAction) =>
    due
      .filter((w) => w.kind === kind && w.action === action)
      .sort(
        (a, b) =>
          Number(failed(a)) - Number(failed(b)) ||
          (failed(a) ? (a.lastFailedTime ?? 0) - (b.lastFailedTime ?? 0) : 0) ||
          a.dueTime - b.dueTime ||
          a.id - b.id
      )
  return [
    ...by('live', 'withdraw'),
    ...by('dry-run', 'withdraw'),
    ...by('dry-run', 'ante'),
  ]
}
// The most of each kind of work one run does.
export const kickoffWorkLimit = (w: Pick<KickoffDueWork, 'kind' | 'action'>) =>
  w.action === 'ante' ? MAX_DRY_RUN_ANTES_PER_RUN : MAX_WITHDRAWALS_PER_RUN
// Whether an action's outcome used one of its kind's places: it finished
// the row. Held, not yet due, already finished elsewhere or failed (retried
// next run) leave the place to the next row.
export const kickoffWorkCounts = (state: string) =>
  state === 'done' ||
  state === 'retained' ||
  state === 'skipped' ||
  state === 'needs_attention'
export const kickoffAnteMayStart = (runStartedAt: number, now: number) =>
  RUN_BUDGET_MS - (now - runStartedAt) >= DRY_RUN_ANTE_MIN_REMAINING_MS

// ─── Funding ─────────────────────────────────────────────────────────────────

// A market is at the budget when the ledger shows the house's ante there.
export const isKickoffFunded = (
  liquidities: LiquidityProvision[],
  houseId: string,
  budget = KICKOFF_BUDGET
) =>
  liquidities.some(
    (l) =>
      l.userId === houseId &&
      l.isAnte === true &&
      Number.isFinite(l.amount) &&
      l.amount >= budget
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

export const kickoffIntent = (target: number): LiquidityWithdrawalRequest => ({
  allPendingThenPoolsDownTo: target,
})
export const KICKOFF_INTENT = kickoffIntent(TARGET_WORST_CASE)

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
  'too-large',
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
  // The worst case the withdrawal leaves, and the most the house may be
  // credited (its opening ante).
  target: number
  budget: number
  wanted: number
  mostWithdrawable: number
  // What the plan would pay, after the pools' limits and every cap.
  payable: number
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
  target: number
  budget: number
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

// The market's pending buckets as stored: its own and each answer's.
const bucketsOf = (contract: Contract) => {
  const multi = contract as CPMMMultiContract
  const num = (x: unknown) =>
    typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0
  return {
    market: num(multi.subsidyPool),
    answers: Object.fromEntries(
      (multi.answers ?? []).map((a) => [a.id, num(a.subsidyPool)])
    ),
  }
}

// Checks of a plan against the market it is to be written to, worked out
// from the pools and buckets themselves (as they are now and as the plan
// leaves them) with the trading code's own sums, not from the plan's
// summaries of them:
// 1. the house's credit stays within the budget (the market's opening
//    ante) and its net;
// 2. the pools still pay at least min(P, target), plus what the caps left
//    in them, in the worst outcome, to the cent, and every outcome loses the
//    same amount;
// 3. the credits are what left the buckets and the pools, to Ṁ0.001, each
//    positive and within its provider's net, and no row returns more pending
//    than it held.
export function checkKickoffCircuitBreakers(
  plan: LiquidityWithdrawalPlan,
  args: {
    contract: Contract
    liquidities: LiquidityProvision[]
    houseId: string
    target?: number
    budget?: number
  }
): string[] {
  const { liquidities, houseId, contract } = args
  const target = args.target ?? TARGET_WORST_CASE
  const budget = args.budget ?? KICKOFF_BUDGET
  const breaches: string[] = []
  const house = plan.providers.find((p) => p.userId === houseId)
  const houseCredit = house?.credit ?? 0
  const houseNet = getProviderNet(liquidities, houseId)
  if (!(Number.isFinite(target) && target >= 0))
    breaches.push(`the target worst case is ${target}`)
  if (!(houseCredit <= budget + 1e-9))
    breaches.push(`house credit ${houseCredit} is over the budget of ${budget}`)
  if (!(houseCredit <= houseNet + 1e-9))
    breaches.push(`house credit ${houseCredit} is over its net of ${houseNet}`)

  const poolsBefore = linkedPools(contract)
  if (!poolsBefore) return [...breaches, 'not a linked market']
  const poolsAfter = getKickoffPoolsAfter(plan, poolsBefore)
  const worstBefore = getCpmmMulti2SumToOneWorstPayout(poolsBefore)
  const worstAfter = getCpmmMulti2SumToOneWorstPayout(poolsAfter)
  const bestBefore = getCpmmMulti2SumToOneMaxPayout(poolsBefore)
  const bestAfter = getCpmmMulti2SumToOneMaxPayout(poolsAfter)
  const fromPools = exactSum([worstBefore, -worstAfter])
  const heldInPools = plan.heldBack.inPools
  const floor = Math.min(worstBefore, target) + heldInPools
  if (!(worstAfter >= floor - 0.01))
    breaches.push(
      `the pools are left paying ${worstAfter} in the worst case, under ${floor}`
    )
  if (!(Math.abs(exactSum([bestBefore, -bestAfter]) - fromPools) <= 0.01))
    breaches.push(
      `the pools give up ${fromPools} in the worst outcome but ${exactSum([
        bestBefore,
        -bestAfter,
      ])} in the best`
    )

  // What leaves the buckets, as the writer debits them
  // (removeContractLiquidityInTx): each bucket the plan lists by its own and
  // joint parts taken, or all of it where it is left empty. Each must hold
  // what the market's bucket holds, once.
  const before = bucketsOf(contract)
  const seen = new Set<string>()
  const debits: number[] = []
  for (const b of plan.buckets) {
    const key = b.answerId ?? ''
    const stored =
      b.answerId === undefined ? before.market : before.answers[b.answerId]
    if (seen.has(key)) breaches.push(`bucket ${key || 'market'} listed twice`)
    seen.add(key)
    if (stored === undefined) {
      breaches.push(`bucket ${key} is not one of the market's`)
      continue
    }
    const taken = exactSum([b.ownTaken, b.jointTaken])
    if (
      !(
        Number.isFinite(taken) &&
        taken >= 0 &&
        Math.abs(b.before - stored) <= 1e-9 &&
        b.after >= 0 &&
        Math.abs(exactSum([b.before, -taken, -b.after])) <= 0.001
      )
    )
      breaches.push(
        `bucket ${key || 'market'} holds ${stored}, planned ${
          b.before
        } less ${taken} to ${b.after}`
      )
    debits.push(b.after === 0 ? stored : taken)
  }
  const fromBuckets = exactSum(debits)
  const credits = exactSum(plan.providers.map((p) => p.credit))
  const left = exactSum([fromBuckets, fromPools])
  if (!(Number.isFinite(left) && Math.abs(credits - left) <= 0.001))
    breaches.push(`credits of ${credits} against ${left} out of the market`)
  const ids = plan.providers.map((p) => p.userId)
  if (new Set(ids).size !== ids.length)
    breaches.push('a provider is paid more than once')
  for (const p of plan.providers) {
    if (!(Number.isFinite(p.credit) && p.credit > 0))
      breaches.push(`credit of ${p.credit} to ${p.userId}`)
    const net = getProviderNet(liquidities, p.userId)
    if (!(p.credit <= net + 1e-9))
      breaches.push(
        `credit of ${p.credit} to ${p.userId} is over their net of ${net}`
      )
  }
  const stored = new Map(liquidities.map((l) => [l.id, l.pending]))
  for (const r of plan.pendingRows)
    if (
      !(
        r.returned <= r.before + 1e-9 &&
        r.after >= 0 &&
        stored.get(r.id) === r.before
      )
    )
      breaches.push(`row ${r.id} returns ${r.returned} of ${r.before} pending`)
  return breaches
}

const evaluationOf = (
  args: {
    target: number
    budget: number
    wanted: number
    mostWithdrawable: number
    payable: number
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
// rules on top: less than MIN_WITHDRAWAL wanted, or payable once every cap
// has applied, moves nothing, and a plan that trips a circuit breaker is
// never carried out.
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
  // The worst case to leave (TARGET_WORST_CASE unless given) and the most
  // the house may be credited (KICKOFF_BUDGET unless given): the market's
  // opening ante, less the share withdrawn, and the opening ante.
  target?: number
  budget?: number
}): KickoffWithdrawalDecision {
  const { state, switches } = args
  const target = args.target ?? TARGET_WORST_CASE
  const budget = args.budget ?? KICKOFF_BUDGET
  const request = args.request ?? kickoffIntent(target)
  const switchesOff = getKickoffSwitchesOff(args.buildSwitches)
  const plan = getLiquidityWithdrawalPlan(
    state,
    request,
    withKickoffPoolFloor(switches)
  )
  const pools = linkedPools(state.contract)

  if (!plan.ok) {
    const skip = SKIP_REFUSALS[plan.code]
    if (skip) return { kind: 'skip', reason: skip, refusal: plan }
    if (plan.code === 'nothing-to-withdraw' && plan.snapshot && pools) {
      // A refusal can come before the plan works out what it asked for: a
      // named amount then wants that amount, never nothing.
      const wanted =
        args.wanted ??
        plan.amountAsked ??
        ('amount' in request ? request.amount : 0)
      const before = readKickoffMarket(
        pools,
        getJointPending(plan.snapshot.buckets)
      )
      return {
        kind: 'retained',
        result: {
          ...evaluationOf(
            {
              target,
              budget,
              wanted,
              mostWithdrawable: plan.mostWithdrawable ?? 0,
              payable: 0,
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
      target,
      budget,
      wanted,
      mostWithdrawable: plan.mostWithdrawable,
      payable: plan.amountPlanned,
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
  // What would actually be paid, after the pools' limits and every
  // provider's cap.
  if (!(plan.amountPlanned >= MIN_WITHDRAWAL))
    return retained('nothing removable')

  const breaches = checkKickoffCircuitBreakers(plan, {
    contract: state.contract,
    liquidities: state.liquidities,
    houseId: state.userId,
    target,
    budget,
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
// Whether a capped withdrawal leaves enough of the house's mana in play for
// a person to look now: over ATTENTION_HOUSE_NET still in the market, or
// over ATTENTION_HOUSE_SHORTFALL short of what it first wanted. Computed once
// the final cap is known (a refusal's named amount is a cap too).
export const isKickoffAttention = (r: {
  capped: boolean
  houseNetLeft: number
  houseShortfall: number
}) =>
  r.capped &&
  (r.houseNetLeft > ATTENTION_HOUSE_NET ||
    r.houseShortfall > ATTENTION_HOUSE_SHORTFALL)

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
    target: evaluation.target,
    budget: evaluation.budget,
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
    attention: isKickoffAttention({ capped, houseNetLeft, houseShortfall }),
    switchesOff: evaluation.switchesOff,
    request: evaluation.request,
    // Paid after the earliest known start: late, whatever the margin.
    ...(isKickoffPaymentLate(args.kickoffTime, args.finishedTime)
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
  // One credit per provider and one write per row, each way, before they
  // are compared by id.
  const once = (what: string, ids: string[]) => {
    if (new Set(ids).size !== ids.length)
      differences.push(`${what} more than once`)
  }
  once(
    'a provider planned',
    plan.providers.map((p) => p.userId)
  )
  once(
    'a provider written',
    written.providers.map((p) => p.userId)
  )
  once(
    'a pending row planned',
    plan.pendingRows.map((r) => r.id)
  )
  once(
    'a pending row written',
    written.pendingRows.map((r) => r.id)
  )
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
  // The ante it opened at (KICKOFF_BUDGET where not recorded), and the
  // worst case its withdrawal is to leave, as last worked out.
  budget?: number
  target?: number
}

// The market creation would have opened at the auto-add ante: pools for it
// at the real market's opening line, and the house's real ante with the
// rest of it beside it. Nothing pending, so no LP shares are priced.
export function buildKickoffCarriedMarket(args: {
  answerIds: string[]
  openingProbs: number[]
  houseId: string
  realAnte: number
  now: number
  budget?: number
  target?: number
}): KickoffCarriedMarket {
  const { answerIds, openingProbs, houseId, realAnte, now } = args
  const budget = args.budget ?? KICKOFF_BUDGET
  const hypothetical = exactSum([budget, -realAnte])
  const pools = cpmmMulti2SumToOneCreationPools(openingProbs, budget)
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
    budget,
    ...(args.target === undefined ? {} : { target: args.target }),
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
// out (Q6): the house's net beyond the worst case a market keeps.
export const getKickoffCarriedOutstanding = (
  carried: KickoffCarriedMarket,
  houseId: string,
  target = carried.target ?? TARGET_WORST_CASE
) =>
  Math.max(
    0,
    exactDecimalSum([
      ...carried.provisions
        .filter((p) => p.userId === houseId)
        .map((p) => p.amount),
      -target,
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
  // The legacy Odds competitions a row can be set for.
  competitions: { id: string; label: string }[]
  cap: KickoffMode
  // The liquidity code switches of the API's build (the scheduler's are in
  // its heartbeat line).
  switches: LiquidityWithdrawalSwitches
  // The scheduler's last heartbeat: its build's switches, and when.
  heartbeat?: {
    switches: LiquidityWithdrawalSwitches
    mode: string
    line: string
    time: number
  }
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
