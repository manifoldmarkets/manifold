// Creates the markets behind "What changes, and when?" on /ai, listed in
// markets.ts. Each is created UNLISTED under an id fixed in advance, read back
// and checked against the list, and only then made public. See README.md.
//
// From backend/scripts:
//
//   Dry run (default; reads and writes nothing on the site):
//     npx ts-node --transpile-only ai-series/create-ai-series.ts
//
//   Read-only check against the site (are the ids free, do the topics exist):
//     npx ts-node --transpile-only ai-series/create-ai-series.ts --online --env prod
//
//   Create (Tod only; the key is read from the environment, never the command
//   line, and never printed):
//     $env:MANIFOLD_API_KEY = '<the creating account's key>'
//     npx ts-node --transpile-only ai-series/create-ai-series.ts --apply `
//       --env prod --creator-username ManifoldAI --max-mana 7000
//
// Options: --only <regex on key>  --liquidity-tier <100|1000|10000|100000>
// --pace-ms <ms between requests>
//
// It is safe to run again: a market that already exists under its id and
// matches the list is left as it is (and made public if it was not yet), and
// nothing is created twice because the id is the create request's key.

import { aiSeriesCreatorIds } from 'common/ai-hub'
import {
  API_BASES,
  ApiError,
  makeApi,
  MarketRow,
  WEB_BASES,
} from '../elections-2028/api'
import {
  answersOf,
  buildPayload,
  CLOSE_TIME,
  costOf,
  DEFAULT_LIQUIDITY_TIER,
  descriptionOf,
  ENTRIES,
  idOf,
  labelOf,
  mismatches,
  SeriesEntry,
  validateEntries,
} from './markets'

type Args = Record<string, string | boolean>

function parseArgs(argv: string[]): Args {
  const out: Args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true
    else {
      out[a.slice(2)] = next
      i++
    }
  }
  return out
}

const KNOWN_ARGS = [
  'online',
  'apply',
  'env',
  'creator-username',
  'max-mana',
  'only',
  'liquidity-tier',
  'pace-ms',
]

const mana = (n: number) => `M${n.toLocaleString('en-US')}`
const say = (line = '') => console.log(line)

class Stop extends Error {}
function stop(message: string): never {
  throw new Stop(message)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function printPlan(entries: SeriesEntry[], liquidityTier: number) {
  const years = answersOf()
  say(`${entries.length} markets, each a set of ${years.length} yes/no answers`)
  say(`Answers: ${years.join(', ')}`)
  say(`Closes: ${CLOSE_TIME}`)
  say()
  for (const entry of entries) {
    say(`${labelOf(entry.key)}  [${entry.key}]  id ${idOf(entry)}`)
    say(`  ${entry.question}`)
    say(
      `  Opens at: ${years
        .map((year, i) => `${year} ${entry.openingOdds[i]}%`)
        .join(', ')}`
    )
    say(`  Topics: ${entry.topics.join(', ')}`)
    say(`  Costs: ${mana(costOf(liquidityTier))}`)
    say('  Description:')
    for (const line of descriptionOf(entry).split(/\n/))
      say(line ? `    ${line}` : '')
    say()
  }
  say(
    `Total to create all ${entries.length}: ${mana(
      entries.length * costOf(liquidityTier)
    )}`
  )
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  for (const key of Object.keys(args))
    if (!KNOWN_ARGS.includes(key)) stop(`Unknown option --${key}`)

  const liquidityTier = Number(args['liquidity-tier'] ?? DEFAULT_LIQUIDITY_TIER)
  const errors = validateEntries(ENTRIES, liquidityTier)
  if (errors.length > 0)
    stop(`The list is not ready:\n  ${errors.join('\n  ')}`)

  const only = typeof args.only === 'string' ? new RegExp(args.only) : undefined
  const entries = ENTRIES.filter((e) => !only || only.test(e.key))
  if (entries.length === 0) stop('--only matches no market.')

  printPlan(entries, liquidityTier)

  const apply = args.apply === true
  if (!apply && args.online !== true) {
    say()
    say('Dry run: nothing was read from or written to the site.')
    return
  }

  if (args.env !== 'prod' && args.env !== 'dev')
    stop('Say which site: --env prod or --env dev.')
  const env = args.env as 'prod' | 'dev'
  const creatorIds = aiSeriesCreatorIds(env === 'dev' ? 'DEV' : 'PROD')
  const apiKey = apply ? process.env.MANIFOLD_API_KEY : undefined
  if (apply && !apiKey)
    stop('Set MANIFOLD_API_KEY in the environment to create markets.')
  const api = makeApi({
    apiBase: API_BASES[env],
    apiKey,
    allowWrites: apply,
    paceMs: Number(args['pace-ms'] ?? 300),
  })
  const urlOf = (market: MarketRow) =>
    market.url ?? `${WEB_BASES[env]}/${market.creatorUsername}/${market.slug}`

  say()
  say(`Checking ${API_BASES[env]} (read-only)...`)

  // Topics. A missing one would be dropped by the site without a word.
  const slugs = [...new Set(entries.flatMap((e) => e.topics))]
  const groupIds = new Map<string, string>()
  for (const slug of slugs) {
    const group = await api.getGroup(slug)
    if (group) groupIds.set(slug, group.id)
    else if (env === 'prod') stop(`Topic "${slug}" does not exist.`)
    else say(`  Topic "${slug}" does not exist on dev: left off.`)
  }

  // What is under each id today.
  const existing = new Map<string, MarketRow>()
  for (const entry of entries) {
    const market = await api.getMarket(idOf(entry), { fresh: true })
    if (!market) {
      say(`  ${entry.key}: id ${idOf(entry)} is free`)
      continue
    }
    existing.set(entry.key, market)
    const problems = mismatches(entry, market, { creatorIds, fresh: false })
    say(
      `  ${entry.key}: already exists at ${urlOf(market)}` +
        (problems.length > 0
          ? `\n    but ${problems.join('\n    but ')}`
          : ' and matches the list')
    )
  }
  const toCreate = entries.filter((e) => !existing.has(e.key))
  say(
    `  ${toCreate.length} to create, costing ${mana(
      toCreate.length * costOf(liquidityTier)
    )}`
  )

  if (!apply) {
    say()
    say('Read-only check: nothing was written.')
    return
  }

  // Everything below writes to the site.
  const me = await api.me()
  if (
    typeof args['creator-username'] !== 'string' ||
    args['creator-username'] !== me.username
  )
    stop(
      `The key belongs to @${me.username}. Pass --creator-username ${me.username} to confirm that is the account to create from.`
    )
  if (!creatorIds.includes(me.id))
    stop(
      `@${me.username} is not an account the page reads this series from (see AI_SERIES_CREATOR_IDS in common/src/ai-hub.ts).`
    )
  const maxMana = Number(args['max-mana'])
  if (!Number.isFinite(maxMana) || maxMana <= 0)
    stop('Pass --max-mana <the most this run may spend>.')
  const cost = toCreate.length * costOf(liquidityTier)
  if (cost > maxMana)
    stop(
      `This run would spend ${mana(cost)}, over --max-mana ${mana(maxMana)}.`
    )
  if (!(me.balance >= cost))
    stop(
      `@${me.username} has ${mana(me.balance)}, and this needs ${mana(cost)}.`
    )

  say()
  say(`Creating as @${me.username}...`)
  for (const entry of entries) {
    const id = idOf(entry)
    const before = existing.get(entry.key)
    if (before) {
      const problems = mismatches(entry, before, { creatorIds, fresh: false })
      if (problems.length > 0)
        stop(
          `${
            entry.key
          }: the market under id ${id} is not this one (${problems.join(
            '; '
          )}). Nothing more was created.`
        )
      // Public already, or created by an earlier run that stopped before
      // this step. Asking again changes nothing if it is.
      await api.publishMarket(id)
      say(`  ${entry.key}: already there, public: ${urlOf(before)}`)
      continue
    }

    const payload = buildPayload({
      entry,
      groupIds: entry.topics.flatMap((slug) => groupIds.get(slug) ?? []),
      liquidityTier,
    })
    try {
      await api.createMarket(payload)
    } catch (err) {
      // No answer, or a server error: the market may exist all the same, so
      // look for it under its id before giving up.
      if (!(err instanceof ApiError) || err.kind !== 'ambiguous') throw err
      say(`  ${entry.key}: no clear answer from the site, checking...`)
    }

    let created: MarketRow | undefined
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
      if (attempt > 0) await sleep(2000)
      created = await api.getMarket(id, { fresh: true })
    }
    if (!created)
      return stop(
        `${entry.key}: could not find the market under id ${id} after creating it. Run again to retry; nothing is created twice.`
      )
    const problems = mismatches(entry, created, { creatorIds, fresh: true })
    if (problems.length > 0)
      stop(
        `${entry.key}: created UNLISTED at ${urlOf(
          created
        )} but it does not match the list (${problems.join(
          '; '
        )}). It was not made public. Nothing more was created.`
      )
    await api.publishMarket(id)
    say(`  ${entry.key}: created and public: ${urlOf(created)}`)
  }
  say()
  say(
    'Done. A line appears on /ai once its market has 15 traders and the API has rebuilt the page (a few minutes).'
  )
}

main().catch((err) => {
  // Never the request or its headers: the key must not reach the log.
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(err instanceof Stop ? 2 : 1)
})
