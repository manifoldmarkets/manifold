// Creates the markets the AI page (/ai) is built on. There are two lists:
//
//   series  the seven behind "What changes, and when?" (markets.ts)
//   board   the three sets behind "AI's to-do list" (board-sets.ts)
//
// Each market is created UNLISTED under an id fixed in advance, read back and
// checked against its list, and only then made public. See README.md.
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
// Options: --list <series|board|all> (series if left out)
// --only <regex on key>  --liquidity-tier <100|1000|10000|100000>
// --pace-ms <ms between requests>
//
// It is safe to run again: a market that already exists under its id and
// matches the list answer for answer is left as it is (and made public if it
// was not yet), and nothing is created twice because the id is the create
// request's key. A market that is still unlisted is held to every check a
// just-created one is, so a run never makes public what an earlier run
// refused to. A public set may have answers its creator added since.

import { aiSeriesCreatorIds } from 'common/ai-hub'
import {
  API_BASES,
  ApiError,
  makeApi,
  MarketRow,
  WEB_BASES,
} from '../elections-2028/api'
import { BOARD_SETS, boardMarket, validateBoardSets } from './board-sets'
import { ENTRIES, seriesMarket, validateEntries } from './markets'
import {
  DEFAULT_LIQUIDITY_TIER,
  ExistingPlan,
  existingPlan,
  setCostOf,
  SetList,
  SetMarket,
  setMismatches,
  setPayload,
} from './set-market'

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
  'list',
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

// What each list is on the page, and what its markets show there once open.
const LISTS: Record<SetList, { title: string; after: string }> = {
  series: {
    title: '"What changes, and when?"',
    after:
      'A line appears on /ai once its market has 15 traders and the API has rebuilt the page (a few minutes).',
  },
  board: {
    title: '"AI\'s to-do list"',
    after:
      'An item shows its odds on /ai once its market has 15 traders and its own answer 5, and the API has rebuilt the page (a few minutes). Until then it is listed under "No odds yet".',
  },
}

const totalCost = (markets: SetMarket[], liquidityTier: number) =>
  markets.reduce((sum, m) => sum + setCostOf(m, liquidityTier), 0)

function printPlan(markets: SetMarket[], liquidityTier: number) {
  say(
    `${markets.length} markets, each a set of separate yes/no answers (${markets
      .map((m) => m.key)
      .join(', ')})`
  )
  say()
  for (const market of markets) {
    say(
      `${market.name}  [${market.key}]  id ${market.id}  for ${
        LISTS[market.list].title
      }`
    )
    say(`  ${market.question}`)
    say('  Answers, and the odds each opens at:')
    for (const answer of market.answers)
      say(`    ${String(answer.openingOdds).padStart(2)}%  ${answer.text}`)
    say(`  Closes: ${market.closeTime}`)
    say(`  More answers later: ${market.canGrow ? 'its creator only' : 'no'}`)
    say(`  Topics: ${market.topics.join(', ')}`)
    say(`  Costs: ${mana(setCostOf(market, liquidityTier))}`)
    say('  Description:')
    for (const line of market.description.split(/\n/))
      say(line ? `    ${line}` : '')
    say()
  }
  say(
    `Total to create all ${markets.length}: ${mana(
      totalCost(markets, liquidityTier)
    )}`
  )
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  for (const key of Object.keys(args))
    if (!KNOWN_ARGS.includes(key)) stop(`Unknown option --${key}`)

  const liquidityTier = Number(args['liquidity-tier'] ?? DEFAULT_LIQUIDITY_TIER)
  const list = args.list ?? 'series'
  if (list !== 'series' && list !== 'board' && list !== 'all')
    stop('--list is series, board or all.')
  const errors = [
    ...(list !== 'board' ? validateEntries(ENTRIES, liquidityTier) : []),
    ...(list !== 'series' ? validateBoardSets(BOARD_SETS, liquidityTier) : []),
  ]
  if (errors.length > 0)
    stop(`The list is not ready:\n  ${[...new Set(errors)].join('\n  ')}`)

  const only = typeof args.only === 'string' ? new RegExp(args.only) : undefined
  const entries = [
    ...(list !== 'board' ? ENTRIES.map(seriesMarket) : []),
    ...(list !== 'series' ? BOARD_SETS.map(boardMarket) : []),
  ].filter((m) => !only || only.test(m.key))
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

  // What is under each id today, and what a run would do about it.
  const existing = new Map<string, { market: MarketRow; plan: ExistingPlan }>()
  for (const entry of entries) {
    const market = await api.getMarket(entry.id, { fresh: true })
    if (!market) {
      say(`  ${entry.key}: id ${entry.id} is free`)
      continue
    }
    // Public or unlisted: an unlisted market is checked as a new one is.
    const visibility = await api.getVisibility(entry.id)
    const plan = existingPlan(entry, market, { creatorIds, visibility })
    existing.set(entry.key, { market, plan })
    say(
      `  ${entry.key}: already exists${
        visibility ? ` (${visibility})` : ''
      } at ${urlOf(market)}` +
        (plan.kind === 'stop'
          ? `\n    but ${plan.problems.join('\n    but ')}`
          : plan.kind === 'grown'
          ? ` and matches the list, with answers added since: ${plan.extra.join(
              '; '
            )}`
          : plan.kind === 'leave'
          ? ` and matches the list, with answers the list does not have: ${plan.extra.join(
              '; '
            )}\n    The site did not say whether it is public, so a run will not make it public.`
          : ' and matches the list')
    )
  }
  const toCreate = entries.filter((e) => !existing.has(e.key))
  say(
    `  ${toCreate.length} to create, costing ${mana(
      totalCost(toCreate, liquidityTier)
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
      `@${me.username} is not an account the page reads these markets from (see AI_SERIES_CREATOR_IDS in common/src/ai-hub.ts).`
    )
  const maxMana = Number(args['max-mana'])
  if (!Number.isFinite(maxMana) || maxMana <= 0)
    stop('Pass --max-mana <the most this run may spend>.')
  const cost = totalCost(toCreate, liquidityTier)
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
    const id = entry.id
    const found = existing.get(entry.key)
    if (found) {
      const { market: before, plan } = found
      if (plan.kind === 'stop')
        stop(
          `${
            entry.key
          }: the market under id ${id} is not this one (${plan.problems.join(
            '; '
          )}). Nothing more was created.`
        )
      if (plan.kind === 'grown') {
        say(
          `  ${
            entry.key
          }: already there, public, with answers added since (${plan.extra.join(
            '; '
          )}): ${urlOf(before)}`
        )
        continue
      }
      if (plan.kind === 'leave') {
        // An earlier run may have created this market and stopped at these
        // very answers, so it is not made public from here.
        say(
          `  ${
            entry.key
          }: already there, with answers this list does not have (${plan.extra.join(
            '; '
          )}). The site did not say whether it is public, so it was NOT made public. If it is unlisted, check those answers, then make it public on the site: ${urlOf(
            before
          )}`
        )
        continue
      }
      // Public already, or left unlisted by an earlier run that stopped
      // before this step and passing every check a new market does. Asking
      // again changes nothing if it is public.
      await api.publishMarket(id)
      say(`  ${entry.key}: already there, public: ${urlOf(before)}`)
      continue
    }

    const payload = setPayload({
      market: entry,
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
    const problems = setMismatches(entry, created, { creatorIds, fresh: true })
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
  say('Done.')
  for (const key of [...new Set(entries.map((m) => m.list))])
    say(LISTS[key].after)
}

main().catch((err) => {
  // Never the request or its headers: the key must not reach the log.
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(err instanceof Stop ? 2 : 1)
})
