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
//   The site takes a house account's key for 24 hours after it is made, so
//   make a new one for each run (README.md).
//
// Options: --list <series|board|all> (series if left out)
// --only <regex on key>  --liquidity-tier <100|1000|10000|100000>
// --pace-ms <ms between requests>
//
// It is safe to run again. Nothing is created twice, because the id is the
// create request's key. A market already under its id is made public in one
// case only: the site says it is unlisted and it passes every check a
// just-created market does. So a run never makes public what an earlier run
// refused to. A market that is public already is checked and left alone. So
// is one the site will not say that about, and a create the site gave no
// clear answer to is treated the same way: the market may not be this run's.
//
// The site keeps its answer to "is it public?" for one second, so the script
// waits that second out before asking again about the same market. What is
// left: if someone else makes a market public in the very second before the
// script asks, the script can send it one publish too. That leaves the market
// as it is (the site notes one more edit in its history).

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
  createAndSettle,
  DEFAULT_LIQUIDITY_TIER,
  existingPlan,
  setCostOf,
  SetList,
  SetMarket,
  setPayload,
  settleExisting,
  visibilityReader,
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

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

  // Whether a market is public. A failed read says nothing and the run goes
  // on: such a market is left as it is.
  const visibility = visibilityReader({
    read: (id) => api.getVisibility(id),
    // Time since the script started, which the computer's clock being set
    // forward or back cannot move.
    now: () => performance.now(),
    wait: sleep,
    report: (id, why) =>
      say(
        `  Could not read whether the market under id ${id} is public (${why}).`
      ),
  })
  // What is under an id now: the market and whether it is public or unlisted.
  // A failed read of the market itself still stops the run.
  const lookAt = async (entry: SetMarket) => {
    const market = await api.getMarket(entry.id, { fresh: true })
    if (!market) return undefined
    return { market, visibility: await visibility.read(entry.id) }
  }
  const andMore = (extra: string[]) =>
    extra.length > 0 ? `, with answers added since (${extra.join('; ')})` : ''

  // What is under each id today, and what a run would do about it.
  const existing = new Set<string>()
  for (const entry of entries) {
    const found = await lookAt(entry)
    if (!found) {
      say(`  ${entry.key}: id ${entry.id} is free`)
      continue
    }
    existing.add(entry.key)
    const { market } = found
    const plan = existingPlan(entry, market, {
      creatorIds,
      visibility: found.visibility,
    })
    say(
      `  ${entry.key}: already exists at ${urlOf(market)}` +
        (plan.kind === 'stop'
          ? `${found.visibility ? ` (${found.visibility})` : ''}${plan.problems
              .map((problem) => `\n    but ${problem}`)
              .join('')}`
          : plan.kind === 'publish'
          ? ', unlisted, and matches the list: a run will make it public'
          : plan.kind === 'public'
          ? `, public, and matches the list${andMore(plan.extra)}`
          : `, and matches the list${andMore(
              plan.extra
            )}\n    The site did not say whether it is public, so a run will leave it as it is.`)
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
    if (existing.has(entry.key)) {
      // Read again, so the verdict is on the market as it is now. This is
      // the only place a market that was already there is made public.
      let url = `the market under id ${id}`
      const done = await settleExisting(
        entry,
        {
          read: async () => {
            const found = await lookAt(entry)
            if (found) url = urlOf(found.market)
            return found
          },
          publish: () => api.publishMarket(id),
        },
        { creatorIds }
      )
      if (done.kind === 'gone')
        stop(
          `${entry.key}: the market under id ${id} was there when this run began and is not now. Nothing more was created.`
        )
      if (done.kind === 'stop')
        stop(
          `${
            entry.key
          }: the market under id ${id} is not this one (${done.problems.join(
            '; '
          )}). Nothing more was created.`
        )
      say(
        done.kind === 'publish'
          ? `  ${entry.key}: already there, unlisted and matching the list. Made public: ${url}`
          : done.kind === 'public'
          ? `  ${entry.key}: already there, public${andMore(
              done.extra
            )}: ${url}`
          : `  ${entry.key}: already there${andMore(
              done.extra
            )}. The site did not say whether it is public, so it was left as it is. If it is unlisted, check it, then make it public on the site: ${url}`
      )
      continue
    }

    const payload = setPayload({
      market: entry,
      groupIds: entry.topics.flatMap((slug) => groupIds.get(slug) ?? []),
      liquidityTier,
    })
    let url = `the market under id ${id}`
    const seen = <T extends MarketRow>(market: T | undefined) => {
      if (market) url = urlOf(market)
      return market
    }
    const done = await createAndSettle(
      entry,
      {
        create: async () => {
          try {
            await api.createMarket(payload)
            return 'created'
          } catch (err) {
            // No answer, or a server error: the market may exist all the
            // same, and may not be this run's, so it is looked for under its
            // id and treated as a market that was already there.
            if (!(err instanceof ApiError) || err.kind !== 'ambiguous')
              throw err
            say(`  ${entry.key}: no clear answer from the site, checking...`)
            return 'unclear'
          } finally {
            // Whatever the site says about this market next must be from
            // after this create.
            visibility.touched(id)
          }
        },
        readMarket: async () => seen(await api.getMarket(id, { fresh: true })),
        read: async () => {
          const found = await lookAt(entry)
          seen(found?.market)
          return found
        },
        publish: () => api.publishMarket(id),
        wait: sleep,
      },
      { creatorIds }
    )
    if (done.kind === 'missing')
      stop(
        `${entry.key}: could not find the market under id ${id} after creating it. Run again to retry; nothing is created twice.`
      )
    if (done.kind === 'mismatch')
      stop(
        `${
          entry.key
        }: created UNLISTED at ${url} but it does not match the list (${done.problems.join(
          '; '
        )}). It was not made public. Nothing more was created.`
      )
    if (done.kind === 'created') {
      say(`  ${entry.key}: created and public: ${url}`)
      continue
    }
    // The site gave no clear answer to the create.
    const { settled } = done
    if (settled.kind === 'stop')
      stop(
        `${
          entry.key
        }: the site gave no clear answer to the create, and the market now under id ${id} does not match the list (${settled.problems.join(
          '; '
        )}). It was not made public. Nothing more was created.`
      )
    say(
      settled.kind === 'publish'
        ? `  ${entry.key}: there, unlisted and matching the list. Made public: ${url}`
        : settled.kind === 'public'
        ? `  ${entry.key}: there and public already${andMore(
            settled.extra
          )}, so nothing was sent: ${url}`
        : `  ${entry.key}: there and matching the list${andMore(
            settled.extra
          )}, but the site did not say whether it is public, so it was left as it is. If it is unlisted, check it, then make it public on the site: ${url}`
    )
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
