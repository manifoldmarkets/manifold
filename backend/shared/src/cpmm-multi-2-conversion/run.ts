// Converts a list of markets to cpmm-multi-2, one transaction a market, and
// reports what happened to each. The part of
// backend/scripts/convert-mc-to-cpmm-multi-2.ts that needs no credentials, so
// tests can run it.
import { CPMM_MULTI_2_CONVERSION_UPDATE, Visibility } from 'common/contract'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { chunk, uniq } from 'lodash'
import * as path from 'path'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { revalidateContractStaticProps } from 'shared/utils'
import { broadcastUpdatedContract } from 'shared/websockets/helpers'
import {
  ConversionReport,
  ConversionStatus,
  convertMarketToCpmmMulti2,
} from './convert'
import {
  ConversionKind,
  ConversionNoteCode,
  ConversionRefusalCode,
  ConversionSnapshot,
  independentPayoutKey,
} from './screens'

export type ConversionArgs = {
  apply: boolean
  operatorId?: string
  // Files of market ids or slugs, and ids or slugs given directly.
  files: string[]
  ids: string[]
  limit?: number
  stopOnError: boolean
  // Wave 2: convert markets with resting limit orders too.
  allowRestingOrders: boolean
  // Wave 3: convert independent markets (answers that don't sum to one), and
  // only those.
  independent: boolean
  out?: string
  // The environment the operator means to convert in, checked against the
  // one the script is connected to before anything is written.
  env?: string
}

export const CONVERSION_USAGE = `Converts cpmm-multi-1 multiple choice markets to cpmm-multi-2.
A dry run unless --apply is given. See dev-docs/cpmm-multi-2-conversion.md.

  npx ts-node convert-mc-to-cpmm-multi-2.ts <allowlist file> [more files]
  npx ts-node convert-mc-to-cpmm-multi-2.ts --ids <id or slug>,<id or slug>

  --apply              Convert the markets that pass. Needs --operator and --env.
  --operator <id>      User id of the admin the run is attributed to, recorded
                       with each market. (Or the OPERATOR_USER_ID environment
                       variable.)
  --env <prod|dev|local>
                       The database you mean to convert in. Refused if the
                       script is connected to another.
  --limit <n>          Stop after the first n markets of the list.
  --stop-on-error      Stop at the first market that fails unexpectedly.
  --allow-resting-orders
                       Wave 2: convert markets with limit orders neither
                       filled nor cancelled too. Without it they are refused
                       (resting_orders).
  --independent        Wave 3: convert independent markets (answers that
                       don't sum to one), and refuse linked ones (sums_to_one).
                       Without it, the reverse (not_sum_to_one). Takes markets
                       with resting limit orders, resolved answers and answers'
                       own pending liquidity.
  --out <path>         Where to write the JSON report (default: a new file in
                       the current directory).`

export const parseConversionArgs = (argv: string[]): ConversionArgs => {
  const args: ConversionArgs = {
    apply: false,
    files: [],
    ids: [],
    stopOnError: false,
    allowRestingOrders: false,
    independent: false,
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
    else if (arg === '--allow-resting-orders') args.allowRestingOrders = true
    else if (arg === '--independent') args.independent = true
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

const isUrl = (key: string) => /^https?:\/\//i.test(key)

// Market ids, slugs or URLs, one a line or separated by commas or spaces. A
// `#` at the start of a key starts a comment, to the end of the line. Keys are
// split first and only then read, so a comma always separates two keys, in a
// URL too (and a URL with a query or a fragment is refused: parseMarketUrl).
export const parseAllowlist = (text: string) => {
  const keys: string[] = []
  for (const line of text.split(/\r?\n/)) {
    for (const key of line.split(/[\s,]+/)) {
      if (key.startsWith('#')) break
      if (key.length > 0) keys.push(key)
    }
  }
  return uniq(keys)
}

// The hosts a market URL may name, by the database the script is connected
// to. Locally (or in tests, where there is none) any of them.
const MARKET_HOSTS: { [target: string]: string[] } = {
  PROD: [PROD_CONFIG.domain, `www.${PROD_CONFIG.domain}`],
  DEV: [DEV_CONFIG.domain],
}
const ANY_MARKET_HOST = [
  ...MARKET_HOSTS.PROD,
  ...MARKET_HOSTS.DEV,
  'localhost:3000',
]

// web/pages' own routes, which take the first part of a path before any
// username does, and web/pages/[username]'s, which take the second before any
// market's slug does. A test checks these against web/pages.
export const SITE_ROUTES = [
  '404',
  'about',
  'activity',
  'add-funds',
  'admin',
  'ai',
  'api',
  'browse',
  'calculator',
  'calibration',
  'charity',
  'checkout',
  'comments',
  'community-guidelines',
  'communityguidelines',
  'complexsystems',
  'cowp',
  'create',
  'create-post',
  'dashboard',
  'discord-bot',
  'election',
  'election2026',
  'embed',
  'explore',
  'feed',
  'home',
  'jobs',
  'lab',
  'leaderboards',
  'leagues',
  'link',
  'links',
  'live',
  'login',
  'mana-auction',
  'manachan',
  'me',
  'membership',
  'messages',
  'my-calibration',
  'news',
  'notifications',
  'og-test',
  'old-charity',
  'pakman',
  'payments',
  'perps',
  'post',
  'posts',
  'predictle',
  'press',
  'prize',
  'public-messages',
  'redeem',
  'referrals',
  'register-on-discord',
  'reports',
  'server-sitemap.xml',
  'shop',
  'sign-in-waiting',
  'sitemap',
  'sports',
  'stats',
  'styles',
  'todo',
  'topic',
  'tv',
  'twitch',
  'websocket-live',
  'welcomeoffer',
  'wrapped',
  'yap',
  'yc-s23',
]
export const USER_ROUTES = ['calibration']
// web/next.config.js's redirect sources. A path a redirect takes is not a
// market's page either: one whose first part is fixed takes that first part
// (as SITE_ROUTES do), and /:username/<x> takes <x> (as USER_ROUTES do). A
// test checks these against next.config.js.
export const REDIRECT_SOURCES = [
  '/community-guidelines/prize-faq',
  '/community-guidelines/prize-rules',
  '/supporter',
  '/politics',
  '/elections',
  '/api',
  '/api/v0',
  '/analytics',
  '/labs',
  '/store',
  '/versus',
  '/privacy',
  '/terms',
  '/mana-only-terms',
  '/sweepstakes-rules',
  '/data',
  '/umami',
  '/this-month',
  '/search',
  '/browse/for-you',
  '/find',
  '/groups',
  '/group/:slug*',
  '/browse/:slug+',
  '/old-posts/:slug*',
  '/questions',
  '/dashboard/:slug',
  '/sports/f1/f1',
  '/sports/world-cup',
  '/sports/racing',
  '/sports/racing/:topic',
  '/sports/all',
  '/sports/cl-2026',
  '/sports/pl-2526',
  '/sports/motorsports',
  '/sports/motorsports/:topic',
  '/sports/combat-sports',
  '/sports/combat-sports/:topic',
  '/home/:newsSlug*',
  '/news/:newsSlug*',
  '/:username/portfolio',
  '/browse',
  // The route check includes every source in next.config, including cache headers.
  '/trophy-badges/:path*',
]
const redirectParts = REDIRECT_SOURCES.map((source) =>
  source.split('/').filter((part) => part.length > 0)
)
const REDIRECTED_FIRST_PARTS = redirectParts
  .filter(([first]) => first !== undefined && !first.startsWith(':'))
  .map(([first]) => first)
const REDIRECTED_USER_PARTS = redirectParts
  .filter(([first, second]) => first?.startsWith(':') && second !== undefined)
  .map(([, second]) => second)

// Next.js matches a redirect's source without regard to case (/Group/x is
// redirected as /group/x is), so every part is compared that way. That also
// refuses a few URLs only a page route of another case would serve; a market's
// id always works instead.
const isRoutePart = (parts: string[], part: string) =>
  parts.some((route) => route.toLowerCase() === part.toLowerCase())

// A market's page is exactly https://<site>/<creator's username>/<slug>: no
// other path, no query, no fragment, no trailing slash, and neither part one
// of the site's own routes.
export const parseMarketUrl = (
  url: string,
  target?: string
): { username: string; slug: string } | { invalid: string } => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { invalid: 'not a URL' }
  }
  const hosts = (target && MARKET_HOSTS[target]) || ANY_MARKET_HOST
  if (!hosts.includes(parsed.host))
    return {
      invalid: `${parsed.host} is not where ${
        target ?? 'these'
      } markets are (${hosts.join(', ')})`,
    }
  if (parsed.search || parsed.hash || /[?#]/.test(url))
    return { invalid: 'a URL with a query or a fragment: list the bare URL' }
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)$/)
  if (!match) return { invalid: `${parsed.pathname} is not a market's page` }
  const [username, slug] = [match[1], match[2]].map((part) =>
    decodeURIComponent(part)
  )
  if (
    isRoutePart(SITE_ROUTES, username) ||
    isRoutePart(REDIRECTED_FIRST_PARTS, username)
  )
    return { invalid: `/${username}/... is a page of the site, not a market` }
  if (isRoutePart(USER_ROUTES, slug))
    return { invalid: `/${username}/${slug} is the user's ${slug} page` }
  if (isRoutePart(REDIRECTED_USER_PARTS, slug))
    return { invalid: `/${username}/${slug} redirects to another page` }
  return { username, slug }
}

export type ResolvedMarketKey = {
  key: string
  // The market the key names, if it names exactly one.
  contractId: string | undefined
  // The markets a key names when it names more than one: an id that is also
  // another market's slug, or a slug two markets share, in a URL too whatever
  // user it names. None is converted; only a market's id tells them apart.
  ambiguous?: string[]
  // Why a key can't name a market: a URL that isn't a market's page, on
  // another site, or whose user didn't create the market with that slug.
  invalid?: string
}

// The market each key names: a URL by its slug and its creator, anything
// else by id or by slug. A key that could name two markets names neither. A
// market named twice is kept once.
export const resolveMarketKeys = async (
  pg: SupabaseDirectClient,
  keys: string[],
  target?: string
): Promise<ResolvedMarketKey[]> => {
  const lookups = keys.map((key) => {
    if (!isUrl(key)) return { key }
    const url = parseMarketUrl(key, target)
    return 'invalid' in url ? { key, invalid: url.invalid } : { key, url }
  })
  const values = uniq(
    lookups.flatMap((l) =>
      'url' in l && l.url ? [l.url.slug] : 'invalid' in l ? [] : [l.key]
    )
  )
  const rows: { id: string; slug: string | null; creator: string | null }[] = []
  for (const batch of chunk(values, 500)) {
    rows.push(
      ...(await pg.manyOrNone<{
        id: string
        slug: string | null
        creator: string | null
      }>(
        `select id, slug, data->>'creatorUsername' as creator from contracts
        where id in ($1:list) or slug in ($1:list)`,
        [batch]
      ))
    )
  }
  const ids = new Set(rows.map((r) => r.id))
  const bySlug = new Map<string, typeof rows>()
  for (const row of rows)
    if (row.slug !== null)
      bySlug.set(row.slug, [...(bySlug.get(row.slug) ?? []), row])

  const seen = new Set<string>()
  const resolved: ResolvedMarketKey[] = []
  for (const lookup of lookups) {
    const { key } = lookup
    if ('invalid' in lookup && lookup.invalid !== undefined) {
      resolved.push({ key, contractId: undefined, invalid: lookup.invalid })
      continue
    }
    let named: string[]
    if ('url' in lookup && lookup.url) {
      const { username, slug } = lookup.url
      // Every market with the slug: the site shows whichever it finds first,
      // whatever user the URL names, so two of them is ambiguous.
      const withSlug = bySlug.get(slug) ?? []
      named = uniq(withSlug.map((r) => r.id))
      if (named.length === 1 && withSlug[0].creator !== username) {
        resolved.push({
          key,
          contractId: undefined,
          invalid: `${slug} was created by ${uniq(
            withSlug.map((r) => r.creator)
          ).join(', ')}, not ${username}`,
        })
        continue
      }
    } else
      named = uniq([
        ...(ids.has(key) ? [key] : []),
        ...(bySlug.get(key) ?? []).map((r) => r.id),
      ])
    if (named.length > 1) {
      resolved.push({ key, contractId: undefined, ambiguous: named.sort() })
      continue
    }
    const contractId = named[0]
    if (contractId !== undefined) {
      if (seen.has(contractId)) continue
      seen.add(contractId)
    }
    resolved.push({ key, contractId })
  }
  return resolved
}

export type ConversionAnnouncement = {
  // Whether a request to rebuild the market's page was sent. Only production
  // has one to send; elsewhere this sends nothing and still says true. What
  // the page cache made of the request isn't known here.
  revalidationRequested: boolean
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
  if (report.status !== 'converted' || !market)
    return { revalidationRequested: false }
  try {
    broadcastUpdatedContract(market.visibility as Visibility, {
      id: contractId,
      ...CPMM_MULTI_2_CONVERSION_UPDATE,
    })
    await revalidateContractStaticProps({
      creatorUsername: market.creatorUsername,
      slug: market.slug,
    })
    return { revalidationRequested: true }
  } catch (e) {
    return {
      revalidationRequested: false,
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

export type MarketOutcome = Omit<ConversionReport, 'status'> & {
  // The id or slug the market was listed by.
  key: string
  // 'error' is a failure nothing above explains: the market is as it was (its
  // transaction rolled back), and the run exits non-zero. 'not_found',
  // 'ambiguous' and 'invalid' are keys that don't name exactly one market (see
  // resolveMarketKeys): a dry run reports them, a real run refuses to start,
  // and either exits non-zero.
  status: ConversionStatus | 'error' | 'ambiguous' | 'invalid'
  error?: string
  announcement?: ConversionAnnouncement
  // How many times it was found busy and tried again.
  busyRetries?: number
  durationMs: number
}

export type ConversionWaveReport = {
  tool: 'convert-mc-to-cpmm-multi-2'
  mode: 'apply' | 'dry-run'
  environment?: string
  operatorId?: string
  runner?: { [key: string]: string }
  startedAt: string
  finishedAt: string
  // Markets listed, and how many of them were looked at (fewer with --limit,
  // or after --stop-on-error).
  listed: number
  processed: number
  stoppedOnError: boolean
  // Whether markets with resting limit orders were taken (wave 2).
  allowRestingOrders: boolean
  // Which markets the run converts (wave 3: --independent).
  kind: ConversionKind
  counts: { [status in MarketOutcome['status']]: number }
  refusalCounts: { [code in ConversionRefusalCode]?: number }
  // How many markets not refused have each note.
  noteCounts: { [code in ConversionNoteCode]?: number }
  // True when any market failed unexpectedly, or any key named no one
  // market. A market still busy after its retries isn't a failure: run the
  // list again.
  failed: boolean
  // Lines the printer failed to take. The report holds everything anyway.
  printFailures: number
  markets: MarketOutcome[]
}

export type ConversionWaveOptions = {
  apply: boolean
  operatorId?: string
  runner?: { [key: string]: string }
  environment?: string
  limit?: number
  stopOnError?: boolean
  // Wave 2: take markets with resting limit orders too (ScreenOptions).
  allowRestingOrders?: boolean
  // Wave 3: convert independent markets, and only those.
  independent?: boolean
  // How long to wait before each new try of a busy market (ms).
  busyRetryDelaysMs?: number[]
  // Takes each line of the report as it is made. Silent if not given.
  print?: (line: string) => void
  // Replaces announceConversion (tests).
  announce?: (report: ConversionReport) => Promise<ConversionAnnouncement>
}

export const CONVERSION_BUSY_RETRY_DELAYS_MS = [1000, 3000]

const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : String(e)

export const runConversionWave = async (
  pg: SupabaseDirectClient,
  keys: string[],
  options: ConversionWaveOptions
): Promise<ConversionWaveReport> => {
  const { apply, operatorId, runner, environment, limit, stopOnError } = options
  const allowRestingOrders = options.allowRestingOrders === true
  const independent = options.independent === true
  const kind: ConversionKind = independent ? 'independent' : 'linked'
  // Printing never stops the run: after a commit above all, the report must
  // still be made and returned.
  let printFailures = 0
  const print = (line: string) => {
    try {
      options.print?.(line)
    } catch {
      printFailures++
    }
  }
  const announce = options.announce ?? announceConversion
  const busyRetryDelaysMs =
    options.busyRetryDelaysMs ?? CONVERSION_BUSY_RETRY_DELAYS_MS
  if (apply && !operatorId)
    throw new Error('Converting markets needs the id of the admin doing it.')

  const startedAt = new Date().toISOString()
  const resolved = await resolveMarketKeys(pg, keys, environment)
  const unusable = resolved.filter(
    (r) => r.ambiguous || r.invalid || r.contractId === undefined
  )
  if (apply && unusable.length > 0)
    throw new Error(
      `Nothing converted: ${unusable
        .map((r) =>
          r.ambiguous
            ? `${r.key} could be any of ${r.ambiguous.join(', ')}`
            : r.invalid
            ? `${r.key}: ${r.invalid}`
            : `${r.key} names no market`
        )
        .join('; ')}. List those markets by id or by their own page's URL.`
    )
  const todo = limit === undefined ? resolved : resolved.slice(0, limit)
  print(
    `${apply ? 'CONVERTING' : 'DRY RUN'}: ${todo.length} of ${
      resolved.length
    } listed markets${environment ? ` on ${environment}` : ''}, ${
      independent ? 'independent markets only' : 'linked markets only'
    }${
      allowRestingOrders && !independent
        ? ', markets with resting limit orders too'
        : ''
    }`
  )

  const markets: MarketOutcome[] = []
  let stoppedOnError = false
  for (const [i, { key, contractId, ambiguous, invalid }] of todo.entries()) {
    const started = Date.now()
    let outcome: MarketOutcome
    if (ambiguous || invalid) {
      outcome = {
        key,
        contractId: key,
        status: ambiguous ? 'ambiguous' : 'invalid',
        apply,
        kind,
        refusals: [],
        error: ambiguous ? `could be any of ${ambiguous.join(', ')}` : invalid,
        durationMs: 0,
      }
    } else if (contractId === undefined) {
      outcome = {
        key,
        contractId: key,
        status: 'not_found',
        apply,
        kind,
        refusals: [],
        durationMs: 0,
      }
    } else {
      try {
        let report = await convertMarketToCpmmMulti2(pg, contractId, {
          apply,
          operatorId,
          runner,
          allowRestingOrders,
          independent,
        })
        let busyRetries = 0
        while (
          report.status === 'busy' &&
          busyRetries < busyRetryDelaysMs.length
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, busyRetryDelaysMs[busyRetries])
          )
          busyRetries++
          report = await convertMarketToCpmmMulti2(pg, contractId, {
            apply,
            operatorId,
            runner,
            allowRestingOrders,
            independent,
          })
        }
        outcome = {
          ...report,
          key,
          durationMs: Date.now() - started,
          ...(busyRetries > 0 ? { busyRetries } : {}),
        }
      } catch (e) {
        outcome = {
          key,
          contractId,
          status: 'error',
          apply,
          kind,
          refusals: [],
          error: errorMessage(e),
          durationMs: Date.now() - started,
        }
      }
    }
    // A committed conversion stays reported as converted, with its audit
    // event, whatever goes wrong telling pages or printing it.
    if (outcome.status === 'converted') {
      try {
        outcome.announcement = await announce(outcome as ConversionReport)
      } catch (e) {
        outcome.announcement = {
          revalidationRequested: false,
          error: errorMessage(e),
        }
      }
    }
    markets.push(outcome)
    print('')
    try {
      for (const line of formatMarketOutcome(outcome, i + 1, todo.length))
        print(line)
    } catch (e) {
      print(
        `[${i + 1}/${todo.length}] ${outcome.status} ${
          outcome.contractId
        } (could not print it: ${errorMessage(e)})`
      )
    }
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
    busy: 0,
    not_found: 0,
    ambiguous: 0,
    invalid: 0,
    error: 0,
  }
  const refusalCounts: ConversionWaveReport['refusalCounts'] = {}
  const noteCounts: ConversionWaveReport['noteCounts'] = {}
  for (const market of markets) {
    counts[market.status]++
    for (const code of uniq(market.refusals.map((r) => r.code)))
      refusalCounts[code] = (refusalCounts[code] ?? 0) + 1
    if (market.refusals.length === 0)
      for (const code of uniq((market.notes ?? []).map((n) => n.code)))
        noteCounts[code] = (noteCounts[code] ?? 0) + 1
  }
  const report: ConversionWaveReport = {
    tool: 'convert-mc-to-cpmm-multi-2',
    mode: apply ? 'apply' : 'dry-run',
    environment,
    operatorId,
    ...(runner ? { runner } : {}),
    startedAt,
    finishedAt: new Date().toISOString(),
    listed: resolved.length,
    processed: markets.length,
    stoppedOnError,
    allowRestingOrders,
    kind,
    counts,
    refusalCounts,
    noteCounts,
    failed:
      counts.error > 0 ||
      counts.ambiguous > 0 ||
      counts.invalid > 0 ||
      counts.not_found > 0,
    printFailures: 0,
    markets,
  }
  print('')
  try {
    for (const line of formatWaveSummary(report)) print(line)
  } catch (e) {
    print(`(could not print the summary: ${errorMessage(e)})`)
  }
  report.printFailures = printFailures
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
// and (where there is one) after. On an independent market, what the pools
// pay if it resolves YES and if it resolves NO.
export const formatSnapshots = (
  before: ConversionSnapshot,
  after: ConversionSnapshot | undefined
) => {
  if (before.kind === 'independent')
    return formatIndependentSnapshots(before, after)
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
      const text = String(b.text ?? '')
      const shown = text.length > 28 ? text.slice(0, 27) + '…' : text
      return [
        String(b.index),
        `${shown} (${b.id})`,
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

const formatIndependentSnapshots = (
  before: ConversionSnapshot,
  after: ConversionSnapshot | undefined
) => {
  const afterById = new Map((after?.answers ?? []).map((a) => [a.id, a]))
  const pays = (
    snapshot: ConversionSnapshot,
    id: string,
    outcome: 'YES' | 'NO'
  ) => {
    const x = snapshot.poolPayoutIfWins[independentPayoutKey(id, outcome)]
    return x === undefined ? 'resolved' : fixed(x, 6)
  }
  const rows = [
    [
      '#',
      'answer',
      'pool YES',
      'pool NO',
      'p',
      'prob before',
      ...(after ? ['prob after'] : []),
      'pending',
      'pools pay if YES',
      ...(after ? ['after'] : []),
      'if NO',
      ...(after ? ['after'] : []),
    ],
    ...before.answers.slice(0, MAX_TABLE_ROWS).map((b) => {
      const a = afterById.get(b.id)
      const text = String(b.text ?? '')
      const shown = text.length > 28 ? text.slice(0, 27) + '…' : text
      return [
        String(b.index),
        `${shown} (${b.id})`,
        fixed(b.poolYes, 6),
        fixed(b.poolNo, 6),
        after ? `${b.p} -> ${a?.p}` : String(b.p),
        fixed(b.prob, 12),
        ...(after ? [fixed(a?.prob, 12)] : []),
        fixed(b.subsidyPool, 6),
        pays(before, b.id, 'YES'),
        ...(after ? [pays(after, b.id, 'YES')] : []),
        pays(before, b.id, 'NO'),
        ...(after ? [pays(after, b.id, 'NO')] : []),
      ]
    }),
  ]
  const lines = table(rows)
  if (before.answers.length > MAX_TABLE_ROWS)
    lines.push(`  … and ${before.answers.length - MAX_TABLE_ROWS} more answers`)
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
  busy: 'BUSY (run it again)',
  not_found: 'NOT FOUND',
  ambiguous: 'AMBIGUOUS',
  invalid: 'NOT A MARKET',
  error: 'ERROR',
}

export const formatMarketOutcome = (
  outcome: MarketOutcome,
  position: number,
  total: number
) => {
  const { market, before, after, conservation, liquidityProbes } = outcome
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
      } traders, total liquidity ${fixed(market.totalLiquidity, 2)}, ${
        market.liquidityProviders
      } liquidity provisions, resting orders ${
        market.restingOrders
      }, last bet ${
        market.lastBetTime
          ? new Date(market.lastBetTime).toISOString()
          : 'never'
      }`
    )
  if (outcome.error) lines.push(`  ! ${outcome.error}`)
  if (outcome.busy)
    lines.push(
      `  ! busy${
        outcome.busyRetries ? ` after ${outcome.busyRetries} more tries` : ''
      }: ${outcome.busy}`
    )
  for (const { code, reason, detail } of outcome.refusals)
    lines.push(`  x ${code}: ${reason}${detail ? ` [${detail}]` : ''}`)
  for (const { code, note, detail } of outcome.notes ?? [])
    lines.push(`  ~ ${code}: ${note}${detail ? ` [${detail}]` : ''}`)
  if (before) lines.push(...formatSnapshots(before, after))
  if (conservation)
    lines.push(
      conservation.conserved
        ? '  unchanged: every pool, probability, payout and the pending liquidity are identical before and after'
        : `  CHANGED: ${conservation.differences.join('; ')}`
    )
  for (const probe of liquidityProbes ?? [])
    lines.push(
      `  liquidity check${probe.scope ? ` (${probe.scope})` : ''}: ${fixed(
        probe.amount,
        2
      )} added the cpmm-multi-2 way moves no probability by more than ${probe.maxProbDrift.toExponential(
        1
      )} and adds ${fixed(probe.minPayoutIncrease, 6)} to ${fixed(
        probe.maxPayoutIncrease,
        6
      )} to ${
        probe.scope
          ? 'the pools and pending liquidity'
          : 'what the pools pay in every outcome'
      }`
    )
  if (outcome.status === 'converted')
    lines.push(
      `  audit event ${outcome.auditEventId}; ` +
        (outcome.announcement?.error
          ? `page cache NOT asked to refresh: ${outcome.announcement.error}`
          : 'page cache refresh requested')
    )
  return lines
}

export const formatWaveSummary = (report: ConversionWaveReport) => {
  const { counts } = report
  const lines = [
    `${report.mode === 'apply' ? 'CONVERTED' : 'DRY RUN'}: looked at ${
      report.processed
    } of ${report.listed} listed markets, ${report.kind} markets only${
      report.allowRestingOrders && report.kind === 'linked'
        ? ' (resting limit orders allowed)'
        : ''
    }`,
    report.mode === 'apply'
      ? `  converted            ${counts.converted}`
      : `  would convert        ${counts.eligible}`,
    `  already cpmm-multi-2 ${counts.already_converted}`,
    `  refused              ${counts.refused}`,
    `  busy (run again)     ${counts.busy}`,
    `  not found            ${counts.not_found}`,
    `  ambiguous key        ${counts.ambiguous}`,
    `  not a market's URL   ${counts.invalid}`,
    `  failed unexpectedly  ${counts.error}`,
  ]
  const codes = Object.entries(report.refusalCounts)
  if (codes.length > 0) {
    lines.push('  refusals by reason (a market can have several):')
    for (const [code, n] of codes) lines.push(`    ${code}: ${n}`)
  }
  const notes = Object.entries(report.noteCounts)
  if (notes.length > 0) {
    lines.push('  notes on markets not refused (a market can have several):')
    for (const [code, n] of notes) lines.push(`    ${code}: ${n}`)
  }
  if (report.stoppedOnError)
    lines.push('  Stopped at the first failure (--stop-on-error).')
  if (report.mode === 'dry-run')
    lines.push('Nothing was written. Run again with --apply to convert.')
  return lines
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']

// The database the script writes to, named as --env names it: from what
// createSupabaseDirectClient connects to (SUPABASE_HOST under LOCAL_ONLY,
// otherwise the Supabase instance), not from the Firebase project, which a
// stray NEXT_PUBLIC_FIREBASE_ENV or SUPABASE_INSTANCE_ID can contradict.
// LOCAL_ONLY counts as local only on this machine's own address.
export const conversionTarget = (connection: {
  localOnly: boolean
  localHost?: string
  instanceId?: string
}) =>
  connection.localOnly
    ? LOOPBACK_HOSTS.includes((connection.localHost ?? '').toLowerCase())
      ? 'LOCAL'
      : `host ${connection.localHost}`
    : connection.instanceId === PROD_CONFIG.supabaseInstanceId
    ? 'PROD'
    : connection.instanceId === DEV_CONFIG.supabaseInstanceId
    ? 'DEV'
    : `instance ${connection.instanceId}`

// What a database on this machine must say of itself (its comment, set with
// `comment on database postgres is 'manifold local rehearsal'`) to count as
// local. A loopback address alone proves nothing: it can be a tunnel to prod.
// Dev's and prod's databases keep Postgres's default comment.
export const LOCAL_DATABASE_MARKER = 'manifold local rehearsal'

// LOCAL only where the database carries the marker; anything else on a
// loopback address is named so that a real run refuses it.
export const confirmLocalTarget = async (
  pg: SupabaseDirectClient,
  target: string
) => {
  if (target !== 'LOCAL') return target
  const row = await pg.oneOrNone<{ comment: string | null }>(
    `select shobj_description(oid, 'pg_database') as comment
    from pg_database where datname = current_database()`
  )
  return row?.comment === LOCAL_DATABASE_MARKER
    ? 'LOCAL'
    : 'a database on a loopback address without the local marker'
}

// Refuses to convert anything unless --env names the database the script is
// connected to, and the operator is an admin there (any user, locally).
export const checkApplyPreconditions = async (
  pg: SupabaseDirectClient,
  target: string,
  env: string | undefined,
  operatorId: string | undefined
) => {
  const admins =
    target === 'PROD'
      ? PROD_CONFIG.adminIds
      : target === 'DEV'
      ? DEV_CONFIG.adminIds
      : target === 'LOCAL'
      ? undefined
      : null
  if (admins === null)
    throw new Error(
      `Connected to ${target}, which is not prod, dev or a database on this machine.`
    )
  if (env?.toUpperCase() !== target)
    throw new Error(
      `This would convert markets on ${target}. Pass --env ${target.toLowerCase()} to confirm that is the database you mean.`
    )
  if (!operatorId)
    throw new Error(
      'Pass --operator <user id> (or set OPERATOR_USER_ID): the admin converting these markets, recorded with each one.'
    )
  if (admins && !admins.includes(operatorId))
    throw new Error(`${operatorId} is not an admin on ${target}.`)
  const user = await pg.oneOrNone<{ id: string }>(
    `select id from users where id = $1`,
    [operatorId]
  )
  if (!user) throw new Error(`There is no user ${operatorId} on ${target}.`)
}

export type ConversionCommandIO = {
  // conversionTarget of the connection pg is on.
  target: string
  readFile: (file: string) => string
  writeFile: (file: string, text: string) => void
  print: (line: string) => void
  // Where the run comes from, recorded with each conversion.
  runner?: { [key: string]: string }
  // Replaces announceConversion (tests).
  announce?: ConversionWaveOptions['announce']
  busyRetryDelaysMs?: number[]
}

// What backend/scripts/convert-mc-to-cpmm-multi-2.ts runs: the options, the
// checks before anything is written, the wave, and the JSON report. Returns
// the exit code: 1 when any market failed unexpectedly or any key named no
// one market.
export const runConversionCommand = async (
  pg: SupabaseDirectClient,
  argv: string[],
  io: ConversionCommandIO
): Promise<{
  exitCode: number
  report?: ConversionWaveReport
  reportFile?: string
}> => {
  const args = parseConversionArgs(argv)
  // Printing never stops the command (see runConversionWave).
  const print = (line: string) => {
    try {
      io.print(line)
    } catch {
      // The report file holds everything.
    }
  }
  if (args.files.length === 0 && args.ids.length === 0) {
    print(CONVERSION_USAGE)
    return { exitCode: 1 }
  }
  const operatorId = args.operatorId ?? process.env.OPERATOR_USER_ID
  const target = await confirmLocalTarget(pg, io.target)
  print(`Connected to ${target}.`)
  if (args.apply)
    await checkApplyPreconditions(pg, target, args.env, operatorId)

  const keys = [
    ...args.files.flatMap((file) => parseAllowlist(io.readFile(file))),
    ...args.ids,
  ]
  if (keys.length === 0) throw new Error('The allowlist names no markets.')

  // The report's file is written once before anything is converted, so a
  // destination that can't be written stops the run while nothing has.
  const mode = args.apply ? 'apply' : 'dry-run'
  const reportFile = path.resolve(
    args.out ??
      `cpmm-multi-2-conversion-${mode}-${new Date()
        .toISOString()
        .replace(/[:.]/g, '-')}.json`
  )
  const writeStatus = (status: string) =>
    io.writeFile(
      reportFile,
      JSON.stringify(
        { tool: 'convert-mc-to-cpmm-multi-2', mode, status, at: new Date() },
        null,
        2
      )
    )
  writeStatus('in progress: the full report replaces this when the run ends')

  let report: ConversionWaveReport
  try {
    report = await runConversionWave(pg, keys, {
      apply: args.apply,
      operatorId: args.apply ? operatorId : undefined,
      runner: io.runner,
      environment: target,
      limit: args.limit,
      stopOnError: args.stopOnError,
      allowRestingOrders: args.allowRestingOrders,
      independent: args.independent,
      busyRetryDelaysMs: io.busyRetryDelaysMs,
      print: io.print,
      announce: io.announce,
    })
  } catch (e) {
    // The wave refuses to start (an unusable key) before converting anything.
    writeStatus(`stopped before converting anything: ${errorMessage(e)}`)
    throw e
  }

  io.writeFile(reportFile, JSON.stringify(report, null, 2))
  print(`\nReport written to ${reportFile}`)
  return { exitCode: report.failed ? 1 : 0, report, reportFile }
}
