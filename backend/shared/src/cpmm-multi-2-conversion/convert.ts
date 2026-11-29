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
//   again.
// - After every screen has passed on what the locked rows hold. The
//   transaction runs at READ COMMITTED, so each statement after the lock sees
//   what committed before it, a limit order placed while this waited for the
//   lock included. (At SERIALIZABLE it would count the orders from a snapshot
//   taken before the wait, and a limit order that fills nothing writes no row
//   this transaction locks.)
// - With a check, on the rows read back after the write, that no price, pool,
//   payout or pending liquidity changed, and that nothing on either row
//   changed but the mechanism. Anything else rolls the conversion back.
//
// There is no way back: nothing converts a market to cpmm-multi-1.
import { CPMM_MULTI_2_CONVERSION_UPDATE } from 'common/contract'
import { convertAnswer } from 'common/supabase/contracts'
import { Row } from 'common/supabase/utils'
import { updateContract } from 'shared/supabase/contracts'
import {
  READ_ONLY_REPEATABLE_MODE,
  SupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { transactWithRetries } from 'shared/transact-with-retries'
import {
  checkConservation,
  ConservationCheck,
  ConversionMarketState,
  ConversionRefusal,
  ConversionSnapshot,
  isAlreadyCpmmMulti2,
  LiquidityProbe,
  screenMarket,
  takeConversionSnapshot,
} from './screens'

// The name of the audit_events row a conversion writes.
export const CONVERSION_AUDIT_EVENT = 'convert to cpmm-multi-2'
// The longest a conversion waits for a lock. It holds the market's row while
// it waits for the answers' rows, and nothing can trade on the market
// meanwhile, so it gives up (the market is left as it was, to be run again)
// rather than wait behind something stuck.
export const CONVERSION_LOCK_TIMEOUT = '10s'

export type ConversionStatus =
  // No market has this id.
  | 'not_found'
  // Already cpmm-multi-2: converted earlier, or created that way.
  | 'already_converted'
  // Fails a screen (see refusals). Nothing was written.
  | 'refused'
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
  refusals: ConversionRefusal[]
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
  liquidityProbe?: LiquidityProbe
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
  creator_username: string | null
  close_time: number | null
  sums_to_one: boolean
  add_answers_mode: string | null
  subsidy_pool: number | null
  has_subsidy_pool: boolean
  total_liquidity: number | null
  unique_bettor_count: number | null
  last_bet_time: number | null
}

// The market's row, then its answers' rows, then its resting orders, in that
// order: with `lock`, each statement runs once the locks before it are held.
const readMarketState = async (
  tx: SupabaseDirectClient,
  contractId: string,
  lock: boolean
): Promise<ConversionMarketState | undefined> => {
  const row = await tx.oneOrNone<MarketRow>(
    `select id, slug, question, mechanism, outcome_type, token, visibility,
      coalesce(deleted, false) as deleted,
      (resolution is not null or resolution_time is not null
        or coalesce((data->>'isResolved')::boolean, false)) as resolved,
      data->>'mechanism' as data_mechanism,
      data->>'siblingContractId' as sibling_contract_id,
      data->>'creatorUsername' as creator_username,
      (data->>'closeTime')::float8 as close_time,
      coalesce((data->>'shouldAnswersSumToOne')::boolean, false) as sums_to_one,
      data->>'addAnswersMode' as add_answers_mode,
      (data->>'subsidyPool')::float8 as subsidy_pool,
      coalesce(jsonb_typeof(data->'subsidyPool') = 'number', false)
        as has_subsidy_pool,
      (data->>'totalLiquidity')::float8 as total_liquidity,
      unique_bettor_count::float8 as unique_bettor_count,
      (data->>'lastBetTime')::float8 as last_bet_time
    from contracts
    where id = $1
    ${lock ? 'for update' : ''}`,
    [contractId]
  )
  if (!row) return undefined

  const answers = await tx.map(
    `select * from answers
    where contract_id = $1
    order by index, id
    ${lock ? 'for update' : ''}`,
    [contractId],
    (r: Row<'answers'>) => convertAnswer(r)
  )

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
    addAnswersMode: row.add_answers_mode ?? undefined,
    // Absent on a few old markets, which have none pending (and are refused).
    subsidyPool: row.subsidy_pool ?? 0,
    hasSubsidyPool: row.has_subsidy_pool,
    totalLiquidity: row.total_liquidity ?? 0,
    uniqueBettorCount: row.unique_bettor_count ?? 0,
    lastBetTime: row.last_bet_time ?? undefined,
    answers,
    restingOrders: orders.resting,
    expiredRestingOrders: orders.expired,
    readAt: orders.read_at,
  }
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
  restingOrders: state.restingOrders,
  expiredRestingOrders: state.expiredRestingOrders,
})

export type ConvertOptions = {
  // False (a dry run) reads the market without locking it and writes nothing.
  apply: boolean
  // The admin converting it, recorded on the audit event. Required to apply.
  operatorId?: string
  now?: number
}

export const convertMarketToCpmmMulti2 = async (
  pg: SupabaseDirectClient,
  contractId: string,
  options: ConvertOptions
): Promise<ConversionReport> => {
  const { apply, operatorId } = options
  if (apply && !operatorId)
    throw new Error('Converting a market needs the id of the admin doing it.')

  const run = async (tx: SupabaseTransaction): Promise<ConversionReport> => {
    if (apply)
      await tx.none(`set local lock_timeout = $1`, [CONVERSION_LOCK_TIMEOUT])
    const state = await readMarketState(tx, contractId, apply)
    if (!state) return { contractId, status: 'not_found', apply, refusals: [] }
    // When the locked rows were read, not when this started waiting for them.
    const now = options.now ?? state.readAt

    const market = marketSummary(state)
    if (isAlreadyCpmmMulti2(state))
      return {
        contractId,
        status: 'already_converted',
        apply,
        refusals: [],
        market,
        mechanismAfter: state.mechanism,
      }

    const { refusals, liquidityProbe } = screenMarket(state, now)
    const before = takeConversionSnapshot(
      state.answers,
      state.subsidyPool,
      'before-converting'
    )
    if (refusals.length > 0)
      return {
        contractId,
        status: 'refused',
        apply,
        refusals,
        market,
        before,
        liquidityProbe,
      }

    if (!apply) {
      const after = takeConversionSnapshot(
        state.answers,
        state.subsidyPool,
        'once-converted'
      )
      return {
        contractId,
        status: 'eligible',
        apply,
        refusals,
        market,
        before,
        after,
        conservation: checkConservation(before, after),
        liquidityProbe,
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
      'once-converted'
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
          restingOrders: state.restingOrders,
          // What the market held, which is also what it holds now: see
          // conservation.
          before,
          conservation,
          liquidityProbe,
        },
      ]
    )

    return {
      contractId,
      status: 'converted',
      apply,
      refusals,
      market,
      before,
      after,
      conservation,
      liquidityProbe,
      mechanismAfter: stateAfter.mechanism,
      auditEventId: Number(audit.id),
    }
  }

  // A real run retries a deadlock: it locks the market's row before its
  // answers' rows, as bets do, and the drizzle, resolution and new answers
  // lock them in the other order. A dry run reads one snapshot.
  return apply
    ? await transactWithRetries(pg, 3, run, { mode: 'default' })
    : await pg.tx({ mode: READ_ONLY_REPEATABLE_MODE }, run)
}
