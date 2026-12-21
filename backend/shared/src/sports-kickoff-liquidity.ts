import { groupBy, sortBy, uniq } from 'lodash'
import { CPMMMultiContract, Contract, isMultiCpmm } from 'common/contract'
import { ENV } from 'common/envs/constants'
import {
  getCommittedLiquidityWithdrawalSwitches,
  LiquidityWithdrawalRefusal,
  LiquidityWithdrawalRequest,
  LiquidityWithdrawalSwitches,
} from 'common/liquidity-withdrawal'
import { OddsApiScore, parseOddsEventId } from 'common/odds-markets'
import { phaseWindow, SPORTS_CALENDAR } from 'common/sports-calendar'
import { manifoldSportsUserId } from 'common/sports'
import {
  assertKickoffMovesMana,
  applyKickoffPlanToCarried,
  ATTENTION_HOUSE_SHORTFALL,
  buildKickoffCarriedMarket,
  buildKickoffWithdrawalResult,
  compareKickoffWritten,
  evaluateKickoffWithdrawal,
  formatKickoffHeartbeat,
  getAnteBackoffMs,
  getEarliestKnownKickoff,
  isKickoffPaymentLate,
  kickoffWorkCounts,
  kickoffWorkLimit,
  getKickoffCarriedState,
  getKickoffGameMode,
  getKickoffMaxMode,
  getKickoffSwitchesOff,
  initialKickoffSchedule,
  isGoodLine,
  isKickoffActionDue,
  isKickoffMode,
  KICKOFF_BUDGET,
  KICKOFF_ERROR_REPEAT_MS,
  KICKOFF_GLOBAL_TARGET,
  KICKOFF_LOG_PREFIX,
  KickoffAction,
  kickoffActionKey,
  kickoffAnteMayStart,
  KickoffCarriedMarket,
  kickoffDryRunWithdrawalAllowed,
  KickoffDueWork,
  kickoffHypotheticalAnteAccepted,
  kickoffHypotheticalAnteAllowed,
  kickoffLiveWithdrawalHeldBy,
  KickoffMode,
  KickoffModeRow,
  KickoffPlanKind,
  KickoffRetainedResult,
  KickoffRunCounts,
  KickoffWithdrawalDecision,
  LATE_ALERT_MS,
  MIN_WITHDRAWAL,
  moveKickoffCarriedMarket,
  orderKickoffWork,
  isProviderCheckDue,
  PROVIDER_CHECK_WINDOW_MS,
  PROVIDER_EARLIER_SLACK_MS,
  RUNNABLE_KICKOFF_STATES,
  RUN_BUDGET_MS,
  scheduleFor,
  sameKickoffSchedule,
  KickoffSchedule,
  KickoffActionState,
  DEFAULT_KICKOFF_ADD_ANTE,
  DEFAULT_KICKOFF_WITHDRAW_TO,
  getKickoffOpeningAnte,
  getKickoffPolicy,
  getKickoffWithdrawalTerms,
  getProviderNet,
  isKickoffAddAnte,
  isKickoffAttention,
  isKickoffWithdrawTo,
  kickoffIntent,
  KickoffPolicy,
  KickoffProvider,
  kickoffProviderOf,
  WITHDRAW_LEAD_MS,
  withKickoffPoolFloor,
} from 'common/sports-kickoff-liquidity'
import { convertLiquidity } from 'common/supabase/liquidity'
import { Row } from 'common/supabase/utils'
import {
  getProvidersLargestPosition,
  LiquidityWithdrawalRefused,
  LiquidityWithdrawalWritten,
  removeContractLiquidityInTx,
} from 'shared/remove-contract-liquidity'
import {
  SERIAL_MODE,
  SupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { transactWithRetries } from 'shared/transact-with-retries'
import { getContract, isProd, LOCAL_ONLY, log } from 'shared/utils'
import { DIGEST_TAG } from 'shared/ops-alerts'
import { APIError } from 'common/api/utils'

// The sports kickoff liquidity job's queries and execution: the planner,
// the executor of the live plan (real withdrawals) and of the dry-run plan
// (a carried market), the provider checks and the run. The rules are in
// common/src/sports-kickoff-liquidity.ts; every amount comes from the
// withdrawal's own plan, and every live withdrawal goes through
// removeContractLiquidityInTx in the executor's transaction.

export const KICKOFF_TABLES: Record<KickoffPlanKind, string> = {
  live: 'sports_kickoff_liquidity_actions',
  'dry-run': 'sports_kickoff_liquidity_dry_runs',
}
const CARRIED_TABLE = 'sports_kickoff_liquidity_carried'
const BOTH_ON: LiquidityWithdrawalSwitches = {
  lpUnitsEnabled: true,
  linkedPoolWithdrawalEnabled: true,
}

// What a run needs from where it runs: who funds, the code's cap, the
// build's two code switches and the clock. Tests pass their own.
export type KickoffContext = {
  houseId: string
  cap: KickoffMode
  switches: LiquidityWithdrawalSwitches
  now: () => number
  // When the run must have stopped: transactions and provider calls are
  // bounded by what is left of it.
  deadline?: number
  // The provider's scores for a sport key.
  getScores?: (sportKey: string) => Promise<OddsApiScore[]>
  // Test hooks (the real-Postgres barriers): called inside an action's
  // transaction once it holds its locks, and just before it commits.
  hooks?: {
    afterLocks?: (kind: KickoffPlanKind, id: number) => Promise<void>
    beforeCommit?: (kind: KickoffPlanKind, id: number) => Promise<void>
    afterCommit?: (kind: KickoffPlanKind, id: number) => Promise<void>
    // Called once a held action's controls are read, before its backoff is
    // written (a race with the admin setter).
    afterHeldRead?: (kind: KickoffPlanKind, id: number) => Promise<void>
  }
}

export const getKickoffContext = (
  overrides: Partial<KickoffContext> = {}
): KickoffContext => ({
  houseId: manifoldSportsUserId(isProd()),
  cap: getKickoffMaxMode(ENV, LOCAL_ONLY),
  switches: getCommittedLiquidityWithdrawalSwitches(),
  now: Date.now,
  ...overrides,
})

// ─── Rows ────────────────────────────────────────────────────────────────────

export type KickoffRowPlan = {
  // Where the market comes from: a legacy Odds competition, or a
  // BALLDONTLIE league.
  provider?: KickoffProvider
  competitionId?: string
  sportKey?: string
  leagueKey?: string
  eventId?: string
  // The controls as the planner last read them, for the reports (the
  // executor reads them again under its locks): the opening ante and the
  // worst case the withdrawal leaves (withdrawTo, also as target; none: the
  // market takes no part); a hypothetical ante's ante.
  openingAnte?: number
  withdrawTo?: number
  target?: number
  addAnte?: number
  question?: string
  openingBookCount?: number | null
  // A refusal of the core named the most that passes: the next attempt
  // withdraws that much, once, and never chases a smaller one.
  namedAmount?: number
  namedAmountUsed?: boolean
  wanted?: number
  followUp?: boolean
  // A follow-up's earliest known start from the withdrawals before it (a
  // start the provider confirmed carries over), in ms.
  knownStart?: number
}

export type KickoffActionRow = {
  kind: KickoffPlanKind
  id: number
  contractId: string
  action: KickoffAction
  cycle: number
  seq: number
  state: KickoffActionState
  kickoffTime: number
  dueTime: number
  giveUpTime: number
  emergencyReason?: string
  emergencyObservedTime?: number
  emergencyDetail?: unknown
  // The build's code switches that were off, for a dry-run outcome.
  switchesOff?: string[]
  attempts: number
  nextAttemptTime?: number
  idempotencyKey: string
  plannedAmount?: number
  plan: KickoffRowPlan
  result: unknown
  lastError?: string
  finishedTime?: number
}

const ts = (x: string | null | undefined) =>
  x === null || x === undefined ? undefined : new Date(x).getTime()

const convertKickoffRow = (
  kind: KickoffPlanKind,
  r: Row<'sports_kickoff_liquidity_actions'>
): KickoffActionRow => ({
  kind,
  id: Number(r.id),
  contractId: r.contract_id,
  action: r.action as KickoffAction,
  cycle: r.cycle,
  seq: r.seq,
  state: r.state as KickoffActionState,
  kickoffTime: new Date(r.kickoff_time).getTime(),
  dueTime: new Date(r.due_time).getTime(),
  giveUpTime: new Date(r.give_up_time).getTime(),
  emergencyReason: r.emergency_reason ?? undefined,
  emergencyObservedTime: ts(r.emergency_observed_time),
  emergencyDetail: r.emergency_detail ?? undefined,
  attempts: r.attempts,
  nextAttemptTime: ts(r.next_attempt_time),
  idempotencyKey: r.idempotency_key,
  plannedAmount: r.planned_amount ?? undefined,
  plan: (r.plan ?? {}) as KickoffRowPlan,
  result: r.result,
  lastError: r.last_error ?? undefined,
  finishedTime: ts(r.finished_time),
})

const iso = (ms: number) => new Date(ms).toISOString()

// ─── The admin switch ────────────────────────────────────────────────────────

const isCompetitionTarget = (target: string) =>
  target.startsWith('competition:')

type ModeRecord = {
  target: string
  mode: string
  live_from: string | null
  live_until: string | null
  auto_add: boolean | null
  add_ante: number | null
  auto_withdraw: boolean | null
  withdraw_to: number | null
}
const MODE_COLUMNS = `target, mode, live_from, live_until, auto_add, add_ante,
  auto_withdraw, withdraw_to`
// A row as stored: an unknown mode reads as off, and a competition's
// controls are its own (other rows have none).
const toModeRow = (r: ModeRecord): KickoffModeRow => ({
  target: r.target,
  mode: isKickoffMode(r.mode) ? r.mode : 'off',
  ...(r.live_from ? { liveFrom: new Date(r.live_from).getTime() } : {}),
  ...(r.live_until ? { liveUntil: new Date(r.live_until).getTime() } : {}),
  ...(isCompetitionTarget(r.target)
    ? {
        autoAdd: r.auto_add === true,
        addAnte: Number(r.add_ante ?? DEFAULT_KICKOFF_ADD_ANTE),
        autoWithdraw: r.auto_withdraw === true,
        withdrawTo: Number(r.withdraw_to ?? DEFAULT_KICKOFF_WITHDRAW_TO),
      }
    : {}),
})

export async function readKickoffModes(
  pg: SupabaseDirectClient
): Promise<KickoffModeRow[]> {
  return pg.map(
    `select ${MODE_COLUMNS} from sports_kickoff_liquidity_modes`,
    [],
    toModeRow
  )
}

// The BALLDONTLIE leagues whose "Left at kickoff (Ṁ)" is set.
export async function readKickoffLeagueKeepAmounts(
  pg: SupabaseDirectClient
): Promise<Map<string, number>> {
  const rows = await pg.map(
    `select scope, kickoff_keep_amount as keep from sports_creation_settings
     where kickoff_keep_amount is not null`,
    [],
    (r: { scope: string; keep: number }) => [r.scope, Number(r.keep)] as const
  )
  return new Map(rows.filter(([, keep]) => isKickoffWithdrawTo(keep)))
}

// Sets a target's mode, and on a competition its controls. A bound or
// control left out keeps the one already set (a new row starts with them
// off, at Ṁ2,000 and Ṁ1,000 left); clearWindow removes both bounds before any
// given here are set.
// The window a row is left with is checked once merged with the bounds
// already set: a one-sided edit never leaves it ending before it starts.
const MERGED_FROM = `case when $6 then excluded.live_from
  else coalesce(excluded.live_from, sports_kickoff_liquidity_modes.live_from) end`
// A row's updated time in whole ms, as the admin view sends it back.
const UPDATED_MS = `floor(extract(epoch from sports_kickoff_liquidity_modes.updated_time) * 1000)::bigint`
const MERGED_UNTIL = `case when $6 then excluded.live_until
  else coalesce(excluded.live_until, sports_kickoff_liquidity_modes.live_until) end`
export async function setKickoffMode(
  pg: SupabaseDirectClient,
  row: Omit<KickoffModeRow, 'mode'> & {
    // Left out: the mode stays as set (a new row starts off).
    mode?: KickoffMode
    clearWindow?: boolean
    // The row's updated time as the caller read it, in ms (0: the caller
    // saw no row): a save from a stale read is refused with 409.
    expectedUpdatedTime?: number
  },
  userId: string
) {
  const windowError = () =>
    new APIError(400, 'live_from must be before live_until')
  const controls = [row.autoAdd, row.addAnte, row.autoWithdraw, row.withdrawTo]
  if (!isCompetitionTarget(row.target) && controls.some((c) => c !== undefined))
    throw new APIError(
      400,
      'Auto-add and auto-withdraw are set on a competition:<id> row'
    )
  if (row.addAnte !== undefined && !isKickoffAddAnte(row.addAnte))
    throw new APIError(400, 'The auto-add ante is a whole Ṁ1 to Ṁ10,000')
  if (row.withdrawTo !== undefined && !isKickoffWithdrawTo(row.withdrawTo))
    throw new APIError(400, 'The amount left at kickoff is whole mana from 0')
  if (
    row.liveFrom !== undefined &&
    row.liveUntil !== undefined &&
    !(row.liveFrom < row.liveUntil)
  )
    throw windowError()
  const written = await pg.oneOrNone<{ target: string }>(
    `insert into sports_kickoff_liquidity_modes
       (target, mode, live_from, live_until, updated_by, auto_add, add_ante,
        auto_withdraw, withdraw_to)
     values ($1, coalesce($2::text, 'off'), $3, $4, $5,
       coalesce($7::boolean, false),
       coalesce($8::integer, $11::integer), coalesce($9::boolean, false),
       coalesce($10::integer, $12::integer))
     on conflict (target) do update
       set mode = coalesce($2::text, sports_kickoff_liquidity_modes.mode),
           live_from = ${MERGED_FROM},
           live_until = ${MERGED_UNTIL},
           auto_add = coalesce($7::boolean,
             sports_kickoff_liquidity_modes.auto_add),
           add_ante = coalesce($8::integer,
             sports_kickoff_liquidity_modes.add_ante),
           auto_withdraw = coalesce($9::boolean,
             sports_kickoff_liquidity_modes.auto_withdraw),
           withdraw_to = coalesce($10::integer,
             sports_kickoff_liquidity_modes.withdraw_to),
           updated_by = excluded.updated_by,
           updated_time = now()
       where (${MERGED_FROM} is null or ${MERGED_UNTIL} is null
           or ${MERGED_FROM} < ${MERGED_UNTIL})
         and ($13::bigint is null or ${UPDATED_MS} = $13::bigint)
     returning target`,
    [
      row.target,
      row.mode ?? null,
      row.liveFrom === undefined ? null : iso(row.liveFrom),
      row.liveUntil === undefined ? null : iso(row.liveUntil),
      userId,
      row.clearWindow ?? false,
      row.autoAdd ?? null,
      row.addAnte ?? null,
      row.autoWithdraw ?? null,
      row.withdrawTo ?? null,
      DEFAULT_KICKOFF_ADD_ANTE,
      DEFAULT_KICKOFF_WITHDRAW_TO,
      row.expectedUpdatedTime ?? null,
    ]
  )
  if (!written) {
    // Refused: the row changed since it was read, or its window would end
    // before it starts.
    if (row.expectedUpdatedTime !== undefined) {
      const now = await pg.oneOrNone<{ ms: number | string }>(
        `select ${UPDATED_MS} as ms from sports_kickoff_liquidity_modes
         where target = $1`,
        [row.target]
      )
      if (now && Number(now.ms) !== row.expectedUpdatedTime)
        throw new APIError(
          409,
          'The switch changed since it was loaded. Refresh and try again.'
        )
    }
    throw windowError()
  }
  // Rows held under the old switch may run again at once.
  await clearKickoffHeldBackoffs(pg)
}

// The competition of a game: the calendar phase on the event's sport key
// whose window holds the kickoff. None: the game's mode is off.
export const kickoffCompetitionFor = (
  sportKey: string | undefined,
  kickoffTime: number
) => {
  if (!sportKey) return undefined
  const phase = SPORTS_CALENDAR.find((e) => {
    if (e.oddsKey !== sportKey) return false
    const w = phaseWindow(e)
    return kickoffTime >= w.from && kickoffTime <= w.to
  })
  return phase?.competitionId
}

// A game's mode, from the switch's rows (undefined: they couldn't be read,
// so off). A withdrawal's mode is read for the kickoff seeded on its row and
// the one it follows now (a kickoff moved earlier, a start the provider
// showed): 'live' only if it holds for both.
export const kickoffModeForRow = (
  ctx: KickoffContext,
  modes: KickoffModeRow[] | undefined,
  row: { contractId: string; kickoffTime: number; plan: KickoffRowPlan },
  followedKickoff?: number
): KickoffMode =>
  modes === undefined
    ? 'off'
    : getKickoffGameMode({
        cap: ctx.cap,
        rows: modes,
        competitionId:
          row.plan.competitionId ??
          kickoffCompetitionFor(row.plan.sportKey, row.kickoffTime),
        contractId: row.contractId,
        kickoffTime:
          followedKickoff === undefined || !Number.isFinite(followedKickoff)
            ? row.kickoffTime
            : [row.kickoffTime, followedKickoff],
      })

// A row's controls under the executor's locks: for its market's provider,
// the switch's rows and, for a BALLDONTLIE market, its league's setting,
// read for the kickoff seeded on the row and the one it follows now.
// Undefined where the switch can't be read (nothing runs then).
const readKickoffPolicy = async (
  tx: SupabaseDirectClient,
  ctx: KickoffContext,
  row: KickoffActionRow,
  contract: Contract,
  followedKickoff?: number
): Promise<KickoffPolicy | undefined> => {
  const sports = contract as Contract & {
    sportsEventId?: string
    sportsLeagueKey?: string
  }
  const provider =
    kickoffProviderOf(sports.sportsEventId) ??
    kickoffProviderOf(row.plan.eventId)
  if (!provider) return undefined
  let modes: KickoffModeRow[]
  try {
    modes = await readKickoffModes(tx)
  } catch {
    return undefined
  }
  const leagueKey = sports.sportsLeagueKey ?? row.plan.leagueKey
  const league =
    provider === 'bdl' && leagueKey
      ? await tx.oneOrNone<{ keep: number | null }>(
          `select kickoff_keep_amount as keep from sports_creation_settings
           where scope = $1`,
          [leagueKey]
        )
      : null
  return getKickoffPolicy({
    provider,
    cap: ctx.cap,
    rows: modes,
    competitionId:
      provider === 'odds'
        ? row.plan.competitionId ??
          kickoffCompetitionFor(row.plan.sportKey, row.kickoffTime)
        : undefined,
    contractId: row.contractId,
    kickoffTime:
      followedKickoff === undefined || !Number.isFinite(followedKickoff)
        ? row.kickoffTime
        : [row.kickoffTime, followedKickoff],
    leagueKeepAmount:
      league?.keep === null || league?.keep === undefined
        ? null
        : Number(league.keep),
  })
}

// ─── Planning ────────────────────────────────────────────────────────────────

export type KickoffMarketInScope = {
  id: string
  question: string
  closeTime: number
  kickoffTime: number
  eventId: string
  provider: KickoffProvider
  sportKey?: string
  leagueKey?: string
  competitionId?: string
  openingBookCount?: number
  // What @ManifoldSports paid at creation, as its ante rows record it.
  openingAnte: number
}

// Every open game market in scope: @ManifoldSports's linked cpmm-multi-2
// moneylines, from the legacy Odds API ('odds:…') or BALLDONTLIE ('bdl:…',
// two or three named answers, none Other and none to be added, so 3-way
// soccer, esports and bouts are in and field markets out). The mechanism
// filter is the test of a market that keeps LP shares on a linked market
// (usesLpUnits), on purpose: pool withdrawal exists only for linked
// cpmm-multi-2 markets.
export async function findKickoffMarketsInScope(
  pg: SupabaseDirectClient,
  houseId: string,
  now: number
): Promise<KickoffMarketInScope[]> {
  return pg.map(
    `select c.id,
            c.question,
            c.close_time,
            c.data ->> 'sportsStartTimestamp' as kickoff,
            c.data ->> 'sportsEventId' as event_id,
            c.data ->> 'sportsCompetitionId' as competition_id,
            c.data ->> 'sportsLeagueKey' as league_key,
            (c.data ->> 'openingBookCount')::int as opening_books,
            (select coalesce(sum((k.data ->> 'amount')::numeric), 0)
             from contract_liquidity k
             where k.contract_id = c.id
               and k.user_id = $1
               and (k.data ->> 'isAnte')::boolean) as opening_ante
     from contracts c
     where c.creator_id = $1
       and c.token = 'MANA'
       and c.resolution is null
       and c.outcome_type = 'MULTIPLE_CHOICE'
       and c.mechanism = 'cpmm-multi-2'
       and (c.data ->> 'shouldAnswersSumToOne')::boolean
       and c.data ->> 'sportsMarketType' = 'moneyline'
       and c.close_time > $2
       and (c.data ->> 'sportsEventId' like 'odds:%'
         or (c.data ->> 'sportsEventId' like 'bdl:%'
           and c.data ->> 'sportsProvider' = 'bdl'
           and c.data ->> 'addAnswersMode' = 'DISABLED'
           and (select count(*) between 2 and 3
                  and bool_and(not coalesce(a.is_other, false))
                from answers a where a.contract_id = c.id)))`,
    [houseId, iso(now)],
    (r: {
      id: string
      question: string | null
      close_time: string
      kickoff: string | null
      event_id: string
      competition_id: string | null
      league_key: string | null
      opening_books: number | null
      opening_ante: number | string | null
    }) => {
      const kickoffTime = Date.parse(r.kickoff ?? '')
      const provider = kickoffProviderOf(r.event_id) ?? 'odds'
      const parsed = provider === 'odds' ? parseOddsEventId(r.event_id) : null
      return {
        id: r.id,
        question: r.question ?? '',
        closeTime: new Date(r.close_time).getTime(),
        kickoffTime,
        eventId: r.event_id,
        provider,
        sportKey: parsed?.sportKey,
        ...(r.league_key ? { leagueKey: r.league_key } : {}),
        // The competition that created the market, which chose its ante;
        // the calendar only for a market made before it was recorded.
        competitionId:
          r.competition_id ??
          (provider === 'odds'
            ? kickoffCompetitionFor(parsed?.sportKey, kickoffTime)
            : undefined),
        ...(r.opening_books === null
          ? {}
          : { openingBookCount: r.opening_books }),
        openingAnte: Number(r.opening_ante ?? 0),
      }
    }
  )
}

const insertKickoffRow = async (
  pg: SupabaseDirectClient,
  kind: KickoffPlanKind,
  args: {
    contractId: string
    action: KickoffAction
    seq: number
    kickoffTime: number
    schedule: KickoffSchedule
    plan: KickoffRowPlan
  }
) => {
  const inserted = await pg.oneOrNone<{ id: number }>(
    `insert into ${KICKOFF_TABLES[kind]}
       (contract_id, action, cycle, seq, kickoff_time, due_time, give_up_time,
        idempotency_key, plan)
     values ($1, $2, 1, $3, $4, $5, $6, $7, $8)
     on conflict (contract_id, action, cycle, seq) do nothing
     returning id`,
    [
      args.contractId,
      args.action,
      args.seq,
      iso(args.kickoffTime),
      iso(args.schedule.dueTime),
      iso(args.schedule.giveUpTime),
      kickoffActionKey(kind, args.contractId, args.action, 1, args.seq),
      JSON.stringify(args.plan),
    ]
  )
  return inserted ? 1 : 0
}

// Moves a row's times earlier, never later, and only on a row that can
// still run: it waits for an executor holding the row.
const rescheduleKickoffRow = async (
  pg: SupabaseDirectClient,
  kind: KickoffPlanKind,
  id: number,
  schedule: KickoffSchedule
) => {
  const updated = await pg.oneOrNone<{ id: number }>(
    `update ${KICKOFF_TABLES[kind]}
     set due_time = least(due_time, $2),
         give_up_time = least(give_up_time, $3),
         updated_time = now()
     where id = $1
       and state in ('planned', 'failed')
       and (due_time > $2 or give_up_time > $3)
     returning id`,
    [id, iso(schedule.dueTime), iso(schedule.giveUpTime)]
  )
  return updated ? 1 : 0
}

export async function getKickoffRows(
  pg: SupabaseDirectClient,
  kind: KickoffPlanKind,
  where: {
    contractIds?: string[]
    ids?: number[]
    runnable?: boolean
    // Rows that want a person, kicking off after this: terminal errors and
    // finished withdrawals whose result is flagged for attention.
    attentionSince?: number
  }
): Promise<KickoffActionRow[]> {
  return pg.map(
    `select * from ${KICKOFF_TABLES[kind]}
     where ($1::text[] is null or contract_id = any($1))
       and ($2::bigint[] is null or id = any($2))
       and (not $3 or state in ('planned', 'failed'))
       and ($4::timestamptz is null or (kickoff_time > $4
         and (state = 'needs_attention' or result -> 'attention' = 'true'::jsonb)))
     order by contract_id, action, cycle, seq`,
    [
      where.contractIds ?? null,
      where.ids ?? null,
      where.runnable ?? false,
      where.attentionSince === undefined ? null : iso(where.attentionSince),
    ],
    (r: Row<'sports_kickoff_liquidity_actions'>) => convertKickoffRow(kind, r)
  )
}

// Keeps both plans' rows for every game in scope whose controls are on: a
// withdrawal for each market whose amount left at kickoff is set, and in the
// dry-run plan a hypothetical ante for a legacy Odds market of a
// competition with auto-add on, opened under its ante on a good line. Rows
// that can still run are rescheduled, earlier only, and keep the controls
// as they are now for the reports.
//
// Each write is a short transaction of its own (`write`; a run's is bounded
// by what is left of it and rolled back once the run is abandoned): an
// insert's foreign-key check takes its market's row FOR KEY SHARE until
// commit, which bets wait behind, so none is held past its own row.
//
// A first withdrawal is never planned for a game already under way or
// within WITHDRAW_LEAD_MS of its kickoff (the one it follows): a league or
// competition switched on mid-slate leaves the games in play alone. A
// withdrawal paid after kickoff (an incident) is only ever one planned
// before kickoff and delayed by an outage or a hold.
export async function planKickoffActions(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  opts: {
    write?: <T>(fn: (tx: SupabaseDirectClient) => Promise<T>) => Promise<T>
  } = {}
): Promise<{ markets: number; inserted: number; rescheduled: number }> {
  const write =
    opts.write ?? (<T>(fn: (tx: SupabaseDirectClient) => Promise<T>) => fn(pg))
  const now = ctx.now()
  const markets = await findKickoffMarketsInScope(pg, ctx.houseId, now)
  let inserted = 0
  let rescheduled = 0
  const valid = markets.filter((m) => Number.isFinite(m.kickoffTime))
  const byContract = (rows: KickoffActionRow[]) => groupBy(rows, 'contractId')
  const ids = valid.map((m) => m.id)
  const existing = {
    live: byContract(await getKickoffRows(pg, 'live', { contractIds: ids })),
    'dry-run': byContract(
      await getKickoffRows(pg, 'dry-run', { contractIds: ids })
    ),
  }
  const modes = valid.length > 0 ? await readKickoffModes(pg) : []
  const leagueKeeps = valid.some((m) => m.provider === 'bdl')
    ? await readKickoffLeagueKeepAmounts(pg)
    : new Map<string, number>()
  const plans = new Map<string, KickoffRowPlan>()
  for (const m of valid) {
    const market = { kickoffTime: m.kickoffTime, closeTime: m.closeTime }
    const policy = getKickoffPolicy({
      provider: m.provider,
      cap: ctx.cap,
      rows: modes,
      competitionId: m.provider === 'odds' ? m.competitionId : undefined,
      contractId: m.id,
      kickoffTime: m.kickoffTime,
      leagueKeepAmount: m.leagueKey
        ? leagueKeeps.get(m.leagueKey) ?? null
        : null,
    })
    const target = policy.withdrawTo
    const plan: KickoffRowPlan = {
      provider: m.provider,
      competitionId: m.competitionId,
      sportKey: m.sportKey,
      ...(m.leagueKey ? { leagueKey: m.leagueKey } : {}),
      eventId: m.eventId,
      question: m.question,
      openingBookCount: m.openingBookCount ?? null,
      openingAnte: m.openingAnte,
      ...(target === undefined ? {} : { withdrawTo: target, target }),
    }
    plans.set(m.id, plan)
    // Not once the game is under way, or about to be.
    const beforeKickoff = m.kickoffTime - now > WITHDRAW_LEAD_MS
    // One market's failed write is logged and the rest are planned: with
    // no plan made inside WITHDRAW_LEAD_MS of kickoff, a market skipped
    // until then would never be.
    try {
      for (const kind of ['live', 'dry-run'] as const) {
        const rows = existing[kind][m.id] ?? []
        if (
          target !== undefined &&
          beforeKickoff &&
          !rows.some((r) => r.action === 'withdraw')
        )
          inserted += await write((tx) =>
            insertKickoffRow(tx, kind, {
              contractId: m.id,
              action: 'withdraw',
              seq: 1,
              kickoffTime: m.kickoffTime,
              schedule: initialKickoffSchedule('withdraw', market, now),
              plan,
            })
          )
        if (
          kind === 'dry-run' &&
          policy.provider === 'odds' &&
          policy.autoAdd &&
          m.openingAnte < policy.addAnte &&
          isGoodLine(m.openingBookCount) &&
          beforeKickoff &&
          !rows.some((r) => r.action === 'ante')
        )
          inserted += await write((tx) =>
            insertKickoffRow(tx, kind, {
              contractId: m.id,
              action: 'ante',
              seq: 1,
              kickoffTime: m.kickoffTime,
              schedule: initialKickoffSchedule('ante', market, now),
              plan: { ...plan, addAnte: policy.addAnte },
            })
          )
      }
    } catch (err) {
      if (err instanceof KickoffRunStopped) throw err
      log.warn(
        `${KICKOFF_LOG_PREFIX} planning ${m.id} failed; the rest are planned: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }
  }
  // Reschedule what can still run, from the rows as they are now.
  for (const kind of ['live', 'dry-run'] as const) {
    const rows = byContract(
      await getKickoffRows(pg, kind, { contractIds: ids, runnable: true })
    )
    for (const m of valid) {
      try {
        const market = { kickoffTime: m.kickoffTime, closeTime: m.closeTime }
        const list = rows[m.id] ?? []
        const withdrawals = list.filter((r) => r.action === 'withdraw')
        const current = plans.get(m.id)
        for (const r of withdrawals) {
          const s = scheduleFor('withdraw', r, market)
          if (!sameKickoffSchedule(s, r))
            rescheduled += await write((tx) =>
              rescheduleKickoffRow(tx, kind, r.id, s)
            )
          // The controls as they are now, for the reports: written only when
          // they differ, a market that takes no part keeping no amount (no
          // key, never a null that would differ from none every tick).
          const same = (a: unknown, b: unknown) =>
            (a ?? undefined) === (b ?? undefined)
          if (
            current &&
            !(
              same(r.plan.withdrawTo, current.withdrawTo) &&
              same(r.plan.target, current.target) &&
              same(r.plan.openingAnte, current.openingAnte)
            )
          )
            await write((tx) =>
              tx.none(
                `update ${KICKOFF_TABLES[kind]}
               set plan = (plan - 'withdrawTo' - 'target' - 'openingAnte')
                 || $2::jsonb,
                 updated_time = now()
               where id = $1 and state in ('planned', 'failed')`,
                [
                  r.id,
                  JSON.stringify({
                    openingAnte: current.openingAnte,
                    ...(current.withdrawTo === undefined
                      ? {}
                      : {
                          withdrawTo: current.withdrawTo,
                          target: current.target,
                        }),
                  }),
                ]
              )
            )
        }
        // A hypothetical ante's give-up follows its withdrawal's due time.
        const first = withdrawals.find((r) => r.seq === 1)
        const withdrawalDue = first
          ? scheduleFor('withdraw', first, market).dueTime
          : undefined
        for (const r of list.filter((x) => x.action === 'ante')) {
          const s = scheduleFor('ante', r, market, withdrawalDue)
          if (!sameKickoffSchedule(s, r))
            rescheduled += await write((tx) =>
              rescheduleKickoffRow(tx, kind, r.id, s)
            )
        }
      } catch (err) {
        if (err instanceof KickoffRunStopped) throw err
        log.warn(
          `${KICKOFF_LOG_PREFIX} rescheduling ${m.id} failed; the rest go on: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      }
    }
  }
  return { markets: valid.length, inserted, rescheduled }
}

// ─── Due work ────────────────────────────────────────────────────────────────

export async function findDueKickoffWork(
  pg: SupabaseDirectClient,
  now: number
): Promise<KickoffDueWork[]> {
  const due: KickoffDueWork[] = []
  for (const kind of ['live', 'dry-run'] as const)
    due.push(
      ...(await pg.map(
        `select id, contract_id, action, due_time, state, updated_time
         from ${KICKOFF_TABLES[kind]}
         where state in ('planned', 'failed')
           and due_time <= $1
           and give_up_time > $1
           and (next_attempt_time is null or next_attempt_time <= $1)
         order by action = 'withdraw' desc, due_time`,
        [iso(now)],
        (r: {
          id: number
          contract_id: string
          action: string
          due_time: string
          state: string
          updated_time: string
        }): KickoffDueWork => ({
          kind,
          id: Number(r.id),
          contractId: r.contract_id,
          action: r.action as KickoffAction,
          dueTime: new Date(r.due_time).getTime(),
          ...(r.state === 'failed'
            ? { lastFailedTime: new Date(r.updated_time).getTime() }
            : {}),
        })
      ))
    )
  return orderKickoffWork(due)
}

// ─── Failures, emergencies, follow-ups ───────────────────────────────────────

// An attempt that errored before its commit: recorded by a short
// transaction of its own, only on a row that can still run, so it never
// overwrites a winner's done, retained, skipped or needs_attention.
export async function recordKickoffFailure(
  pg: SupabaseDirectClient,
  kind: KickoffPlanKind,
  id: number,
  error: string,
  nextAttemptTime: number | undefined,
  planPatch: KickoffRowPlan = {}
) {
  return pg.oneOrNone<{ id: number }>(
    `update ${KICKOFF_TABLES[kind]}
     set attempts = attempts + 1,
         last_error = $2,
         state = 'failed',
         next_attempt_time = $3,
         plan = plan || $4::jsonb,
         updated_time = now()
     where id = $1
       and state in ('planned', 'failed')
     returning id`,
    [
      id,
      error.slice(0, 2000),
      nextAttemptTime === undefined ? null : iso(nextAttemptTime),
      JSON.stringify(planPatch),
    ]
  )
}

// A final outcome reached outside the money's transaction (a refusal that
// won't change, a mismatch the transaction rolled back): the same guard.
export async function finishKickoffRow(
  pg: SupabaseDirectClient,
  kind: KickoffPlanKind,
  id: number,
  state: 'skipped' | 'needs_attention',
  reason: string,
  result: unknown = {}
) {
  return pg.oneOrNone<{ id: number }>(
    `update ${KICKOFF_TABLES[kind]}
     set state = $2,
         last_error = $3,
         result = $4::jsonb,
         finished_time = now(),
         updated_time = now()
     where id = $1
       and state in ('planned', 'failed')
     returning id`,
    [
      id,
      state,
      reason.slice(0, 2000),
      JSON.stringify({ reason, ...(result as object) }),
    ]
  )
}

// An emergency trigger on a market's funded withdrawals that can still run,
// in both plans: due at the observed time, whatever kickoff the market
// stores. It waits for an executor holding the row, and does nothing once
// the withdrawal is done.
export async function setKickoffEmergency(
  pg: SupabaseDirectClient,
  args: {
    contractId: string
    reason: string
    observedTime: number
    detail?: unknown
    kinds?: KickoffPlanKind[]
  }
) {
  let updated = 0
  for (const kind of args.kinds ?? (['live', 'dry-run'] as const)) {
    const rows = await pg.map(
      `update ${KICKOFF_TABLES[kind]}
       set emergency_reason = coalesce(emergency_reason, $2),
           emergency_observed_time = least(
             coalesce(emergency_observed_time, $3), $3),
           emergency_detail = coalesce(emergency_detail, $4::jsonb),
           due_time = least(due_time, $3),
           updated_time = now()
       where contract_id = $1
         and action = 'withdraw'
         and state in ('planned', 'failed')
       returning id`,
      [
        args.contractId,
        args.reason,
        iso(args.observedTime),
        JSON.stringify(args.detail ?? null),
      ],
      (r: { id: number }) => r.id
    )
    updated += rows.length
  }
  return updated
}

// A follow-up withdrawal after the one numbered `afterSeq`: a new live row
// with the next seq and its own key, due now and given up at close. The
// predecessor must be finished (done, retained, skipped or needs_attention),
// so a follow-up never runs beside a withdrawal that can still run. A retry
// against the same predecessor returns the follow-up already made instead
// of making another. The finished rows are never reused.
export async function addKickoffFollowUp(
  pg: SupabaseDirectClient,
  contractId: string,
  afterSeq: number,
  now: number
): Promise<{ key: string; created: boolean }> {
  return pg.tx(async (tx) => {
    await tx.oneOrNone(`select 1 from contracts where id = $1 for update`, [
      contractId,
    ])
    const rows = await tx.manyOrNone<{
      seq: number
      state: string
      kickoff_time: string
      plan: KickoffRowPlan
      emergency_reason: string | null
      emergency_observed_time: string | null
      emergency_detail: unknown
    }>(
      `select seq, state, kickoff_time, plan, emergency_reason,
         emergency_observed_time, emergency_detail
       from sports_kickoff_liquidity_actions
       where contract_id = $1 and action = 'withdraw' and cycle = 1
       order by seq`,
      [contractId]
    )
    const key = (seq: number) =>
      kickoffActionKey('live', contractId, 'withdraw', 1, seq)
    if (rows.some((r) => r.seq === afterSeq + 1))
      return { key: key(afterSeq + 1), created: false }
    const last = rows[rows.length - 1]
    if (!last || last.seq !== afterSeq)
      throw new Error(
        `${contractId}'s last kickoff withdrawal is ${
          last ? `seq ${last.seq}` : 'missing'
        }, not seq ${afterSeq}`
      )
    if ((RUNNABLE_KICKOFF_STATES as string[]).includes(last.state))
      throw new Error(
        `${contractId}'s withdrawal ${afterSeq} is still ${last.state}: a follow-up waits until it has finished`
      )
    const contract = await getContract(tx, contractId)
    if (!contract) throw new Error(`${contractId} not found`)
    const seq = afterSeq + 1
    // The earliest start known to every withdrawal before it, so a payment
    // after a start the provider confirmed is late here too.
    const knownStart = Math.min(
      ...rows.map((r) =>
        rowEarliestKickoff({
          kickoffTime: new Date(r.kickoff_time).getTime(),
          emergencyReason: r.emergency_reason ?? undefined,
          emergencyObservedTime: ts(r.emergency_observed_time),
          emergencyDetail: r.emergency_detail ?? undefined,
          plan: r.plan ?? {},
        })
      ),
      ...[marketTimes(contract).kickoffTime].filter(Number.isFinite)
    )
    await insertKickoffRow(tx, 'live', {
      contractId,
      action: 'withdraw',
      seq,
      kickoffTime: new Date(last.kickoff_time).getTime(),
      schedule: {
        dueTime: now,
        giveUpTime: contract.closeTime ?? now,
      },
      plan: {
        ...last.plan,
        followUp: true,
        namedAmount: undefined,
        namedAmountUsed: undefined,
        wanted: undefined,
        ...(Number.isFinite(knownStart) ? { knownStart } : {}),
      },
    })
    return { key: key(seq), created: true }
  })
}

// ─── Execution ───────────────────────────────────────────────────────────────

export type KickoffOutcome = {
  kind: KickoffPlanKind
  id: number
  contractId?: string
  action?: KickoffAction
  state:
    | KickoffActionState
    // Not done this time, and still planned: held by a switch, not due
    // under the locks, or no longer runnable (another attempt finished it).
    | 'held'
    | 'waiting'
    | 'not-runnable'
  detail?: string
  incident?: boolean
  result?: unknown
  postCommitError?: string
}

// A refusal or a mismatch inside the transaction: thrown, so everything the
// attempt wrote rolls back, and recorded afterwards.
class KickoffAttemptError extends Error {
  constructor(
    message: string,
    readonly final?: 'needs_attention',
    readonly planPatch: KickoffRowPlan = {},
    readonly detail: unknown = {}
  ) {
    super(message)
  }
}

// A transaction waits at most 5 s for a lock and 20 s for a statement, and
// never past what is left of the run.
const lockTimeouts = (tx: SupabaseTransaction, ctx: KickoffContext) => {
  const left =
    ctx.deadline === undefined ? Infinity : ctx.deadline - ctx.now() - 1_000
  const statement = Math.max(1_000, Math.min(20_000, left))
  const lock = Math.max(500, Math.min(5_000, statement))
  return tx.none(
    `set local lock_timeout = ${Math.floor(
      lock
    )}; set local statement_timeout = ${Math.floor(statement)}`
  )
}

const readLiquidities = (tx: SupabaseTransaction, contractId: string) =>
  tx.map(
    `select * from contract_liquidity where contract_id = $1`,
    [contractId],
    convertLiquidity
  )

const isLinkedMulti2 = (contract: Contract): contract is CPMMMultiContract =>
  isMultiCpmm(contract) &&
  contract.mechanism === 'cpmm-multi-2' &&
  !!contract.shouldAnswersSumToOne

const marketTimes = (contract: Contract) => ({
  kickoffTime: Date.parse(
    (contract as Contract & { sportsStartTimestamp?: string })
      .sportsStartTimestamp ?? ''
  ),
  closeTime: contract.closeTime ?? 0,
})

// What stops a market from being withdrawn from at all: the action is
// skipped.
const unwithdrawable = (contract: Contract) =>
  contract.isResolved
    ? contract.resolution === 'CANCEL'
      ? 'N/A'
      : 'resolved'
    : contract.deleted
    ? 'deleted'
    : !isLinkedMulti2(contract)
    ? 'not linked cpmm-multi-2'
    : undefined

// What a finished row records: its outcome, with the build's code switches
// that were off (an outcome is read against the build that reached it).
// Every finish goes through it: the executor's, and the give-up sweep's.
const kickoffResultRecord = (switchesOff: string[], result: unknown) => ({
  switchesOff,
  ...(result && typeof result === 'object' ? result : {}),
})

const setRowState = async (
  tx: SupabaseTransaction,
  row: KickoffActionRow,
  state: KickoffActionState,
  result: unknown,
  now: number,
  extra: { plannedAmount?: number; lastError?: string } = {}
) => {
  await tx.none(
    `update ${KICKOFF_TABLES[row.kind]}
     set state = $2,
         result = $3::jsonb,
         finished_time = $4,
         attempts = attempts + 1,
         planned_amount = coalesce($5, planned_amount),
         last_error = $6,
         updated_time = now()
     where id = $1`,
    [
      row.id,
      state,
      JSON.stringify(kickoffResultRecord(row.switchesOff ?? [], result)),
      iso(now),
      extra.plannedAmount ?? null,
      extra.lastError ?? null,
    ]
  )
}

const writeSchedule = (
  tx: SupabaseTransaction,
  row: KickoffActionRow,
  s: KickoffSchedule
) =>
  tx.none(
    `update ${KICKOFF_TABLES[row.kind]}
     set due_time = $2, give_up_time = $3, updated_time = now()
     where id = $1`,
    [row.id, iso(s.dueTime), iso(s.giveUpTime)]
  )

// Step 1 to 3 of the protocol, shared by every action: the market's row
// lock (for a withdrawal), then the action's row lock; stop unless it can
// still run; the schedule repaired under the locks; stop unless it is due.
// The statement that takes the switch's tables in share mode (its rows and
// the BALLDONTLIE leagues' settings): the admin setters' writes wait for
// it, and it waits for theirs.
export const KICKOFF_SWITCH_LOCK_SQL = `lock table sports_kickoff_liquidity_modes, sports_creation_settings in share mode`

// The earliest a row's game is known to start, from the row: its seeded
// kickoff, the one the market stores, an emergency trigger's observed start
// or listed time, and what a follow-up inherited.
const rowEarliestKickoff = (row: {
  kickoffTime: number
  emergencyReason?: string
  emergencyObservedTime?: number
  emergencyDetail?: unknown
  plan: KickoffRowPlan
  storedKickoff?: number
}) => {
  const listed = (
    row.emergencyDetail as { commence_time?: unknown } | undefined
  )?.commence_time
  return getEarliestKnownKickoff({
    seededKickoff: row.kickoffTime,
    storedKickoff: row.storedKickoff,
    emergencyReason: row.emergencyReason,
    emergencyObservedTime: row.emergencyObservedTime,
    providerListedStart:
      row.emergencyReason === 'moved earlier' && typeof listed === 'string'
        ? Date.parse(listed)
        : undefined,
    knownStart: row.plan.knownStart,
  })
}

const lockAndCheck = async (
  tx: SupabaseTransaction,
  ctx: KickoffContext,
  kind: KickoffPlanKind,
  id: number,
  opts: { lockMarket: boolean; lockSwitch?: boolean }
): Promise<
  | { stop: KickoffOutcome }
  | {
      row: KickoffActionRow
      contract: Contract
      now: number
      // The earliest the game is known to start: what lateness is measured
      // from.
      earliestKickoff: number
      stop?: undefined
    }
> => {
  await lockTimeouts(tx, ctx)
  // A SERIALIZABLE transaction's snapshot is taken by its first query, so
  // the switch's table is locked before any: a change to the switch that
  // commits while this waits (for this lock or the market's) is seen, and
  // one made after waits until this commits.
  if (opts.lockSwitch) await tx.none(KICKOFF_SWITCH_LOCK_SQL)
  const head = await tx.oneOrNone<{ contract_id: string }>(
    `select contract_id from ${KICKOFF_TABLES[kind]} where id = $1`,
    [id]
  )
  if (!head)
    return {
      stop: { kind, id, state: 'not-runnable', detail: 'no such action' },
    }
  if (opts.lockMarket) {
    // The market's row, then its answers' rows, as the withdrawal core
    // takes them: nothing that writes either can change what is read.
    await tx.oneOrNone(`select 1 from contracts where id = $1 for update`, [
      head.contract_id,
    ])
    await tx.manyOrNone(
      `select 1 from answers where contract_id = $1 order by id for update`,
      [head.contract_id]
    )
  }
  const raw = await tx.oneOrNone<Row<'sports_kickoff_liquidity_actions'>>(
    `select * from ${KICKOFF_TABLES[kind]} where id = $1 for update`,
    [id]
  )
  if (!raw)
    return {
      stop: { kind, id, state: 'not-runnable', detail: 'no such action' },
    }
  const row = convertKickoffRow(kind, raw)
  row.switchesOff = getKickoffSwitchesOff(ctx.switches)
  const base = { kind, id, contractId: row.contractId, action: row.action }
  if (!RUNNABLE_KICKOFF_STATES.includes(row.state))
    return { stop: { ...base, state: 'not-runnable', detail: row.state } }
  await ctx.hooks?.afterLocks?.(kind, id)

  const contract = await getContract(tx, row.contractId)
  if (!contract) {
    await setRowState(tx, row, 'skipped', { reason: 'deleted' }, ctx.now())
    return { stop: { ...base, state: 'skipped', detail: 'deleted' } }
  }
  // Before the schedule: resolving a market closes it, which would read as
  // past give-up.
  const skip = unwithdrawable(contract)
  if (skip) {
    await setRowState(tx, row, 'skipped', { reason: skip }, ctx.now())
    return { stop: { ...base, state: 'skipped', detail: skip } }
  }
  const now = ctx.now()
  const market = marketTimes(contract)
  let schedule: KickoffSchedule = row
  if (Number.isFinite(market.kickoffTime)) {
    const withdrawalDue =
      row.action === 'ante'
        ? (
            await tx.oneOrNone<{ due_time: string }>(
              `select due_time from ${KICKOFF_TABLES[kind]}
               where contract_id = $1 and action = 'withdraw' and cycle = 1
                 and seq = 1`,
              [row.contractId]
            )
          )?.due_time
        : undefined
    schedule = scheduleFor(
      row.action,
      row,
      market,
      withdrawalDue ? new Date(withdrawalDue).getTime() : undefined
    )
    if (!sameKickoffSchedule(schedule, row)) {
      await writeSchedule(tx, row, schedule)
      row.dueTime = schedule.dueTime
      row.giveUpTime = schedule.giveUpTime
    }
  }
  if (now >= schedule.giveUpTime) {
    const [state, reason] =
      row.action === 'withdraw'
        ? (['needs_attention', 'past give-up time'] as const)
        : (['skipped', 'too late'] as const)
    await setRowState(tx, row, state, { reason }, now, { lastError: reason })
    if (state === 'needs_attention')
      log.error(
        `${KICKOFF_LOG_PREFIX} ${row.kind} ${row.action} ${row.contractId} gave up at close: ${reason}`
      )
    return { stop: { ...base, state, detail: reason } }
  }
  if (!isKickoffActionDue({ ...schedule, nextAttemptTime: undefined }, now))
    return { stop: { ...base, state: 'waiting', detail: 'not due' } }
  const earliestKickoff = rowEarliestKickoff({
    ...row,
    storedKickoff: market.kickoffTime,
  })
  return { row, contract, now, earliestKickoff }
}

// The real market as the plan reads it under the locks.
const readWithdrawalState = async (
  tx: SupabaseTransaction,
  contract: Contract,
  houseId: string
) => {
  const liquidities = await readLiquidities(tx, contract.id)
  const largestPosition = await getProvidersLargestPosition(
    tx,
    contract.id,
    uniq(liquidities.map((l) => l.userId))
  )
  return {
    liquidities,
    state: { contract, liquidities, userId: houseId, largestPosition },
  }
}

const refusalSummary = (r: LiquidityWithdrawalRefusal) => ({
  code: r.code,
  message: r.message,
  ...(r.mostWithdrawable === undefined
    ? {}
    : { mostWithdrawable: r.mostWithdrawable }),
})

// What a decision says about a market, for a result: the amounts by
// provider, without the pools.
const decisionSummary = (d: KickoffWithdrawalDecision) =>
  d.kind === 'withdraw' || d.kind === 'breach'
    ? {
        kind: d.kind,
        amount: d.plan.amountPlanned,
        wanted: d.evaluation.wanted,
        mostWithdrawable: d.plan.mostWithdrawable,
        pendingTaken: d.plan.pendingTaken,
        poolAmount: d.plan.poolAmount,
        worstCase: d.plan.worstCasePayout,
        binds: d.plan.binds,
        credits: Object.fromEntries(
          d.plan.providers.map((p) => [p.userId, p.credit])
        ),
        ownPending: Object.fromEntries(
          d.plan.providers.map((p) => [p.userId, p.ownPending])
        ),
        cappedBy: d.plan.heldBack.providers,
        ...(d.kind === 'breach' ? { breaches: d.breaches } : {}),
      }
    : d.kind === 'retained'
    ? { kind: d.kind, ...d.result }
    : { kind: d.kind, refusal: refusalSummary(d.refusal) }

// A live withdrawal (§3.4): one SERIALIZABLE transaction that locks the
// market and the action, rechecks everything, plans, runs the circuit
// breakers, withdraws through the shared core with the action's key, checks
// what it wrote against the plan and records the complete result. Nothing
// is written unless all of it commits together.
async function executeLiveWithdrawal(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  id: number
): Promise<KickoffOutcome> {
  const kind: KickoffPlanKind = 'live'
  let postCommit: (() => Promise<void>) | undefined
  const outcome = await transactWithRetries(
    pg,
    3,
    async (tx): Promise<KickoffOutcome> => {
      postCommit = undefined
      const checked = await lockAndCheck(tx, ctx, kind, id, {
        lockMarket: true,
        lockSwitch: true,
      })
      if (checked.stop) return checked.stop
      const { row, contract, now, earliestKickoff } = checked
      const base = { kind, id, contractId: row.contractId, action: row.action }
      if (row.action !== 'withdraw') {
        await setRowState(
          tx,
          row,
          'needs_attention',
          {
            reason: 'the live plan has no antes',
          },
          now
        )
        return {
          ...base,
          state: 'needs_attention',
          detail: 'ante in live plan',
        }
      }

      // Step 2: a provision with this key means something wrote outside
      // the protocol.
      const keyed = await tx.oneOrNone(
        `select liquidity_id from contract_liquidity
         where contract_id = $1 and data ->> 'kickoffActionKey' = $2 limit 1`,
        [row.contractId, row.idempotencyKey]
      )
      if (keyed) {
        const reason = `the ledger already has a provision with ${row.idempotencyKey}`
        await setRowState(tx, row, 'needs_attention', { reason }, now, {
          lastError: reason,
        })
        log.error(`${KICKOFF_LOG_PREFIX} ${reason}; not withdrawing again`)
        return { ...base, state: 'needs_attention', detail: reason }
      }

      // Step 3: the market, its funding and the switches, under the locks.
      const skip = unwithdrawable(contract)
      if (skip) {
        await setRowState(tx, row, 'skipped', { reason: skip }, now)
        return { ...base, state: 'skipped', detail: skip }
      }
      const { liquidities, state } = await readWithdrawalState(
        tx,
        contract,
        ctx.houseId
      )
      // The market's controls, under the switch's lock: the share to
      // withdraw, and the mode for every kickoff it has followed.
      const policy = await readKickoffPolicy(
        tx,
        ctx,
        row,
        contract,
        earliestKickoff
      )
      if (!policy)
        return { ...base, state: 'held', detail: "the switch can't be read" }
      const terms = getKickoffWithdrawalTerms(policy, liquidities, ctx.houseId)
      if (!terms.ok) {
        await setRowState(tx, row, 'skipped', { reason: terms.reason }, now)
        return { ...base, state: 'skipped', detail: terms.reason }
      }
      const held = kickoffLiveWithdrawalHeldBy(policy.mode, ctx.switches)
      if (held) return { ...base, state: 'held', detail: held }

      // Step 4: the plan, from the locked state: down to the opening ante
      // less the share withdrawn, the house credited no more than it.
      const named =
        row.plan.namedAmount !== undefined && !row.plan.namedAmountUsed
          ? row.plan.namedAmount
          : undefined
      const request: LiquidityWithdrawalRequest =
        named !== undefined ? { amount: named } : kickoffIntent(terms.target)
      const decision = evaluateKickoffWithdrawal({
        state,
        switches: ctx.switches,
        buildSwitches: ctx.switches,
        request,
        wanted: named !== undefined ? row.plan.wanted : undefined,
        target: terms.target,
        budget: terms.openingAnte,
      })
      const recorded = {
        provider: policy.provider,
        withdrawTo: terms.target,
        openingAnte: terms.openingAnte,
      }
      const incident = isKickoffPaymentLate(earliestKickoff, ctx.now())
      // A refusal's named amount on a row from before the amount first
      // wanted was kept: what it falls short of can't be told, so it needs
      // attention whether it ends done or retained.
      const wantedUnknown = named !== undefined && row.plan.wanted === undefined
      switch (decision.kind) {
        case 'skip':
          await setRowState(
            tx,
            row,
            'skipped',
            {
              reason: decision.reason,
              refusal: refusalSummary(decision.refusal),
            },
            now
          )
          return { ...base, state: 'skipped', detail: decision.reason }
        case 'attention':
          await setRowState(
            tx,
            row,
            'needs_attention',
            {
              reason: decision.reason,
              refusal: refusalSummary(decision.refusal),
            },
            now,
            { lastError: decision.refusal.message }
          )
          log.error(
            `${KICKOFF_LOG_PREFIX} needs attention: ${row.contractId} ${decision.refusal.code}: ${decision.refusal.message}`
          )
          return { ...base, state: 'needs_attention', detail: decision.reason }
        case 'error':
          // What the intent asked for is kept with the named amount, so the
          // retry that withdraws less still knows how much it fell short.
          throw new KickoffAttemptError(
            `${decision.refusal.code}: ${decision.refusal.message}`,
            undefined,
            namedPatch(row, decision.refusal, decision.refusal.amountAsked)
          )
        case 'retained': {
          const result = {
            ...decision.result,
            ...recorded,
            // The house's net in the market, kept on the row for the
            // alert: a run that lost the commit's reply raises it from the
            // stored result (see executeKickoffAction).
            houseNet: getProviderNet(liquidities, ctx.houseId),
            ...(wantedUnknown ? { wantedUnknown: true } : {}),
            ...(incident ? { incident: true } : {}),
          }
          await setRowState(tx, row, 'retained', result, now, {
            plannedAmount: 0,
          })
          return {
            ...base,
            state: 'retained',
            detail: decision.result.reason,
            result,
          }
        }
        case 'breach': {
          const result = {
            reason: 'circuit breaker',
            ...decisionSummary(decision),
          }
          await setRowState(tx, row, 'needs_attention', result, now, {
            lastError: decision.breaches.join('; '),
          })
          log.error(
            `${KICKOFF_LOG_PREFIX} circuit breaker on ${
              row.contractId
            }: ${decision.breaches.join('; ')}; nothing withdrawn`
          )
          return {
            ...base,
            state: 'needs_attention',
            detail: 'circuit breaker',
          }
        }
        case 'withdraw':
          break
      }

      // Step 5: the withdrawal through the shared core, in this
      // transaction, with the action's key on every row it writes. Only in
      // live or drain, with both code switches on: never in a dry run.
      assertKickoffMovesMana(policy.mode, ctx.switches)
      const written: LiquidityWithdrawalWritten | LiquidityWithdrawalRefused =
        await removeContractLiquidityInTx(tx, {
          contractId: row.contractId,
          userId: ctx.houseId,
          request: decision.request,
          provisionData: { kickoffActionKey: row.idempotencyKey },
          // As the decision planned it (evaluateKickoffWithdrawal).
          switches: withKickoffPoolFloor(ctx.switches),
        })
      if (!written.ok) {
        if (written.code === 'already-withdrawn')
          throw new KickoffAttemptError(written.message, 'needs_attention')
        throw new KickoffAttemptError(
          `the withdrawal refused: ${written.code}: ${written.message}`,
          undefined,
          namedPatch(row, written, decision.evaluation.wanted)
        )
      }
      const differences = compareKickoffWritten(decision.plan, written)
      if (differences.length > 0)
        throw new KickoffAttemptError(
          `the withdrawal wrote other amounts than its plan: ${differences.join(
            '; '
          )}`,
          'needs_attention'
        )

      // Step 6: done, with the complete result, in the same transaction.
      const built = buildKickoffWithdrawalResult({
        plan: decision.plan,
        evaluation: decision.evaluation,
        poolsBefore: poolsOf(contract as CPMMMultiContract),
        liquidities,
        houseId: ctx.houseId,
        written: written.providers,
        // Lateness by the clock once the money has moved, against the
        // earliest the game is known to start.
        kickoffTime: earliestKickoff,
        finishedTime: ctx.now(),
      })
      // The amount a refusal named: capped, by what the refusal said. The
      // evaluation kept the amount first wanted (row.plan.wanted), so the
      // shortfall is against that, and attention is decided after this cap,
      // not before it: a big shortfall here is an email. A row named before
      // the amount wanted was kept has no shortfall to tell, so it needs
      // attention rather than reading as none (wantedUnknown, above).
      const final =
        named === undefined
          ? built
          : {
              ...built,
              capped: true,
              reason:
                built.reason ??
                `named by the withdrawal (${row.lastError ?? 'refused'})`,
            }
      const result = {
        ...final,
        ...recorded,
        ...(wantedUnknown ? { wantedUnknown: true } : {}),
        attention: wantedUnknown || isKickoffAttention(final),
      }
      await setRowState(tx, row, 'done', result, ctx.now(), {
        plannedAmount: decision.plan.amountPlanned,
      })
      await ctx.hooks?.beforeCommit?.(kind, id)
      postCommit = written.postCommit
      return {
        ...base,
        state: 'done',
        result,
        incident: result.incident,
        detail: describeWithdrawal(result),
      }
    },
    { mode: SERIAL_MODE, tag: 'sports-kickoff-liquidity' }
  )
  await ctx.hooks?.afterCommit?.(kind, id)
  // Step 7: broadcasts and notifications, after the commit. A failure is
  // kept apart and never changes the state.
  if (postCommit) {
    try {
      await postCommit()
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      outcome.postCommitError = message
      await pg.none(
        `update ${KICKOFF_TABLES[kind]}
         set result = result || jsonb_build_object('postCommitError', $2::text)
         where id = $1`,
        [id, message.slice(0, 2000)]
      )
      log.error(
        `${KICKOFF_LOG_PREFIX} after the withdrawal of ${id}: ${message}`
      )
    }
  }
  return outcome
}

// A refusal that names the most that passes: the next attempt withdraws
// that much, once. After that, never another named amount.
const namedPatch = (
  row: KickoffActionRow,
  refusal: LiquidityWithdrawalRefusal,
  wanted?: number
): KickoffRowPlan => {
  if (row.plan.namedAmount !== undefined) return { namedAmountUsed: true }
  const most = refusal.mostWithdrawable
  return most !== undefined && Number.isFinite(most) && most >= MIN_WITHDRAWAL
    ? { namedAmount: most, ...(wanted === undefined ? {} : { wanted }) }
    : {}
}

const poolsOf = (contract: CPMMMultiContract) =>
  Object.fromEntries(
    contract.answers.map((a) => [
      a.id,
      { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p ?? 0.5 },
    ])
  )

const money = (x: number) => `Ṁ${(Math.round(x * 100) / 100).toFixed(2)}`

const describeWithdrawal = (r: {
  amount: number
  pendingTaken: number
  poolAmount: number
  mostWithdrawable: number
  houseCredit: number
  cappedBy: { userId: string; excess: number }[]
  capped: boolean
  reason?: string
}) =>
  `withdrew ${money(r.amount)} (pending ${money(r.pendingTaken)}, pools ${money(
    r.poolAmount
  )}; most ${money(r.mostWithdrawable)}), house ${money(r.houseCredit)}${
    r.capped ? `; capped by ${r.reason}` : ''
  }${
    r.cappedBy.length > 0
      ? `; net rule capped ${r.cappedBy
          .map((c) => `${c.userId} (${money(c.excess)} left in)`)
          .join(', ')}`
      : ''
  }`

// A dry-run withdrawal (§3.8): the plan on the real market as it is, as if
// funded and with both switches on; then, for a funded dry-run game, the
// same plan on its carried market, moved to the real prices first, and
// applied to it. Never touches mana.
async function executeDryRunWithdrawal(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  id: number
): Promise<KickoffOutcome> {
  const kind: KickoffPlanKind = 'dry-run'
  return transactWithRetries(
    pg,
    3,
    async (tx): Promise<KickoffOutcome> => {
      const checked = await lockAndCheck(tx, ctx, kind, id, {
        lockMarket: true,
      })
      if (checked.stop) return checked.stop
      const { row, contract, now, earliestKickoff } = checked
      const base = { kind, id, contractId: row.contractId, action: row.action }
      const skip = unwithdrawable(contract)
      if (skip) {
        await setRowState(tx, row, 'skipped', { reason: skip }, now)
        return { ...base, state: 'skipped', detail: skip }
      }
      const policy = await readKickoffPolicy(
        tx,
        ctx,
        row,
        contract,
        earliestKickoff
      )
      if (!policy)
        return { ...base, state: 'held', detail: "the switch can't be read" }
      // A market in the job waits for the switch; one whose share to
      // withdraw is 0 is skipped whatever it says.
      const held = !kickoffDryRunWithdrawalAllowed(policy.mode)
      const heldOutcome: KickoffOutcome = {
        ...base,
        state: 'held',
        detail: 'the admin switch is off',
      }

      const { liquidities, state } = await readWithdrawalState(
        tx,
        contract,
        ctx.houseId
      )
      const terms = getKickoffWithdrawalTerms(policy, liquidities, ctx.houseId)
      if (!terms.ok) {
        await setRowState(tx, row, 'skipped', { reason: terms.reason }, now)
        return { ...base, state: 'skipped', detail: terms.reason }
      }
      // What a live withdrawal would do on the real market now.
      const real = evaluateKickoffWithdrawal({
        state,
        switches: BOTH_ON,
        buildSwitches: ctx.switches,
        target: terms.target,
        budget: terms.openingAnte,
      })
      const realMarket = decisionSummary(real)
      const lateBy = now - row.dueTime
      const common = {
        switchesOff: getKickoffSwitchesOff(ctx.switches),
        provider: policy.provider,
        withdrawTo: terms.target,
        openingAnte: terms.openingAnte,
        realMarket,
        ranAt: now,
        secondsAfterDue: Math.round(lateBy / 1000),
        ...(isKickoffPaymentLate(earliestKickoff, now)
          ? {
              incident: true,
              secondsLate: Math.round((now - earliestKickoff) / 1000),
            }
          : {}),
      }
      // A market without a hypothetical ante is the live plan's own (what
      // it opened at is what it has): the dry run only reads what the live
      // withdrawal would do to it. One with a hypothetical ante withdraws
      // from its carried market.
      const ante = await tx.oneOrNone<{ state: string }>(
        `select state from ${KICKOFF_TABLES[kind]}
         where contract_id = $1 and action = 'ante' and cycle = 1`,
        [row.contractId]
      )
      if (ante?.state !== 'done') {
        if (held) return heldOutcome
        // A refusal that may pass on the next attempt is retried, as the
        // live plan retries it: never a terminal state.
        if (real.kind === 'error')
          throw new KickoffAttemptError(
            `${real.refusal.code}: ${real.refusal.message}`
          )
        // Funded for real: the live plan withdraws it; the dry run only
        // reads what that would be, and keeps its state: a breach or a
        // refusal is never done.
        const readState: KickoffActionState =
          real.kind === 'withdraw'
            ? 'done'
            : real.kind === 'retained'
            ? 'retained'
            : real.kind === 'skip'
            ? 'skipped'
            : 'needs_attention'
        await setRowState(
          tx,
          row,
          readState,
          { ...common, target: terms.target, fundedLive: true },
          now,
          {
            plannedAmount:
              real.kind === 'withdraw' ? real.plan.amountPlanned : 0,
          }
        )
        return {
          ...base,
          state: readState,
          detail: `the live plan's own; read only (${real.kind})`,
        }
      }
      if (held) return heldOutcome
      const carriedRow = await tx.oneOrNone<{
        hypothetical: KickoffCarriedMarket
      }>(
        `select hypothetical from ${CARRIED_TABLE} where contract_id = $1 for update`,
        [row.contractId]
      )
      if (!carriedRow) {
        await setRowState(
          tx,
          row,
          'needs_attention',
          {
            reason: 'no carried market for a done hypothetical ante',
            ...common,
          },
          now
        )
        return {
          ...base,
          state: 'needs_attention',
          detail: 'no carried market',
        }
      }
      const multi = contract as CPMMMultiContract
      const moved = moveKickoffCarriedMarket(
        carriedRow.hypothetical,
        Object.fromEntries(multi.answers.map((a) => [a.id, a.prob]))
      )
      const carriedState = getKickoffCarriedState(contract, moved, ctx.houseId)
      // The carried market opened at its auto-add ante: down to the amount
      // left at kickoff, as the real one.
      const carriedBudget = moved.budget ?? KICKOFF_BUDGET
      const carriedTarget = terms.target
      const decision = evaluateKickoffWithdrawal({
        state: carriedState,
        switches: BOTH_ON,
        buildSwitches: ctx.switches,
        target: carriedTarget,
        budget: carriedBudget,
      })
      const saveCarried = (c: KickoffCarriedMarket) =>
        tx.none(
          `update ${CARRIED_TABLE} set hypothetical = $2::jsonb, updated_time = now()
           where contract_id = $1`,
          [row.contractId, JSON.stringify(c)]
        )
      if (decision.kind === 'retained') {
        await saveCarried(moved)
        const result = {
          ...decision.result,
          ...common,
          carriedTraded: moved.traded,
        }
        await setRowState(tx, row, 'retained', result, now, {
          plannedAmount: 0,
        })
        log(
          `${KICKOFF_LOG_PREFIX} dry-run withdraw ${row.contractId} "${
            row.plan.question ?? ''
          }": retained (${decision.result.reason})`
        )
        return {
          ...base,
          state: 'retained',
          detail: decision.result.reason,
          result,
        }
      }
      if (decision.kind === 'error')
        throw new KickoffAttemptError(
          `${decision.refusal.code}: ${decision.refusal.message}`
        )
      if (decision.kind !== 'withdraw') {
        const result = {
          reason: decision.kind,
          carried: decisionSummary(decision),
          ...common,
        }
        if (decision.kind === 'skip') {
          await setRowState(tx, row, 'skipped', result, now)
          return { ...base, state: 'skipped', detail: decision.reason }
        }
        await setRowState(tx, row, 'needs_attention', result, now)
        log.error(
          `${KICKOFF_LOG_PREFIX} dry-run withdraw ${row.contractId}: ${decision.kind}`
        )
        return { ...base, state: 'needs_attention', detail: decision.kind }
      }
      const after = {
        ...applyKickoffPlanToCarried(moved, decision.plan, ctx.houseId, now),
        target: carriedTarget,
      }
      await saveCarried(after)
      const result = {
        ...buildKickoffWithdrawalResult({
          plan: decision.plan,
          evaluation: decision.evaluation,
          poolsBefore: Object.fromEntries(
            moved.answers.map((a) => [
              a.id,
              { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
            ])
          ),
          liquidities: carriedState.liquidities,
          houseId: ctx.houseId,
          written: [],
          kickoffTime: earliestKickoff,
          finishedTime: now,
        }),
        ...common,
        carriedTraded: moved.traded,
        cashAfter: after.cash,
      }
      await setRowState(tx, row, 'done', result, now, {
        plannedAmount: decision.plan.amountPlanned,
      })
      await ctx.hooks?.beforeCommit?.(kind, id)
      log(
        `${KICKOFF_LOG_PREFIX} dry-run withdraw ${row.contractId} "${
          row.plan.question ?? ''
        }": due ${iso(row.dueTime)}, ran ${iso(
          now
        )}; would ${describeWithdrawal(result)}`
      )
      return {
        ...base,
        state: 'done',
        detail: describeWithdrawal(result),
        result,
      }
    },
    { mode: SERIAL_MODE, tag: 'sports-kickoff-liquidity' }
  )
}

// A hypothetical ante (§3.8): the other Ṁ1,000 of the Ṁ2,000 a good-line
// market would have opened with, if the dry-run funding ledger accepts it.
// It records the line and the market as they are, and writes the carried
// market.
async function executeHypotheticalAnte(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  id: number
): Promise<KickoffOutcome> {
  const kind: KickoffPlanKind = 'dry-run'
  return transactWithRetries(
    pg,
    3,
    async (tx): Promise<KickoffOutcome> => {
      const checked = await lockAndCheck(tx, ctx, kind, id, {
        lockMarket: false,
      })
      if (checked.stop) return checked.stop
      const { row, contract, now } = checked
      const base = { kind, id, contractId: row.contractId, action: row.action }
      const skip = unwithdrawable(contract)
      if (skip) {
        await setRowState(tx, row, 'skipped', { reason: skip }, now)
        return { ...base, state: 'skipped', detail: skip }
      }
      const liquidities = await readLiquidities(tx, row.contractId)
      const policy = await readKickoffPolicy(tx, ctx, row, contract)
      if (!policy)
        return { ...base, state: 'held', detail: "the switch can't be read" }
      const realAnte = getKickoffOpeningAnte(liquidities, ctx.houseId)
      if (policy.provider !== 'odds' || !policy.autoAdd)
        return { ...base, state: 'held', detail: 'auto-add is off' }
      if (!(realAnte < policy.addAnte)) {
        await setRowState(
          tx,
          row,
          'skipped',
          { reason: 'already at the budget' },
          now
        )
        return { ...base, state: 'skipped', detail: 'already at the budget' }
      }
      if (!kickoffHypotheticalAnteAllowed(policy.mode))
        return { ...base, state: 'held', detail: 'the game is not in dry-run' }

      // The dry-run funding ledger, one ante at a time.
      await tx.one(`select pg_advisory_xact_lock(hashtext($1))`, [
        'sports-kickoff-liquidity:dry-run-ledger',
      ])
      const realBalance = Number(
        (
          await tx.oneOrNone<{ balance: number }>(
            `select balance from users where id = $1`,
            [ctx.houseId]
          )
        )?.balance ?? NaN
      )
      const hypotheticalCash = Number(
        (
          await tx.one<{ cash: number }>(
            `select coalesce(sum((k.hypothetical ->> 'cash')::numeric), 0) as cash
             from ${CARRIED_TABLE} k
             join contracts c on c.id = k.contract_id
             where c.resolution is null
               and jsonb_typeof(k.hypothetical -> 'cash') = 'number'`
          )
        ).cash
      )
      const amount = policy.addAnte - realAnte
      const multi = contract as CPMMMultiContract
      const reading = {
        switchesOff: getKickoffSwitchesOff(ctx.switches),
        openingBookCount: row.plan.openingBookCount ?? null,
        pricesNow: Object.fromEntries(multi.answers.map((a) => [a.id, a.prob])),
        uniqueBettors: contract.uniqueBettorCount ?? 0,
        minutesToKickoff: Math.round((row.kickoffTime - now) / 60000),
        realBalance,
        hypotheticalCashBefore: hypotheticalCash,
        amount,
      }
      if (!(amount > 0)) {
        await setRowState(
          tx,
          row,
          'skipped',
          { reason: 'already at the budget', ...reading },
          now
        )
        return { ...base, state: 'skipped', detail: 'already at the budget' }
      }
      if (
        !kickoffHypotheticalAnteAccepted({
          realBalance,
          hypotheticalCash,
          amount,
        })
      ) {
        await setRowState(
          tx,
          row,
          'skipped',
          { reason: 'reserve', ...reading },
          now
        )
        log(
          `${KICKOFF_LOG_PREFIX} dry-run ante ${row.contractId}: skipped, the dry-run ledger is at the reserve`
        )
        return { ...base, state: 'skipped', detail: 'reserve' }
      }
      const opening = await getOpeningProbs(tx, multi)
      const target = policy.withdrawTo
      const carried = buildKickoffCarriedMarket({
        answerIds: multi.answers.map((a) => a.id),
        openingProbs: opening,
        houseId: ctx.houseId,
        realAnte,
        now,
        budget: policy.addAnte,
        ...(target === undefined ? {} : { target }),
      })
      const insertedCarried = await tx.oneOrNone(
        `insert into ${CARRIED_TABLE} (contract_id, hypothetical)
         values ($1, $2::jsonb)
         on conflict (contract_id) do nothing
         returning contract_id`,
        [row.contractId, JSON.stringify(carried)]
      )
      if (!insertedCarried)
        throw new KickoffAttemptError(
          `a carried market for ${row.contractId} already exists`,
          'needs_attention'
        )
      const result = {
        ...reading,
        openingProbs: carried.openingProbs,
        hypotheticalCashAfter: hypotheticalCash + carried.cash,
      }
      await setRowState(tx, row, 'done', result, now, { plannedAmount: amount })
      log(
        `${KICKOFF_LOG_PREFIX} dry-run ante ${row.contractId} "${
          row.plan.question ?? ''
        }": Ṁ${amount} more at the opening line (${opening
          .map((p) => (p * 100).toFixed(1) + '%')
          .join(' / ')})`
      )
      return {
        ...base,
        state: 'done',
        detail: `hypothetical ante ${money(amount)}`,
        result,
      }
    },
    { mode: SERIAL_MODE, tag: 'sports-kickoff-liquidity' }
  )
}

// The line a market opened at: each answer's price before the first bet on
// it (a linked trade writes a row for every answer), or its price now.
const getOpeningProbs = async (
  tx: SupabaseTransaction,
  contract: CPMMMultiContract
) => {
  const first = await tx.map(
    `select distinct on (answer_id) answer_id, prob_before
     from contract_bets
     where contract_id = $1 and prob_before is not null
     order by answer_id, created_time, bet_id`,
    [contract.id],
    (r: { answer_id: string; prob_before: number }) =>
      [r.answer_id, Number(r.prob_before)] as const
  )
  const byAnswer = new Map(first)
  const probs = contract.answers.map((a) => {
    const x = byAnswer.get(a.id)
    return x !== undefined && Number.isFinite(x) ? x : a.prob
  })
  const total = probs.reduce((s, p) => s + p, 0)
  return probs.map((p) => p / total)
}

// One action through the protocol, its errors recorded by the guarded
// update. Whoever runs it (the job, the script) gets the same ERRORs after
// the commit: a payment after the game's known start is an incident, and a
// result flagged for attention says so.
// How long a held row waits before it is tried again: a hold (a code switch
// off in the build, a mode that moves nothing) lasts, and a row tried every
// minute would take its market's locks and the runs' first places for
// nothing. A change to the switch through the admin setter clears it
// (clearKickoffHeldBackoffs); a switch-on by deploy (the build's code
// switches) doesn't, so a row held by the build waits out its backoff.
export const KICKOFF_HELD_BACKOFF_MS = 10 * 60 * 1000
const HELD_PREFIX = 'held: '

// A held row waits KICKOFF_HELD_BACKOFF_MS, as can still run. A hold read
// from the switch is written only where no row of the switch (or of the
// BALLDONTLIE leagues' settings) changed since this transaction began: a
// change the admin saved after the read keeps the row runnable.
const backOffHeldRow = (
  pg: SupabaseDirectClient,
  kind: KickoffPlanKind,
  id: number,
  detail: string,
  until: number,
  unlessSwitchChanged: boolean
) =>
  pg.none(
    `update ${KICKOFF_TABLES[kind]}
     set next_attempt_time = $2, last_error = $3, updated_time = now()
     where id = $1 and state in ('planned', 'failed')
       and (not $4 or (
         not exists (select 1 from sports_kickoff_liquidity_modes
                     where updated_time >= now())
         and not exists (select 1 from sports_creation_settings
                         where updated_at >= now())))`,
    [id, iso(until), (HELD_PREFIX + detail).slice(0, 2000), unlessSwitchChanged]
  )

// Whether an action is held, decided before its market's locks or its
// SERIALIZABLE transaction, and its backoff written:
// - a live withdrawal while either code switch is off in this build, with
//   no read of the switch;
// - else a mode in which the action does nothing, read in a short
//   transaction holding the switch's tables in share mode (as the executor
//   takes them), with the backoff written in it: an admin's change either
//   commits before the read, or waits, and clears the backoff after.
// Undefined: run it (the action decides again under its locks).
async function kickoffHeldBeforeLocks(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  work: {
    kind: KickoffPlanKind
    id: number
    action: KickoffAction
    contractId?: string
  }
): Promise<{ detail: string; contractId?: string } | undefined> {
  const until = ctx.now() + KICKOFF_HELD_BACKOFF_MS
  if (work.kind === 'live') {
    const byBuild = kickoffLiveWithdrawalHeldBy('live', ctx.switches)
    if (byBuild) {
      const contractId =
        work.contractId ??
        (await getKickoffRows(pg, work.kind, { ids: [work.id] }))[0]?.contractId
      await backOffHeldRow(pg, work.kind, work.id, byBuild, until, false)
      return { detail: byBuild, contractId }
    }
  }
  return pg.tx(async (tx) => {
    await lockTimeouts(tx, ctx)
    await tx.none(KICKOFF_SWITCH_LOCK_SQL)
    const row = (await getKickoffRows(tx, work.kind, { ids: [work.id] }))[0]
    if (!row || !RUNNABLE_KICKOFF_STATES.includes(row.state)) return undefined
    const contract = await getContract(tx, row.contractId)
    if (!contract || unwithdrawable(contract)) return undefined
    const policy = await readKickoffPolicy(
      tx,
      ctx,
      row,
      contract,
      row.action === 'withdraw'
        ? rowEarliestKickoff({
            ...row,
            storedKickoff: marketTimes(contract).kickoffTime,
          })
        : undefined
    )
    if (!policy) return undefined
    let detail: string | undefined
    if (row.action === 'ante')
      detail =
        policy.provider !== 'odds' || !policy.autoAdd
          ? 'auto-add is off'
          : !kickoffHypotheticalAnteAllowed(policy.mode)
          ? 'the game is not in dry-run'
          : undefined
    // A market that takes no part any more is skipped under the locks.
    else if (policy.withdrawTo !== undefined)
      detail =
        work.kind === 'live'
          ? kickoffLiveWithdrawalHeldBy(policy.mode, ctx.switches)
          : kickoffDryRunWithdrawalAllowed(policy.mode)
          ? undefined
          : 'the admin switch is off'
    if (!detail) return undefined
    await ctx.hooks?.afterHeldRead?.(work.kind, work.id)
    await backOffHeldRow(tx, work.kind, work.id, detail, until, true)
    return { detail, contractId: row.contractId }
  })
}

// A change to the switch lets every held row run on the next tick.
export const clearKickoffHeldBackoffs = async (pg: SupabaseDirectClient) => {
  for (const kind of ['live', 'dry-run'] as const)
    await pg.none(
      `update ${KICKOFF_TABLES[kind]}
       set next_attempt_time = null, updated_time = now()
       where state in ('planned', 'failed')
         and next_attempt_time is not null
         and last_error like $1`,
      [HELD_PREFIX + '%']
    )
}

export async function executeKickoffAction(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  work: {
    kind: KickoffPlanKind
    id: number
    action: KickoffAction
    contractId?: string
  }
): Promise<KickoffOutcome> {
  // A row the check can't decide on (an error reading it) runs as ever,
  // under its locks: one row's error never stops the run.
  let heldFirst: { detail: string; contractId?: string } | undefined
  try {
    heldFirst = await kickoffHeldBeforeLocks(pg, ctx, work)
  } catch (err) {
    log.warn(
      `${KICKOFF_LOG_PREFIX} ${work.kind} ${work.action} ${
        work.id
      }: the hold check failed; running it: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
  // A hold found under the locks (the switch unreadable there, or changed
  // since the check) backs nothing off: the row is tried again next run.
  const outcome: KickoffOutcome = heldFirst
    ? {
        kind: work.kind,
        id: work.id,
        action: work.action,
        ...heldFirst,
        state: 'held',
      }
    : await executeKickoffActionOnce(pg, ctx, work)
  const result = (outcome.result ?? {}) as {
    incident?: boolean
    secondsLate?: number
    attention?: boolean
    houseNetLeft?: number
    houseShortfall?: number
    wantedUnknown?: boolean
  }
  if (outcome.state === 'done' && result.incident) {
    const line = `${KICKOFF_LOG_PREFIX} incident: ${work.kind} withdrawal of ${
      outcome.contractId
    } landed ${result.secondsLate ?? '?'}s after the game's known start`
    // Late by under LATE_ALERT_MS: in the daily digest, not an email.
    if (
      result.secondsLate !== undefined &&
      result.secondsLate * 1000 <= LATE_ALERT_MS
    )
      log.warn(line, DIGEST_TAG)
    else log.error(line)
  }
  // Over ATTENTION_HOUSE_NET left in, or ATTENTION_HOUSE_SHORTFALL short:
  // the house's mana is in play, so it is an email.
  if (outcome.state === 'done' && result.attention)
    log.error(
      `${KICKOFF_LOG_PREFIX} attention: ${work.kind} withdrawal of ${
        outcome.contractId
      } was capped and leaves the house Ṁ${Math.round(
        result.houseNetLeft ?? 0
      )} in the market, ${
        result.wantedUnknown
          ? 'short of an amount its row did not keep'
          : `Ṁ${Math.round(
              result.houseShortfall ?? 0
            )} short of what it asked for`
      }`
    )
  // From the result as stored, so an outcome recovered after a lost commit
  // reply raises it too.
  if (work.kind === 'live' && outcome.state === 'retained') {
    const alert = retainedAlert(outcome.contractId, outcome.result)
    if (alert) log.error(alert)
  }
  return outcome
}

// A live withdrawal that wanted ATTENTION_HOUSE_SHORTFALL or more and moved
// nothing leaves the house's ante in play: this is how 14 UFC fights kept
// their whole Ṁ2,500 into December 2026, with nothing logged. An email at
// once. 'at target' and a smaller amount wanted stay quiet. A wanted amount
// that isn't a number is an email too, and so is a named amount's retry
// with no amount wanted to measure it by (unknown, or none), whatever its
// reason. Read from the result as the row stores it (houseNet included),
// not from the transaction's return value.
const retainedAlert = (contractId: string | undefined, stored: unknown) => {
  const r = (stored ?? {}) as Partial<KickoffRetainedResult> & {
    houseNet?: number
    wantedUnknown?: boolean
  }
  // Before the reason and the threshold: a named amount on a row that kept
  // no amount wanted, or kept none, says nothing about how short the house
  // is, and an explicit request is never at target on its own say.
  const wantedUnknown = r.wantedUnknown === true
  const wanted = typeof r.wanted === 'number' ? r.wanted : NaN
  const named =
    typeof r.request === 'object' &&
    r.request !== null &&
    'amount' in r.request &&
    typeof r.request.amount === 'number'
      ? r.request.amount
      : undefined
  const unmeasured = named !== undefined && (wantedUnknown || !(wanted > 0))
  if (r.reason === 'at target' ? !unmeasured : r.reason !== 'nothing removable')
    return undefined
  if (!wantedUnknown && !unmeasured && wanted < ATTENTION_HOUSE_SHORTFALL)
    return undefined
  const amount = (x: unknown) => (typeof x === 'number' ? money(x) : 'unknown')
  const binds = (r.binds ?? [])
    .map((b) => (b.userId ? `${b.check} (${b.userId})` : b.check))
    .join(', ')
  const why = r.refusal
    ? `${r.refusal.code}: ${r.refusal.message}`
    : `payable ${amount(r.payable)} is under the ${amount(
        r.minWithdrawal
      )} minimum${binds ? `; held by ${binds}` : ''}`
  const asked = unmeasured
    ? `${
        wantedUnknown ? 'an amount its row did not keep' : amount(r.wanted)
      } (it named ${amount(named)})`
    : amount(r.wanted)
  return `${KICKOFF_LOG_PREFIX} ${
    r.reason
  }: ${contractId} wanted ${asked} and withdrew nothing; the house's net in the market is ${amount(
    r.houseNet
  )}; ${why}`
}

async function executeKickoffActionOnce(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  work: { kind: KickoffPlanKind; id: number; action: KickoffAction }
): Promise<KickoffOutcome> {
  try {
    if (work.kind === 'live')
      return await executeLiveWithdrawal(pg, ctx, work.id)
    return work.action === 'ante'
      ? await executeHypotheticalAnte(pg, ctx, work.id)
      : await executeDryRunWithdrawal(pg, ctx, work.id)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    const base = { kind: work.kind, id: work.id, action: work.action }
    if (e instanceof KickoffAttemptError && e.final) {
      await finishKickoffRow(pg, work.kind, work.id, e.final, message, e.detail)
      log.error(`${KICKOFF_LOG_PREFIX} ${work.kind} ${work.id}: ${message}`)
      return { ...base, state: e.final, detail: message }
    }
    const row = (await getKickoffRows(pg, work.kind, { ids: [work.id] }))[0]
    const next =
      work.action === 'ante'
        ? ctx.now() + getAnteBackoffMs((row?.attempts ?? 0) + 1)
        : undefined
    const recorded = await recordKickoffFailure(
      pg,
      work.kind,
      work.id,
      message,
      next,
      e instanceof KickoffAttemptError ? e.planPatch : {}
    )
    // Not runnable any more: the row finished, by this attempt (a COMMIT
    // whose reply was lost) or another. Its stored outcome is what happened.
    if (!recorded) {
      const stored = (
        await getKickoffRows(pg, work.kind, { ids: [work.id] })
      )[0]
      if (stored && !RUNNABLE_KICKOFF_STATES.includes(stored.state)) {
        log.warn(
          `${KICKOFF_LOG_PREFIX} ${work.kind} ${work.action} ${work.id} is ${stored.state}, though its attempt failed: ${message}`
        )
        return {
          ...base,
          contractId: stored.contractId,
          state: stored.state,
          detail: `${stored.state} as stored; this attempt's reply was lost: ${message}`,
          result: stored.result,
        }
      }
    }
    log.warn(
      `${KICKOFF_LOG_PREFIX} ${work.kind} ${work.action} ${work.id} failed: ${message}`
    )
    return {
      ...base,
      contractId: row?.contractId,
      state: 'failed',
      detail: message,
    }
  }
}

// ─── Provider checks ─────────────────────────────────────────────────────────

// A timestamp stored as text (a market's kickoff, a provider's start), read
// without ever failing the statement: null where PostgreSQL can't read it
// (a malformed or impossible date), through jsonpath's datetime() in its
// silent mode, instead of a ::timestamptz cast that would throw the run.
const safeTimestampSql = (text: string) =>
  `(jsonb_path_query_first_tz(to_jsonb(regexp_replace(${text}, 'Z$', '+00:00')),
    '$.datetime()', '{}'::jsonb, true) #>> '{}')::timestamptz`

export type KickoffProviderState = { lastChecked: Map<string, number> }
export const newKickoffProviderState = (): KickoffProviderState => ({
  lastChecked: new Map(),
})

// The kickoff a check compares with is the one the withdrawal follows: the
// seeded one, or the market's own where creation has moved it earlier.
// Every 5 minutes from 30 minutes before the kickoff of a legacy Odds
// market whose withdrawal is planned (live, or a dry run's carried market)
// until its withdrawal: one scores call per sport key. A game shown as
// started, listed earlier, or gone from the feed gets an emergency trigger.
// BALLDONTLIE markets are never checked here: their kickoff is the one the
// BALLDONTLIE poller keeps on the market.
export async function checkKickoffProviders(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  state: KickoffProviderState
): Promise<{ calls: number; triggers: number }> {
  const getScores = ctx.getScores
  if (!getScores) return { calls: 0, triggers: 0 }
  const now = ctx.now()
  const stored = safeTimestampSql(`c.data ->> 'sportsStartTimestamp'`)
  const found = await pg.map(
    `select a.contract_id, least(a.kickoff_time, coalesce(${stored}, a.kickoff_time)) as kickoff_time,
       c.data ->> 'sportsEventId' as event_id,
       c.data ->> 'sportsStartTimestamp' is not null and ${stored} is null as unreadable
     from sports_kickoff_liquidity_actions a
     join contracts c on c.id = a.contract_id
     where a.action = 'withdraw' and a.state in ('planned', 'failed')
       and c.data ->> 'sportsEventId' like 'odds:%'
       and least(a.kickoff_time, coalesce(${stored}, a.kickoff_time)) - $2 * interval '1 millisecond' <= $1
       and a.due_time > $1
       and jsonb_typeof(a.plan -> 'withdrawTo') = 'number'
     union
     select d.contract_id, least(d.kickoff_time, coalesce(${stored}, d.kickoff_time)),
       c.data ->> 'sportsEventId',
       c.data ->> 'sportsStartTimestamp' is not null and ${stored} is null
     from sports_kickoff_liquidity_dry_runs d
     join contracts c on c.id = d.contract_id
     where d.action = 'withdraw' and d.state in ('planned', 'failed')
       and c.data ->> 'sportsEventId' like 'odds:%'
       and least(d.kickoff_time, coalesce(${stored}, d.kickoff_time)) - $2 * interval '1 millisecond' <= $1
       and d.due_time > $1
       and exists (
         select 1 from sports_kickoff_liquidity_dry_runs x
         where x.contract_id = d.contract_id and x.action = 'ante'
           and x.state = 'done')`,
    [iso(now), PROVIDER_CHECK_WINDOW_MS],
    (r: {
      contract_id: string
      kickoff_time: string
      event_id: string
      unreadable: boolean
    }) => ({
      contractId: r.contract_id,
      kickoffTime: new Date(r.kickoff_time).getTime(),
      event: parseOddsEventId(r.event_id),
      unreadable: r.unreadable,
    })
  )
  // A market whose stored kickoff can't be read is left out, and said so:
  // the rest are checked as ever.
  for (const r of found.filter((x) => x.unreadable))
    hourly(
      `unreadable:${r.contractId}`,
      now,
      `${KICKOFF_LOG_PREFIX} ${r.contractId}'s stored kickoff can't be read; its provider check is skipped`
    )
  const rows = found.filter((r) => !r.unreadable)
  const bySport = groupBy(
    rows.filter((r) => r.event),
    (r) => r.event?.sportKey ?? ''
  )
  let calls = 0
  let triggers = 0
  for (const [sportKey, games] of Object.entries(bySport)) {
    const last = state.lastChecked.get(sportKey)
    if (!isProviderCheckDue(last, now)) continue
    state.lastChecked.set(sportKey, now)
    let scores: OddsApiScore[]
    // Within what is left of the run, keeping time for the withdrawals a
    // trigger makes due.
    const left =
      ctx.deadline === undefined ? 15_000 : ctx.deadline - ctx.now() - 10_000
    if (left < 1_000) break
    try {
      calls++
      let timer: NodeJS.Timeout | undefined
      scores = await Promise.race([
        getScores(sportKey),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error(`no answer within ${Math.round(left / 1000)}s`)),
            Math.min(15_000, left)
          )
        }),
      ]).finally(() => clearTimeout(timer))
    } catch (e) {
      log.warn(
        `${KICKOFF_LOG_PREFIX} provider check for ${sportKey} failed: ${
          e instanceof Error ? e.message : String(e)
        }`
      )
      continue
    }
    const byId = new Map(scores.map((s) => [s.id, s]))
    for (const game of games) {
      const event = byId.get(game.event?.eventId ?? '')
      const listed = event ? Date.parse(event.commence_time) : NaN
      const reason = !event
        ? 'missing from feed'
        : event.completed || (event.scores?.length ?? 0) > 0
        ? 'started'
        : listed < game.kickoffTime - PROVIDER_EARLIER_SLACK_MS
        ? 'moved earlier'
        : undefined
      if (!reason) continue
      const n = await setKickoffEmergency(pg, {
        contractId: game.contractId,
        reason,
        observedTime: now,
        detail: event ?? { eventId: game.event?.eventId, sportKey },
      })
      if (n > 0) {
        triggers++
        log.warn(
          `${KICKOFF_LOG_PREFIX} emergency trigger on ${game.contractId}: ${reason}`
        )
      }
    }
  }
  return { calls, triggers }
}

// ─── The run ─────────────────────────────────────────────────────────────────

// ERRORs that repeat at most hourly, by key, for this process's life.
const lastLogged = new Map<string, number>()
const hourly = (key: string, now: number, line: string) => {
  const last = lastLogged.get(key)
  if (last !== undefined && now - last < KICKOFF_ERROR_REPEAT_MS) return
  lastLogged.set(key, now)
  log.error(line)
}

export const KICKOFF_OUTSTANDING_SQL = `select coalesce(sum(greatest(0, h.house_net - h.target)), 0) as outstanding
from (
  select a.contract_id,
         (a.plan ->> 'target')::numeric as target,
         coalesce((
           select sum((cl.data ->> 'amount')::numeric)
           from contract_liquidity cl
           where cl.contract_id = a.contract_id
             and cl.user_id = $1
         ), 0) as house_net
  from sports_kickoff_liquidity_actions a
  join contracts c on c.id = a.contract_id
  where a.action = 'withdraw'
    and a.cycle = 1
    and a.seq = 1
    and c.resolution is null
    and c.creator_id = $1
    and jsonb_typeof(a.plan -> 'withdrawTo') = 'number'
    and jsonb_typeof(a.plan -> 'target') = 'number'
) h;`

export async function runKickoffLiquidity(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  opts: {
    providers?: KickoffProviderState
    isCurrent?: () => boolean
  } = {}
): Promise<{
  counts: KickoffRunCounts
  heartbeat: string
  outcomes: KickoffOutcome[]
}> {
  // Before the run lock and apart from it: a run wedged while it holds the
  // lock, or one abandoned at its deadline every minute, never reaches its
  // own check at the end, and must not hide a funded withdrawal that missed
  // its kickoff. It only reads.
  await checkMissedKickoffs(pg, ctx)
  // One run at a time, across instances: a run abandoned at its deadline
  // keeps the lock until its work has settled, and the next one waits for
  // it rather than running beside it.
  const locked = await withRunLock(pg, () => runLocked(pg, ctx, opts))
  if (locked.ran) return locked.value
  log.warn(
    `${KICKOFF_LOG_PREFIX} the previous run is still settling; this one does nothing`
  )
  return { counts: emptyCounts(), heartbeat: '', outcomes: [] }
}

// Withdrawals of markets in the job still out 5 minutes after the kickoff
// they follow: incidents, where this build could have made them (both code
// switches on).
const findMissedKickoffs = async (
  pg: SupabaseDirectClient | SupabaseTransaction,
  ctx: KickoffContext,
  now: number
): Promise<{ contract_id: string; kickoff_time: string }[]> =>
  getKickoffSwitchesOff(ctx.switches).length > 0
    ? []
    : pg.map(
        `select a.contract_id, ${followedKickoffSql('a')} as kickoff_time
         from sports_kickoff_liquidity_actions a
         join contracts c on c.id = a.contract_id
         where a.action = 'withdraw' and a.state in ('planned', 'failed')
           and ${followedKickoffSql('a')} + interval '5 minutes' <= $1
           and jsonb_typeof(a.plan -> 'withdrawTo') = 'number'`,
        [iso(now)],
        (r: { contract_id: string; kickoff_time: string }) => r
      )

// An email per market, at most hourly (the run's own check shares the key).
const reportMissedKickoff = (
  l: { contract_id: string; kickoff_time: string },
  now: number
) =>
  hourly(
    `late:${l.contract_id}`,
    now,
    `${KICKOFF_LOG_PREFIX} incident: withdrawal missed kickoff on ${l.contract_id} (kickoff ${l.kickoff_time}); still trying until close`
  )

const checkMissedKickoffs = async (
  pg: SupabaseDirectClient,
  ctx: KickoffContext
) => {
  const now = ctx.now()
  try {
    for (const l of await findMissedKickoffs(pg, ctx, now))
      reportMissedKickoff(l, now)
  } catch (e) {
    log.warn(
      `${KICKOFF_LOG_PREFIX} the missed-kickoff check failed: ${
        e instanceof Error ? e.message : String(e)
      }`,
      DIGEST_TAG
    )
  }
}

const RUN_LOCK = 'sports-kickoff-liquidity:run'
// The session-level lock on a connection of its own, held for the run's
// work on the others. A client without tasks (a test's) runs unlocked.
const withRunLock = async <T>(
  pg: SupabaseDirectClient,
  fn: () => Promise<T>
): Promise<{ ran: true; value: T } | { ran: false }> => {
  const task = (pg as { task?: SupabaseDirectClient['task'] }).task
  if (typeof task !== 'function') return { ran: true, value: await fn() }
  return pg.task(async (t) => {
    const got = await t.one<{ ok: boolean }>(
      `select pg_try_advisory_lock(hashtext($1)) as ok`,
      [RUN_LOCK]
    )
    if (!got.ok) return { ran: false as const }
    try {
      return { ran: true as const, value: await fn() }
    } finally {
      await t.oneOrNone(`select pg_advisory_unlock(hashtext($1))`, [RUN_LOCK])
    }
  })
}

const emptyCounts = (): KickoffRunCounts => ({
  planned: 0,
  due: 0,
  done: 0,
  retained: 0,
  dryRun: 0,
  skipped: 0,
  failed: 0,
  attention: 0,
  held: 0,
  incidents: 0,
})

// A step of a run stopped because the run was abandoned or out of time:
// what it wrote rolls back.
class KickoffRunStopped extends Error {
  constructor() {
    super('the run was abandoned or ran out of time')
  }
}

// The kickoff a withdrawal row follows now, in SQL (as rowEarliestKickoff
// works it out): the seeded one, the market's own, a start the provider
// showed or listed earlier, and what a follow-up inherited. `a` is the row,
// `c` its market.
const followedKickoffSql = (a: string) => `least(${a}.kickoff_time,
  ${safeTimestampSql(`c.data ->> 'sportsStartTimestamp'`)},
  case when ${a}.emergency_reason = 'started'
    then ${a}.emergency_observed_time end,
  case when ${a}.emergency_reason = 'moved earlier'
    then ${safeTimestampSql(`${a}.emergency_detail ->> 'commence_time'`)} end,
  case when jsonb_typeof(${a}.plan -> 'knownStart') = 'number'
    then to_timestamp((${a}.plan ->> 'knownStart')::numeric / 1000) end)`

// Past give-up: a withdrawal of a market in the job needs a person; a
// hypothetical ante is too late. A market resolved meanwhile (resolving
// closes it) is skipped, as is a market that takes no part any more, and a
// live withdrawal this build could never have made (a code switch off: it
// moved nothing, and nothing was ever funded beyond its ante). Each row is
// finished through the same record as the executor's outcomes, with the
// build's switches.
async function sweepGivenUp(
  tx: SupabaseTransaction,
  ctx: KickoffContext,
  now: number
) {
  const swept: {
    kind: KickoffPlanKind
    contractId: string
    action: string
    state: string
  }[] = []
  const switchesOff = getKickoffSwitchesOff(ctx.switches)
  for (const kind of ['live', 'dry-run'] as const) {
    // A live withdrawal held only by this build's switches needs nobody.
    const held =
      kind === 'live' && switchesOff.length > 0
        ? `past give-up time; ${switchesOff.join(' and ')} off in this build`
        : null
    const due = await tx.map(
      `with past as (
         select a.id, a.action, c.resolution is not null as resolved,
           jsonb_typeof(a.plan -> 'withdrawTo') = 'number' as in_job
         from ${KICKOFF_TABLES[kind]} a
         join contracts c on c.id = a.contract_id
         where a.state in ('planned', 'failed') and a.give_up_time <= $1
       )
       select id,
         case when resolved then 'skipped'
              when action = 'withdraw' and in_job and $2::text is null
                then 'needs_attention'
              else 'skipped' end as state,
         case when resolved then 'resolved'
              when action = 'withdraw' and in_job
                then coalesce($2::text, 'past give-up time')
              when action = 'withdraw' then 'withdraw at kickoff is off'
              else 'too late' end as reason
       from past
       order by id`,
      [iso(now), held],
      (r: { id: number; state: string; reason: string }) => r
    )
    for (const d of due) {
      const finished = await tx.oneOrNone<{
        contract_id: string
        action: string
      }>(
        `update ${KICKOFF_TABLES[kind]}
         set state = $2,
             last_error = $3,
             result = coalesce(result, '{}'::jsonb) || $4::jsonb,
             finished_time = $5,
             updated_time = now()
         where id = $1 and state in ('planned', 'failed')
           and give_up_time <= $5
         returning contract_id, action`,
        [
          d.id,
          d.state,
          d.reason,
          JSON.stringify(
            kickoffResultRecord(switchesOff, { reason: d.reason })
          ),
          iso(now),
        ]
      )
      if (finished)
        swept.push({
          kind,
          contractId: finished.contract_id,
          action: finished.action,
          state: d.state,
        })
    }
  }
  return swept
}

async function runLocked(
  pg: SupabaseDirectClient,
  ctx: KickoffContext,
  opts: { providers?: KickoffProviderState; isCurrent?: () => boolean }
): Promise<{
  counts: KickoffRunCounts
  heartbeat: string
  outcomes: KickoffOutcome[]
}> {
  const started = ctx.now()
  const run: KickoffContext = {
    ...ctx,
    deadline: ctx.deadline ?? started + RUN_BUDGET_MS,
  }
  const remaining = () => (run.deadline ?? Infinity) - run.now()
  // Abandoned (the next run started) or out of time: start nothing more,
  // and keep nothing a step wrote meanwhile.
  const going = () => (opts.isCurrent?.() ?? true) && remaining() > 2_000
  const counts = emptyCounts()
  const outcomes: KickoffOutcome[] = []
  const stopped = () => ({ counts, heartbeat: '', outcomes })
  if (!going()) return stopped()
  // The planner and the sweeps each run as one transaction whose locks and
  // statements are bounded by what is left of the run, and which rolls back
  // if the run was abandoned or ran out of time before it finished.
  const step = async <T>(fn: (tx: SupabaseTransaction) => Promise<T>) => {
    if (!going()) throw new KickoffRunStopped()
    return pg.tx(async (tx) => {
      await lockTimeouts(tx, run)
      const value = await fn(tx)
      if (!going()) throw new KickoffRunStopped()
      return value
    })
  }

  // The switch, failing closed.
  let modes: KickoffModeRow[] | undefined
  try {
    modes = await readKickoffModes(pg)
  } catch (e) {
    hourly(
      'switches',
      started,
      `${KICKOFF_LOG_PREFIX} the admin switches can't be read; nothing live runs: ${
        e instanceof Error ? e.message : String(e)
      }`
    )
  }
  const globalMode: KickoffMode | 'unreadable' = modes
    ? modes.find((m) => m.target === KICKOFF_GLOBAL_TARGET)?.mode ?? 'off'
    : 'unreadable'

  try {
    // Its reads as they are; each write a step of its own.
    const planned = await planKickoffActions(pg, run, { write: step })
    counts.planned = planned.inserted
  } catch (e) {
    if (e instanceof KickoffRunStopped || !going()) return stopped()
    // What is already planned still runs.
    log.warn(
      `${KICKOFF_LOG_PREFIX} planning failed; running what is already planned: ${
        e instanceof Error ? e.message : String(e)
      }`
    )
  }

  const held: string[] = []
  // Places used by each kind of work: only rows an action finished count.
  const used = new Map<string, number>()
  const runAll = async (work: KickoffDueWork[]) => {
    for (const w of work) {
      if (!going()) return
      const place = `${w.kind}:${w.action}`
      if ((used.get(place) ?? 0) >= kickoffWorkLimit(w)) continue
      if (w.action === 'ante' && !kickoffAnteMayStart(started, run.now()))
        return
      const outcome = await executeKickoffAction(pg, run, w)
      outcomes.push(outcome)
      if (kickoffWorkCounts(outcome.state))
        used.set(place, (used.get(place) ?? 0) + 1)
      if (outcome.state === 'done') {
        if (w.kind === 'live') counts.done++
        else counts.dryRun++
      } else if (outcome.state === 'retained') {
        if (w.kind === 'live') counts.retained++
        else counts.dryRun++
      } else if (outcome.state === 'skipped') counts.skipped++
      else if (outcome.state === 'failed') counts.failed++
      else if (outcome.state === 'needs_attention') counts.attention++
      else if (outcome.state === 'held' && w.kind === 'live') {
        counts.held++
        held.push(`${outcome.contractId} (${outcome.detail})`)
      }
      if (outcome.incident) counts.incidents++
      if (w.kind === 'live' && outcome.state === 'done')
        log(
          `${KICKOFF_LOG_PREFIX} withdraw ${outcome.contractId}: ${outcome.detail}`
        )
    }
  }
  const withdrawals = (due: KickoffDueWork[]) =>
    due.filter((w) => w.action === 'withdraw')
  const seen = new Set<string>()
  const fresh = (due: KickoffDueWork[]) =>
    due.filter((w) => {
      const k = `${w.kind}:${w.id}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })

  // Due withdrawals first; then the provider checks, and any withdrawal
  // they made due at once; then the hypothetical antes.
  const due = await findDueKickoffWork(pg, run.now())
  counts.due = due.length
  await runAll(fresh(withdrawals(due)))
  if (opts.providers && going())
    await checkKickoffProviders(pg, run, opts.providers)
  if (going()) {
    const now = await findDueKickoffWork(pg, run.now())
    await runAll(fresh(withdrawals(now)))
    await runAll(fresh(now.filter((w) => w.action === 'ante')))
  }
  // An abandoned run, or one out of time, writes nothing more: no sweeps,
  // no heartbeat.
  if (!going()) return stopped()

  const now = run.now()
  if (held.length > 0)
    hourly(
      'held',
      now,
      `${KICKOFF_LOG_PREFIX} holding ${
        held.length
      } funded withdrawal(s): ${held.join(', ')}`
    )

  let tail: {
    swept: Awaited<ReturnType<typeof sweepGivenUp>>
    late: { contract_id: string; kickoff_time: string }[]
    outstanding: number
  }
  try {
    tail = await step(async (tx) => ({
      swept: await sweepGivenUp(tx, run, now),
      late: await findMissedKickoffs(tx, ctx, now),
      outstanding: Number(
        (
          await tx.one<{ outstanding: number }>(KICKOFF_OUTSTANDING_SQL, [
            ctx.houseId,
          ])
        ).outstanding
      ),
    }))
  } catch (e) {
    if (!(e instanceof KickoffRunStopped))
      log.warn(
        `${KICKOFF_LOG_PREFIX} the sweeps failed; no heartbeat this run: ${
          e instanceof Error ? e.message : String(e)
        }`
      )
    return stopped()
  }
  for (const g of tail.swept)
    if (g.state === 'needs_attention') {
      counts.attention++
      log.error(
        `${KICKOFF_LOG_PREFIX} ${g.kind} withdrawal of ${g.contractId} gave up at close`
      )
    } else counts.skipped++
  for (const l of tail.late) {
    counts.incidents++
    reportMissedKickoff(l, now)
  }
  const heartbeat = formatKickoffHeartbeat({
    globalMode,
    switches: ctx.switches,
    counts,
    outstanding: tail.outstanding,
  })
  log(heartbeat)
  // A heartbeat says the run finished: not once it was abandoned or ran
  // out of time.
  if (!going()) return { counts, heartbeat: '', outcomes }
  // What the admin view shows of the scheduler: its build's switches.
  await pg
    .none(
      `insert into sports_kickoff_liquidity_heartbeat (id, line, switches, mode)
       values ('scheduler', $1, $2, $3)
       on conflict (id) do update set line = excluded.line,
         switches = excluded.switches, mode = excluded.mode, updated_time = now()`,
      [heartbeat, JSON.stringify(ctx.switches), globalMode]
    )
    .catch((e) =>
      log.warn(
        `${KICKOFF_LOG_PREFIX} heartbeat not saved: ${
          e instanceof Error ? e.message : String(e)
        }`
      )
    )
  return { counts, heartbeat, outcomes }
}

// For the admin view and the script: both plans' rows for kickoffs in a
// range, soonest first.
export async function listKickoffRows(
  pg: SupabaseDirectClient,
  from: number,
  to: number
) {
  const rows: KickoffActionRow[] = []
  for (const kind of ['live', 'dry-run'] as const)
    rows.push(
      ...(await pg.map(
        `select * from ${KICKOFF_TABLES[kind]}
         where kickoff_time >= $1 and kickoff_time <= $2
         order by kickoff_time, contract_id, action, seq`,
        [iso(from), iso(to)],
        (r: Row<'sports_kickoff_liquidity_actions'>) =>
          convertKickoffRow(kind, r)
      ))
    )
  return sortBy(rows, (r) => r.kickoffTime)
}

const OFF_POLICY: KickoffPolicy = {
  provider: 'odds',
  mode: 'off',
  withdrawTo: undefined,
  autoAdd: false,
  addAnte: DEFAULT_KICKOFF_ADD_ANTE,
}

// What creation reads to choose a legacy Odds market's ante: the game's
// mode and its competition's auto-add, failing closed to off when the
// switch can't be read.
export async function getKickoffCreationPolicy(
  pg: SupabaseDirectClient,
  ctx: Pick<KickoffContext, 'cap'>,
  args: { competitionId: string; kickoffTime: number }
): Promise<KickoffPolicy> {
  try {
    const modes = await readKickoffModes(pg)
    return getKickoffPolicy({
      provider: 'odds',
      cap: ctx.cap,
      rows: modes,
      competitionId: args.competitionId,
      kickoffTime: args.kickoffTime,
    })
  } catch (e) {
    hourly(
      'switches',
      Date.now(),
      `${KICKOFF_LOG_PREFIX} the admin switches can't be read; markets open at their tier's ante: ${
        e instanceof Error ? e.message : String(e)
      }`
    )
    return OFF_POLICY
  }
}
export const getKickoffCreationMode = async (
  pg: SupabaseDirectClient,
  ctx: Pick<KickoffContext, 'cap'>,
  args: { competitionId: string; kickoffTime: number }
): Promise<KickoffMode> => (await getKickoffCreationPolicy(pg, ctx, args)).mode

// The game's mode and its competition's auto-add as creation pays an
// auto-add ante: read in the ante's transaction with the rows
// share-locked, so a change to the switch waits until this ante has
// committed, and an ante after the change sees it. A row that doesn't
// exist yet reads as off, which never funds.
export async function readKickoffCreationPolicyLocked(
  tx: SupabaseTransaction,
  ctx: Pick<KickoffContext, 'cap'>,
  args: { competitionId: string; kickoffTime: number }
): Promise<KickoffPolicy> {
  const rows = await tx.map(
    `select ${MODE_COLUMNS}
     from sports_kickoff_liquidity_modes
     where target = any($1)
     for share`,
    [[KICKOFF_GLOBAL_TARGET, `competition:${args.competitionId}`]],
    toModeRow
  )
  return getKickoffPolicy({
    provider: 'odds',
    cap: ctx.cap,
    rows,
    competitionId: args.competitionId,
    kickoffTime: args.kickoffTime,
  })
}
export const readKickoffCreationModeLocked = async (
  tx: SupabaseTransaction,
  ctx: Pick<KickoffContext, 'cap'>,
  args: { competitionId: string; kickoffTime: number }
): Promise<KickoffMode> =>
  (await readKickoffCreationPolicyLocked(tx, ctx, args)).mode
