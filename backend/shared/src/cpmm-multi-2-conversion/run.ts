// Converts a list of markets to cpmm-multi-2, one transaction a market, and
// reports what happened to each. The part of
// backend/scripts/convert-mc-to-cpmm-multi-2.ts that needs no credentials, so
// tests can run it.
import { CPMM_MULTI_2_CONVERSION_UPDATE, Visibility } from 'common/contract'
import { chunk, uniq } from 'lodash'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { revalidateContractStaticProps } from 'shared/utils'
import { broadcastUpdatedContract } from 'shared/websockets/helpers'
import {
  ConversionReport,
  ConversionStatus,
  convertMarketToCpmmMulti2,
} from './convert'
import { ConversionRefusalCode, ConversionSnapshot } from './screens'

export type ConversionArgs = {
  apply: boolean
  operatorId?: string
  // Files of market ids or slugs, and ids or slugs given directly.
  files: string[]
  ids: string[]
  limit?: number
  stopOnError: boolean
  out?: string
  // The environment the operator means to convert in, checked against the
  // one the script is connected to before anything is written.
  env?: string
}

export const CONVERSION_USAGE = `Converts cpmm-multi-1 multiple choice markets to cpmm-multi-2.
A dry run unless --apply is given. See dev-docs/cpmm-multi-2-conversion.md.

  ts-node convert-mc-to-cpmm-multi-2.ts <allowlist file> [more files]
  ts-node convert-mc-to-cpmm-multi-2.ts --ids <id or slug>,<id or slug>

  --apply              Convert the markets that pass. Needs --operator and --env.
  --operator <id>      User id of the admin converting, recorded with each market.
                       (Or the OPERATOR_USER_ID environment variable.)
  --env <dev|prod>     The environment you mean to convert in. Refused if the
                       script is connected to another.
  --limit <n>          Stop after the first n markets of the list.
  --stop-on-error      Stop at the first market that fails unexpectedly.
  --out <path>         Where to write the JSON report (default: a new file in
                       the current directory).`

export const parseConversionArgs = (argv: string[]): ConversionArgs => {
  const args: ConversionArgs = {
    apply: false,
    files: [],
    ids: [],
    stopOnError: false,
  }
  const valueOf = (flag: string, i: number) => {
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--'))
      throw new Error(`${flag} needs a value.`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--apply') args.apply = true
    else if (arg === '--stop-on-error') args.stopOnError = true
    else if (arg === '--operator') args.operatorId = valueOf(arg, i++)
    else if (arg === '--env') args.env = valueOf(arg, i++)
    else if (arg === '--out') args.out = valueOf(arg, i++)
    else if (arg === '--file') args.files.push(valueOf(arg, i++))
    else if (arg === '--ids')
      args.ids.push(...parseAllowlist(valueOf(arg, i++)))
    else if (arg === '--limit') {
      const limit = Number(valueOf(arg, i++))
      if (!Number.isInteger(limit) || limit < 1)
        throw new Error('--limit needs a whole number of markets, 1 or more.')
      args.limit = limit
    } else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.`)
    else args.files.push(arg)
  }
  return args
}

// Market ids or slugs, one a line (or separated by commas or spaces). `#`
// starts a comment. A market's URL counts as its slug.
export const parseAllowlist = (text: string) =>
  uniq(
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, ''))
      .flatMap((line) => line.split(/[\s,]+/))
      .map((key) => key.trim())
      .filter((key) => key.length > 0)
      .map((key) =>
        /^https?:\/\//.test(key)
          ? key
              .replace(/[?#].*$/, '')
              .replace(/\/+$/, '')
              .split('/')
              .pop() ?? ''
          : key
      )
      .filter((key) => key.length > 0)
  )

// The market each key names: by id where one has that id, by slug otherwise.
// Keys naming no market keep an undefined id. A market named twice is kept
// once.
export const resolveMarketKeys = async (
  pg: SupabaseDirectClient,
  keys: string[]
) => {
  const rows: { id: string; slug: string | null }[] = []
  for (const batch of chunk(uniq(keys), 500)) {
    rows.push(
      ...(await pg.manyOrNone<{ id: string; slug: string | null }>(
        `select id, slug from contracts
        where id in ($1:list) or slug in ($1:list)`,
        [batch]
      ))
    )
  }
  const ids = new Set(rows.map((r) => r.id))
  const idBySlug = new Map(
    rows.filter((r) => r.slug !== null).map((r) => [r.slug as string, r.id])
  )
  const seen = new Set<string>()
  const resolved: { key: string; contractId: string | undefined }[] = []
  for (const key of keys) {
    const contractId = ids.has(key) ? key : idBySlug.get(key)
    if (contractId !== undefined) {
      if (seen.has(contractId)) continue
      seen.add(contractId)
    }
    resolved.push({ key, contractId })
  }
  return resolved
}

export type ConversionAnnouncement = {
  // Whether the page cache was asked to rebuild the market's page. Only
  // production has one; elsewhere this asks nothing and still says true.
  revalidated: boolean
  error?: string
}

// Once a conversion has committed: tell open pages, which hold the market
// with its old mechanism, and have the market's cached page rebuilt.
//
// The websocket message only goes anywhere from a process that can reach the
// API's Redis (REDIS_URL), which a script run from a laptop normally can't.
// Without it, a page open since before the conversion keeps the old mechanism
// until it is reloaded. That changes nothing a trader sees while every answer
// still has p = 0.5, as the two mechanisms price such a market alike.
export const announceConversion = async (
  report: ConversionReport
): Promise<ConversionAnnouncement> => {
  const { market, contractId } = report
  if (report.status !== 'converted' || !market) return { revalidated: false }
  broadcastUpdatedContract(market.visibility as Visibility, {
    id: contractId,
    ...CPMM_MULTI_2_CONVERSION_UPDATE,
  })
  try {
    await revalidateContractStaticProps({
      creatorUsername: market.creatorUsername,
      slug: market.slug,
    })
    return { revalidated: true }
  } catch (e) {
    return {
      revalidated: false,
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

export type MarketOutcome = Omit<ConversionReport, 'status'> & {
  // The id or slug the market was listed by.
  key: string
  // 'error' is a failure nothing above explains: the market is as it was (its
  // transaction rolled back), and the run exits non-zero.
  status: ConversionStatus | 'error'
  error?: string
  announcement?: ConversionAnnouncement
  durationMs: number
}

export type ConversionWaveReport = {
  tool: 'convert-mc-to-cpmm-multi-2'
  mode: 'apply' | 'dry-run'
  environment?: string
  operatorId?: string
  startedAt: string
  finishedAt: string
  // Markets listed, and how many of them were looked at (fewer with --limit,
  // or after --stop-on-error).
  listed: number
  processed: number
  stoppedOnError: boolean
  counts: { [status in MarketOutcome['status']]: number }
  refusalCounts: { [code in ConversionRefusalCode]?: number }
  // True when any market failed unexpectedly.
  failed: boolean
  markets: MarketOutcome[]
}

export type ConversionWaveOptions = {
  apply: boolean
  operatorId?: string
  environment?: string
  limit?: number
  stopOnError?: boolean
  // Takes each line of the report as it is made. Silent if not given.
  print?: (line: string) => void
  // Replaces announceConversion (tests).
  announce?: (report: ConversionReport) => Promise<ConversionAnnouncement>
}

export const runConversionWave = async (
  pg: SupabaseDirectClient,
  keys: string[],
  options: ConversionWaveOptions
): Promise<ConversionWaveReport> => {
  const { apply, operatorId, environment, limit, stopOnError } = options
  const print = options.print ?? (() => undefined)
  const announce = options.announce ?? announceConversion
  if (apply && !operatorId)
    throw new Error('Converting markets needs the id of the admin doing it.')

  const startedAt = new Date().toISOString()
  const resolved = await resolveMarketKeys(pg, keys)
  const todo = limit === undefined ? resolved : resolved.slice(0, limit)
  print(
    `${apply ? 'CONVERTING' : 'DRY RUN'}: ${todo.length} of ${
      resolved.length
    } listed markets${environment ? ` on ${environment}` : ''}`
  )

  const markets: MarketOutcome[] = []
  let stoppedOnError = false
  for (const [i, { key, contractId }] of todo.entries()) {
    const started = Date.now()
    let outcome: MarketOutcome
    if (contractId === undefined) {
      outcome = {
        key,
        contractId: key,
        status: 'not_found',
        apply,
        refusals: [],
        durationMs: 0,
      }
    } else {
      try {
        const report = await convertMarketToCpmmMulti2(pg, contractId, {
          apply,
          operatorId,
        })
        outcome = { ...report, key, durationMs: Date.now() - started }
        if (report.status === 'converted')
          outcome.announcement = await announce(report)
      } catch (e) {
        outcome = {
          key,
          contractId,
          status: 'error',
          apply,
          refusals: [],
          error: e instanceof Error ? e.message : String(e),
          durationMs: Date.now() - started,
        }
      }
    }
    markets.push(outcome)
    print('')
    for (const line of formatMarketOutcome(outcome, i + 1, todo.length))
      print(line)
    if (outcome.status === 'error' && stopOnError) {
      stoppedOnError = true
      break
    }
  }

  const counts: ConversionWaveReport['counts'] = {
    converted: 0,
    eligible: 0,
    already_converted: 0,
    refused: 0,
    not_found: 0,
    error: 0,
  }
  const refusalCounts: ConversionWaveReport['refusalCounts'] = {}
  for (const market of markets) {
    counts[market.status]++
    for (const code of uniq(market.refusals.map((r) => r.code)))
      refusalCounts[code] = (refusalCounts[code] ?? 0) + 1
  }
  const report: ConversionWaveReport = {
    tool: 'convert-mc-to-cpmm-multi-2',
    mode: apply ? 'apply' : 'dry-run',
    environment,
    operatorId,
    startedAt,
    finishedAt: new Date().toISOString(),
    listed: resolved.length,
    processed: markets.length,
    stoppedOnError,
    counts,
    refusalCounts,
    failed: counts.error > 0,
    markets,
  }
  print('')
  for (const line of formatWaveSummary(report)) print(line)
  return report
}

const fixed = (x: number | undefined, digits: number) =>
  x === undefined || !Number.isFinite(x) ? String(x) : x.toFixed(digits)

const table = (rows: string[][]) => {
  const widths = rows[0].map((_, column) =>
    Math.max(...rows.map((row) => row[column].length))
  )
  return rows.map(
    (row) =>
      '  ' +
      row
        .map((cell, column) =>
          column === 1
            ? cell.padEnd(widths[column])
            : cell.padStart(widths[column])
        )
        .join('  ')
        .trimEnd()
  )
}

const MAX_TABLE_ROWS = 60

// Each answer's pool, p and price, and what the pools pay if it wins, before
// and (where there is one) after.
export const formatSnapshots = (
  before: ConversionSnapshot,
  after: ConversionSnapshot | undefined
) => {
  const afterById = new Map((after?.answers ?? []).map((a) => [a.id, a]))
  const rows = [
    [
      '#',
      'answer',
      'pool YES',
      'pool NO',
      'p',
      'prob before',
      ...(after ? ['prob after'] : []),
      'pools pay if it wins',
      ...(after ? ['after'] : []),
    ],
    ...before.answers.slice(0, MAX_TABLE_ROWS).map((b) => {
      const a = afterById.get(b.id)
      const text = b.text.length > 28 ? b.text.slice(0, 27) + '…' : b.text
      return [
        String(b.index),
        `${text} (${b.id})`,
        fixed(b.poolYes, 6),
        fixed(b.poolNo, 6),
        after ? `${b.p} -> ${a?.p}` : String(b.p),
        fixed(b.prob, 12),
        ...(after ? [fixed(a?.prob, 12)] : []),
        fixed(before.poolPayoutIfWins[b.id], 6),
        ...(after ? [fixed(after.poolPayoutIfWins[b.id], 6)] : []),
      ]
    }),
  ]
  const lines = table(rows)
  if (before.answers.length > MAX_TABLE_ROWS)
    lines.push(`  … and ${before.answers.length - MAX_TABLE_ROWS} more answers`)
  lines.push(
    `  probabilities sum to ${fixed(before.probSum, 12)}` +
      (after ? ` -> ${fixed(after.probSum, 12)}` : '')
  )
  lines.push(
    `  pending liquidity ${fixed(before.pendingSubsidy.total, 6)}` +
      (after ? ` -> ${fixed(after.pendingSubsidy.total, 6)}` : '') +
      ` (market ${fixed(before.pendingSubsidy.market, 6)}, answers ${fixed(
        before.pendingSubsidy.answers,
        6
      )})`
  )
  return lines
}

const STATUS_LABELS: { [status in MarketOutcome['status']]: string } = {
  converted: 'CONVERTED',
  eligible: 'WOULD CONVERT',
  already_converted: 'ALREADY cpmm-multi-2',
  refused: 'REFUSED',
  not_found: 'NOT FOUND',
  error: 'ERROR',
}

export const formatMarketOutcome = (
  outcome: MarketOutcome,
  position: number,
  total: number
) => {
  const { market, before, after, conservation, liquidityProbe } = outcome
  const lines = [
    `[${position}/${total}] ${STATUS_LABELS[outcome.status]}  ${
      outcome.contractId
    }` +
      (market ? `  ${market.slug}  "${market.question}"` : '') +
      (outcome.key !== outcome.contractId && !market
        ? `  (listed as ${outcome.key})`
        : ''),
  ]
  if (market)
    lines.push(
      `  ${market.mechanism} ${market.outcomeType} ${market.token}, ${
        market.answerCount
      } answers${
        market.hasOtherAnswer ? ' (with Other)' : ''
      }, adding answers: ${market.addAnswersMode ?? 'not set'}, ${
        market.uniqueBettorCount
      } traders, total liquidity ${fixed(
        market.totalLiquidity,
        2
      )}, resting orders ${market.restingOrders}, last bet ${
        market.lastBetTime
          ? new Date(market.lastBetTime).toISOString()
          : 'never'
      }`
    )
  if (outcome.error) lines.push(`  ! ${outcome.error}`)
  for (const { code, reason, detail } of outcome.refusals)
    lines.push(`  x ${code}: ${reason}${detail ? ` [${detail}]` : ''}`)
  if (before) lines.push(...formatSnapshots(before, after))
  if (conservation)
    lines.push(
      conservation.conserved
        ? '  unchanged: every pool, probability, payout and the pending liquidity are identical before and after'
        : `  CHANGED: ${conservation.differences.join('; ')}`
    )
  if (liquidityProbe)
    lines.push(
      `  liquidity check: ${fixed(liquidityProbe.amount, 2)} added the ` +
        `cpmm-multi-2 way moves no probability by more than ${liquidityProbe.maxProbDrift.toExponential(
          1
        )} and adds ${fixed(liquidityProbe.minPayoutIncrease, 6)} to ${fixed(
          liquidityProbe.maxPayoutIncrease,
          6
        )} to what the pools pay in every outcome`
    )
  if (outcome.status === 'converted')
    lines.push(
      `  audit event ${outcome.auditEventId}; ` +
        (outcome.announcement?.error
          ? `page cache NOT refreshed: ${outcome.announcement.error}`
          : 'page cache refresh requested')
    )
  return lines
}

export const formatWaveSummary = (report: ConversionWaveReport) => {
  const { counts } = report
  const lines = [
    `${report.mode === 'apply' ? 'CONVERTED' : 'DRY RUN'}: looked at ${
      report.processed
    } of ${report.listed} listed markets`,
    report.mode === 'apply'
      ? `  converted            ${counts.converted}`
      : `  would convert        ${counts.eligible}`,
    `  already cpmm-multi-2 ${counts.already_converted}`,
    `  refused              ${counts.refused}`,
    `  not found            ${counts.not_found}`,
    `  failed unexpectedly  ${counts.error}`,
  ]
  const codes = Object.entries(report.refusalCounts)
  if (codes.length > 0) {
    lines.push('  refusals by reason (a market can have several):')
    for (const [code, n] of codes) lines.push(`    ${code}: ${n}`)
  }
  if (report.stoppedOnError)
    lines.push('  Stopped at the first failure (--stop-on-error).')
  if (report.mode === 'dry-run')
    lines.push('Nothing was written. Run again with --apply to convert.')
  return lines
}
