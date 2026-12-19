// Converts one cpmm-multi-1 multiple choice market to cpmm-multi-2, or says why
// it can't. Used by backend/scripts/convert-mc-to-cpmm-multi-2.ts, which an
// admin runs on an allowlist of markets. Nothing else calls it.
//
// Converting is one write, the mechanism on the market's row
// (CPMM_MULTI_2_CONVERSION_UPDATE, which a user's liquidity add writes too when
// CPMM_MULTI_2_CONVERSION_ENABLED is on). What matters is when it is written:
//
// - Under a lock on the market's row and its answers' rows. Bets, sales, new
//   answers and limit orders lock the market's row first, so none of them can
//   be part-way through at the old mechanism when it changes. The drizzle,
//   resolution and liquidity adds write that row, so they wait too, and where
//   they read the mechanism before waiting they fail to serialize and run
//   again. The answers' rows are taken without waiting: whatever holds one
//   (a resolution, a drizzle) may be waiting for the market's row this holds,
//   so the conversion gives way to it and reports the market busy.
// - After every screen has passed on what the locked rows hold. The
//   transaction runs at READ COMMITTED, whatever the session's default, so
//   each statement after the lock sees what committed before it, a limit
//   order placed while this waited for the lock included. (At REPEATABLE READ
//   or SERIALIZABLE it would count the orders from a snapshot taken before
//   the wait, and a limit order that fills nothing writes no row this
//   transaction locks.)
// - With a check, on the rows read back after the write, that no price, pool,
//   payout or pending liquidity changed, and that nothing on either row
//   changed but the mechanism, and, last of all, that the market is still
//   open. Anything else rolls the conversion back.
//
// There is no way back: nothing converts a market to cpmm-multi-1.
import { Answer } from 'common/answer'
import { CPMM_MULTI_2_CONVERSION_UPDATE } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { convertAnswer } from 'common/supabase/contracts'
import { convertLiquidity } from 'common/supabase/liquidity'
import { Row } from 'common/supabase/utils'
import { updateContract } from 'shared/supabase/contracts'
import {
  pgp,
  READ_ONLY_REPEATABLE_MODE,
  SupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { transactWithRetries } from 'shared/transact-with-retries'
import {
  checkConservation,
  ConservationCheck,
  ConversionKind,
  ConversionMarketState,
  ConversionNote,
  ConversionRefusal,
  ConversionSnapshot,
  CONVERSION_REFUSALS,
  isAlreadyCpmmMulti2,
  LiquidityProbe,
  screenMarket,
  takeConversionSnapshot,
} from './screens'

// The name of the audit_events row a conversion writes.
export const CONVERSION_AUDIT_EVENT = 'convert to cpmm-multi-2'
// The longest a conversion waits for the market's row. Nothing can trade on
// the market while it holds it, so it gives up (the market is left as it was,
// to be run again) rather than wait behind something stuck.
export const CONVERSION_LOCK_TIMEOUT = '10s'
// PostgreSQL's lock_not_available: a lock timeout, or a row NOWAIT found held.
const LOCK_NOT_AVAILABLE = '55P03'

// Set explicitly: a session or role default of REPEATABLE READ would count
// the orders from before the wait for the lock (see above).
export const READ_COMMITTED_MODE = new pgp.txMode.TransactionMode({
  tiLevel: pgp.txMode.isolationLevel.readCommitted,
})

export type ConversionStatus =
  // No market has this id.
  | 'not_found'
  // Already cpmm-multi-2: converted earlier, or created that way.
  | 'already_converted'
  // Fails a screen (see refusals). Nothing was written.
  | 'refused'
  // Something else held the market or its answers (a trade, a resolution, a
  // drizzle). Nothing was written; run it again.
  | 'busy'
  // Dry run: passes every screen, and would be converted.
  | 'eligible'
  // Converted by this call.
  | 'converted'

export type ConversionReport = {
  contractId: string
  status: ConversionStatus
  // Whether this was a real run (the market is written if it passes) or a
  // dry run (nothing is locked or written).
  apply: boolean
  // Which markets the run converts (--independent).
  kind: ConversionKind
  refusals: ConversionRefusal[]
  // What the run reports without refusing the market.
  notes?: ConversionNote[]
  // What held the market, when it was busy.
  busy?: string
  market?: {
    slug: string
    question: string
    creatorUsername: string
    visibility: string
    mechanism: string
    outcomeType: string
    token: string
    addAnswersMode: string | undefined
    hasOtherAnswer: boolean
    answerCount: number
    uniqueBettorCount: number
    lastBetTime: number | undefined
    closeTime: number | undefined
    totalLiquidity: number
    liquidityProviders: number
    restingOrders: number
    expiredRestingOrders: number
  }
  // The market as cpmm-multi-1 prices it, as read (under the lock on a real
  // run).
  before?: ConversionSnapshot
  // The market as cpmm-multi-2 prices it: read back after the write on a real
  // run, worked out from the same rows on a dry run.
  after?: ConversionSnapshot
  conservation?: ConservationCheck
  liquidityProbes?: LiquidityProbe[]
  // The mechanism on the row once converted.
  mechanismAfter?: string
  auditEventId?: number
}

export class ConversionInvariantError extends Error {
  constructor(contractId: string, problems: string[]) {
    super(
      `Converting ${contractId} to cpmm-multi-2 was rolled back: ${problems.join(
        '; '
      )}`
    )
    this.name = 'ConversionInvariantError'
  }
}

// Thrown inside the transaction to roll it back when the market closed after
// it was screened; reported as refused.
class ClosedWhileConvertingError extends Error {
  constructor(readonly report: ConversionReport) {
    super(`${report.contractId} closed while it was being converted`)
  }
}

type MarketRow = {
  id: string
  slug: string | null
  question: string | null
  mechanism: string | null
  outcome_type: string | null
  token: string | null
  visibility: string | null
  deleted: boolean
  resolved: boolean
  data_mechanism: string | null
  sibling_contract_id: string | null
  creator_id: string | null
  creator_username: string | null
  close_time: number | null
  sums_to_one: boolean
  sums_to_one_not_boolean: boolean
  add_answers_mode: string | null
  subsidy_pool: number | null
  has_subsidy_pool: boolean
  total_liquidity: number | null
  unique_bettor_count: number | null
  last_bet_time: number | null
  cached_answer_ids: string[] | null
  cached_answers_malformed: boolean
  // The market's data without its cached answers and its description.
  data_fields: { [key: string]: unknown } | null
}

// The market's row, then its answers' rows, then its resting orders and its
// liquidity provisions, in that order: with `lock`, each statement runs once
// the locks before it are held.
const readMarketState = async (
  tx: SupabaseDirectClient,
  contractId: string,
  lock: boolean
): Promise<ConversionMarketState | undefined> => {
  const row = await tx.oneOrNone<MarketRow>(
    `select id, slug, question, mechanism, outcome_type, token, visibility,
      -- A data.deleted that isn't a JSON boolean counts as deleted: the app
      -- reads a string "false" as true.
      (coalesce(deleted, false)
        or coalesce(jsonb_typeof(data->'deleted'), 'boolean') <> 'boolean')
        as deleted,
      -- An isResolved that isn't a JSON boolean or null counts as resolved:
      -- the app reads a string "false" as true.
      (resolution is not null or resolution_time is not null
        or case when jsonb_typeof(data->'isResolved') = 'boolean'
          then (data->>'isResolved')::boolean
          else coalesce(jsonb_typeof(data->'isResolved'), 'null') <> 'null'
        end) as resolved,
      data->>'mechanism' as data_mechanism,
      data->>'siblingContractId' as sibling_contract_id,
      creator_id,
      data->>'creatorUsername' as creator_username,
      (data->>'closeTime')::float8 as close_time,
      -- Anything but a JSON boolean is refused (sums_to_one_not_boolean), and
      -- isn't cast: a string that isn't a boolean's name would fail the read.
      case when jsonb_typeof(data->'shouldAnswersSumToOne') = 'boolean'
        then (data->>'shouldAnswersSumToOne')::boolean else false
      end as sums_to_one,
      coalesce(jsonb_typeof(data->'shouldAnswersSumToOne'), 'null')
        not in ('boolean', 'null') as sums_to_one_not_boolean,
      data->>'addAnswersMode' as add_answers_mode,
      -- As a decimal: one under a double's range (1e-400) reads as 0, where
      -- a cast to a double would fail the read.
      (data->>'subsidyPool')::numeric as subsidy_pool,
      coalesce(jsonb_typeof(data->'subsidyPool') = 'number', false)
        as has_subsidy_pool,
      (data->>'totalLiquidity')::float8 as total_liquidity,
      unique_bettor_count::float8 as unique_bettor_count,
      (data->>'lastBetTime')::float8 as last_bet_time,
      case when jsonb_typeof(data->'answers') = 'array' then
        array(select e->>'id' from jsonb_array_elements(data->'answers') e
          where jsonb_typeof(e->'id') = 'string')
      end as cached_answer_ids,
      -- An id that isn't a JSON string (a number reads as the same text).
      case when jsonb_typeof(data->'answers') = 'array' then exists (
        select 1 from jsonb_array_elements(data->'answers') e
        where jsonb_typeof(e->'id') is distinct from 'string'
      ) else false end as cached_answers_malformed,
      data - 'answers' - 'description' as data_fields
    from contracts
    where id = $1
    ${lock ? 'for update' : ''}`,
    [contractId]
  )
  if (!row) return undefined

  const answerRows = await tx.manyOrNone<
    Row<'answers'> & { balance_missing: boolean }
  >(
    `select *,
      (subsidy_pool is null or total_liquidity is null) as balance_missing
    from answers
    where contract_id = $1
    order by index, id
    ${lock ? 'for update nowait' : ''}`,
    [contractId]
  )
  const answers = answerRows.map((r) => convertAnswer(r))

  // contract_bets_contract_limit_orders (contract_id, is_filled, is_cancelled).
  // The time is the database's, once the locks above are held: a market that
  // closed while the conversion waited for them is closed.
  const orders = await tx.one<{
    resting: number
    expired: number
    read_at: number
  }>(
    `select count(*)::int as resting,
      (count(*) filter (where expires_at is not null and expires_at <= now()))::int
        as expired,
      (extract(epoch from clock_timestamp()) * 1000)::float8 as read_at
    from contract_bets
    where contract_id = $1
      and is_filled = false
      and is_cancelled = false`,
    [contractId]
  )

  // What resolution reads to pay out the pools (contract_liquidity_pkey).
  const liquidities = await tx.map(
    `select * from contract_liquidity where contract_id = $1`,
    [contractId],
    (r: Row<'contract_liquidity'>) => convertLiquidity(r)
  )

  const fields = row.data_fields ?? {}

  return {
    id: row.id,
    slug: row.slug ?? '',
    question: row.question ?? '',
    creatorUsername: row.creator_username ?? '',
    visibility: row.visibility ?? '',
    mechanism: row.mechanism ?? '',
    dataMechanism: row.data_mechanism ?? '',
    outcomeType: row.outcome_type ?? '',
    token: row.token ?? '',
    siblingContractId: row.sibling_contract_id ?? undefined,
    deleted: row.deleted,
    resolved: row.resolved,
    closeTime: row.close_time ?? undefined,
    shouldAnswersSumToOne: row.sums_to_one,
    sumsToOneNotBoolean: row.sums_to_one_not_boolean,
    addAnswersMode: row.add_answers_mode ?? undefined,
    hasSpecialLiquidity: fields.specialLiquidityPerAnswer != null,
    kickoffCandidateOnceConverted: inKickoffWithdrawalScope(
      row,
      fields,
      answers,
      orders.read_at
    ),
    // Absent on a few old markets, which have none pending (and are refused).
    subsidyPool: row.subsidy_pool ?? 0,
    hasSubsidyPool: row.has_subsidy_pool,
    totalLiquidity: row.total_liquidity ?? 0,
    uniqueBettorCount: row.unique_bettor_count ?? 0,
    lastBetTime: row.last_bet_time ?? undefined,
    answers,
    answersWithNullBalances: answerRows
      .filter((r) => r.balance_missing)
      .map((r) => `${r.index} (${r.id})`),
    cachedAnswerIds: row.cached_answer_ids ?? undefined,
    cachedAnswersMalformed: row.cached_answers_malformed,
    liquidities,
    restingOrders: orders.resting,
    expiredRestingOrders: orders.expired,
    readAt: orders.read_at,
  }
}

// Whether the sports kickoff withdrawal job would select the market once it
// is cpmm-multi-2: the rest of findKickoffMarketsInScope's query, on the rows
// read here. That is what decides whether liquidity can be taken out of it at
// kickoff. (isKickoffLiquidityCandidate is the rule for funding a market as
// it is made, and differs.) The query takes the market's creator to be the
// sports account of its own environment; each environment's id exists only
// in it. A resolved market is refused before this matters.
const inKickoffWithdrawalScope = (
  row: MarketRow,
  fields: { [key: string]: unknown },
  answers: Answer[],
  now: number
) => {
  // ->> on the query's side: only a JSON string reads as these words.
  const text = (key: string) => {
    const value = fields[key]
    return typeof value === 'string' ? value : ''
  }
  const eventId = text('sportsEventId')
  return (
    MANIFOLD_SPORTS_USER_IDS.includes(row.creator_id ?? '') &&
    row.token === 'MANA' &&
    !row.resolved &&
    row.outcome_type === 'MULTIPLE_CHOICE' &&
    row.sums_to_one &&
    !row.sums_to_one_not_boolean &&
    text('sportsMarketType') === 'moneyline' &&
    row.close_time != null &&
    row.close_time > now &&
    (eventId.startsWith('odds:') ||
      (eventId.startsWith('bdl:') &&
        text('sportsProvider') === 'bdl' &&
        text('addAnswersMode') === 'DISABLED' &&
        answers.length >= 2 &&
        answers.length <= 3 &&
        answers.every((a) => !a.isOther)))
  )
}

// Everything on the market's row but its mechanism, and everything on its
// answers' rows, as two hashes. Equal before and after means the conversion
// wrote the mechanism and nothing else.
const readFingerprint = (tx: SupabaseDirectClient, contractId: string) =>
  tx.one<{ market: string; answers: string }>(
    `select
      md5((
        (to_jsonb(c) - 'mechanism' - 'data')
        || jsonb_build_object('data', c.data - 'mechanism')
      )::text) as market,
      (
        select md5(coalesce(string_agg(to_jsonb(a)::text, '|' order by a.id), ''))
        from answers a
        where a.contract_id = c.id
      ) as answers
    from contracts c
    where c.id = $1`,
    [contractId]
  )

const marketSummary = (
  state: ConversionMarketState
): NonNullable<ConversionReport['market']> => ({
  slug: state.slug,
  question: state.question,
  creatorUsername: state.creatorUsername,
  visibility: state.visibility,
  mechanism: state.mechanism,
  outcomeType: state.outcomeType,
  token: state.token,
  addAnswersMode: state.addAnswersMode,
  hasOtherAnswer: state.answers.some((a) => a.isOther),
  answerCount: state.answers.length,
  uniqueBettorCount: state.uniqueBettorCount,
  lastBetTime: state.lastBetTime,
  closeTime: state.closeTime,
  totalLiquidity: state.totalLiquidity,
  liquidityProviders: state.liquidities.length,
  restingOrders: state.restingOrders,
  expiredRestingOrders: state.expiredRestingOrders,
})

export type ConvertOptions = {
  // False (a dry run) reads the market without locking it and writes nothing.
  apply: boolean
  // The admin the run is attributed to, recorded on the audit event. Required
  // to apply. It is what the person running the script says; the database
  // credentials are what let them run it.
  operatorId?: string
  // Where the run came from (the script's OS user and host), recorded beside
  // the operator.
  runner?: { [key: string]: string }
  // Wave 2: convert a market with resting limit orders too (see
  // ScreenOptions). Recorded on the audit event.
  allowRestingOrders?: boolean
  // Wave 3: convert an independent market (answers that don't sum to one)
  // rather than a linked one. Recorded on the audit event.
  independent?: boolean
  now?: number
}

const isLockNotAvailable = (e: unknown) =>
  typeof e === 'object' &&
  e !== null &&
  'code' in e &&
  (e as { code: unknown }).code === LOCK_NOT_AVAILABLE

export const convertMarketToCpmmMulti2 = async (
  pg: SupabaseDirectClient,
  contractId: string,
  options: ConvertOptions
): Promise<ConversionReport> => {
  const { apply, operatorId } = options
  const kind: ConversionKind = options.independent ? 'independent' : 'linked'
  if (apply && !operatorId)
    throw new Error('Converting a market needs the id of the admin doing it.')

  const run = async (tx: SupabaseTransaction): Promise<ConversionReport> => {
    if (apply)
      await tx.none(`set local lock_timeout = $1`, [CONVERSION_LOCK_TIMEOUT])
    const state = await readMarketState(tx, contractId, apply)
    if (!state)
      return { contractId, status: 'not_found', apply, kind, refusals: [] }
    // When the locked rows were read, not when this started waiting for them.
    const now = options.now ?? state.readAt

    const market = marketSummary(state)
    if (isAlreadyCpmmMulti2(state))
      return {
        contractId,
        status: 'already_converted',
        apply,
        kind,
        refusals: [],
        market,
        mechanismAfter: state.mechanism,
      }

    const screened = screenMarket(state, now, {
      kind,
      allowRestingOrders: options.allowRestingOrders,
    })
    const { refusals, notes, liquidityProbes } = screened
    // The screens' own, where they got as far as taking it.
    const before =
      screened.before ??
      takeConversionSnapshot(
        state.answers,
        state.subsidyPool,
        'before-converting',
        state.liquidities,
        kind
      )
    if (refusals.length > 0)
      return {
        contractId,
        status: 'refused',
        apply,
        kind,
        refusals,
        notes,
        market,
        before,
        liquidityProbes,
      }

    if (!apply) {
      const after = takeConversionSnapshot(
        state.answers,
        state.subsidyPool,
        'once-converted',
        state.liquidities,
        kind
      )
      return {
        contractId,
        status: 'eligible',
        apply,
        kind,
        refusals,
        notes,
        market,
        before,
        after,
        conservation: checkConservation(before, after),
        liquidityProbes,
        mechanismAfter: CPMM_MULTI_2_CONVERSION_UPDATE.mechanism,
      }
    }

    const fingerprintBefore = await readFingerprint(tx, contractId)
    // The conversion. Broadcast once it has committed (announceConversion).
    await updateContract(tx, contractId, CPMM_MULTI_2_CONVERSION_UPDATE, {
      broadcast: false,
    })

    // Read back what the transaction wrote, and check it against what it
    // found. A failure here rolls the write back.
    const stateAfter = await readMarketState(tx, contractId, false)
    const fingerprintAfter = await readFingerprint(tx, contractId)
    if (!stateAfter)
      throw new ConversionInvariantError(contractId, ['the market is gone'])
    const after = takeConversionSnapshot(
      stateAfter.answers,
      stateAfter.subsidyPool,
      'once-converted',
      stateAfter.liquidities,
      kind
    )
    const conservation = checkConservation(before, after)
    const problems = [...conservation.differences]
    if (!isAlreadyCpmmMulti2(stateAfter))
      problems.push(
        `the mechanism reads ${stateAfter.mechanism} (data: ${stateAfter.dataMechanism})`
      )
    if (fingerprintAfter.market !== fingerprintBefore.market)
      problems.push("the market's row changed beyond its mechanism")
    if (fingerprintAfter.answers !== fingerprintBefore.answers)
      problems.push("the answers' rows changed")
    if (problems.length > 0)
      throw new ConversionInvariantError(contractId, problems)

    const audit = await tx.one<{ id: number }>(
      `insert into audit_events (name, user_id, contract_id, data)
      values ($1, $2, $3, $4)
      returning id`,
      [
        CONVERSION_AUDIT_EVENT,
        operatorId,
        contractId,
        {
          mechanismBefore: state.mechanism,
          mechanismAfter: stateAfter.mechanism,
          kind,
          restingOrders: state.restingOrders,
          allowRestingOrders: options.allowRestingOrders === true,
          liquidityProviders: state.liquidities.length,
          notes,
          // What the market held, which is also what it holds now: see
          // conservation.
          before,
          conservation,
          liquidityProbes,
          ...(options.runner ? { runner: options.runner } : {}),
        },
      ]
    )

    // Last, by the database's clock: a market that closed since it was
    // screened is left as it was.
    const { open } = await tx.one<{ open: boolean }>(
      `select coalesce(
        (data->>'closeTime')::float8 > extract(epoch from clock_timestamp()) * 1000,
        true
      ) as open
      from contracts where id = $1`,
      [contractId]
    )
    if (!open)
      throw new ClosedWhileConvertingError({
        contractId,
        status: 'refused',
        apply,
        kind,
        refusals: [
          {
            code: 'closed',
            reason: CONVERSION_REFUSALS.closed,
            detail: 'it closed while it was being converted',
          },
        ],
        market,
        before,
        liquidityProbes,
      })

    return {
      contractId,
      status: 'converted',
      apply,
      kind,
      refusals,
      notes,
      market,
      before,
      after,
      conservation,
      liquidityProbes,
      mechanismAfter: stateAfter.mechanism,
      auditEventId: Number(audit.id),
    }
  }

  if (!apply) return await pg.tx({ mode: READ_ONLY_REPEATABLE_MODE }, run)
  // A real run retries a deadlock, and reports a market whose rows another
  // transaction holds as busy rather than wait for them.
  try {
    return await transactWithRetries(pg, 3, run, {
      mode: READ_COMMITTED_MODE,
      isExpectedError: (e) =>
        isLockNotAvailable(e) || e instanceof ClosedWhileConvertingError,
    })
  } catch (e) {
    if (e instanceof ClosedWhileConvertingError) return e.report
    if (isLockNotAvailable(e))
      return {
        contractId,
        status: 'busy',
        apply,
        kind,
        refusals: [],
        busy: e instanceof Error ? e.message : String(e),
      }
    throw e
  }
}
