// From backend/scripts: npx ts-node --transpile-only commodities/create.ts
// No network by default. Only Tod runs --apply, then checks and publishes on site.
import { parseArgs } from 'node:util'

import { aiSeriesCreatorIds } from 'common/ai-hub'
import { getAnte } from 'common/economy'
import { Api, API_BASES, makeApi } from '../elections-2028/api'

const liquidityTier = 1000
const closeTime = Date.parse('2027-06-27T00:00:00Z')
const ladders = [
  {
    subject: 'WTI Cushing spot price',
    unit: 'barrel',
    topic: 'oil',
    source: 'EIA Cushing, OK WTI Spot Price FOB (daily, RWTC)',
    levels: [70, 90, 110],
    ids: ['b5R8HJznwX', 'jPiWhY62dZ', 'Ph8Cx9mvAH'],
  },
  {
    subject: 'US average regular gasoline price',
    unit: 'gal',
    topic: 'gas-prices',
    source:
      'EIA Weekly U.S. Regular All Formulations Retail Gasoline Prices (EMM_EPMR_PTE_NUS_DPG)',
    levels: [3, 4, 5],
    ids: ['pkF29wXrsM', 'cszGMuO6Vb', 'vjQ3VU7tNd'],
  },
]
// Proposed starts only. Tod chooses levels, rules and openings before creation.
export const proposals = ladders.flatMap(
  ({ levels, ids, subject, unit, topic, source }) =>
    levels.map((level, i) => ({
      topic,
      payload: {
        outcomeType: 'BINARY' as const,
        visibility: 'unlisted' as const,
        idempotencyKey: ids[i],
        liquidityTier,
        closeTime,
        initialProb: [75, 50, 25][i],
        question: `Will the ${subject} exceed ${level} USD/${unit} on June 28, 2027?`,
        descriptionMarkdown: `Resolves YES if the ${source} observation dated June 28, 2027 is strictly above ${level} USD/${unit}, and NO if equal or below. Use the figure as published at 23:59 UTC on July 31, 2027. If no value is available for that date by then, resolve N/A. Ignore later revisions.`,
      },
    }))
)

export const total =
  proposals.length * getAnte('BINARY', undefined, liquidityTier)

type Client = Pick<Api, 'me' | 'getGroup' | 'getMarket' | 'createMarket'>

export async function createUnlisted(
  api: Client,
  username: string,
  maxMana: number,
  now = Date.now()
) {
  if (
    !username ||
    !Number.isSafeInteger(maxMana) ||
    maxMana < total ||
    now >= closeTime
  )
    throw new Error('Check creator, full budget and closing date.')
  const me = await api.me()
  if (
    me.username !== username ||
    !aiSeriesCreatorIds('PROD').includes(me.id) ||
    !Number.isFinite(me.balance) ||
    me.balance < total
  )
    throw new Error('Check house account and balance.')
  const pending = []
  for (const { topic, payload } of proposals) {
    const group = await api.getGroup(topic)
    if (!group?.id || group.slug !== topic)
      throw new Error('Missing topic ' + topic)
    const existing = await api.getMarket(payload.idempotencyKey, {
      fresh: true,
    })
    if (existing) {
      if (
        existing.creatorId !== me.id ||
        existing.question !== payload.question
      )
        throw new Error('Occupied ID ' + payload.idempotencyKey)
      console.log('Already exists. Inspect on site.', existing.id)
    } else pending.push({ ...payload, groupIds: [group.id] })
  }
  for (const payload of pending) {
    const created = await api.createMarket(payload)
    if (created.id !== payload.idempotencyKey)
      throw new Error('Unexpected ID. Inspect on site.')
    console.log('Inspect before publishing', created.url ?? created.id)
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean' },
      env: { type: 'string' },
      'creator-username': { type: 'string' },
      'max-mana': { type: 'string' },
    },
  })
  console.log(JSON.stringify({ proposals, total }, null, 2))
  if (!values.apply) {
    console.log('Dry run. Nothing sent.')
    return
  }
  const apiKey = process.env.MANIFOLD_API_KEY
  if (values.env !== 'prod' || !apiKey)
    throw new Error('Expected --env prod and MANIFOLD_API_KEY.')
  await createUnlisted(
    makeApi({
      apiBase: API_BASES.prod,
      apiKey,
      allowWrites: true,
      paceMs: 500,
    }),
    values['creator-username'] ?? '',
    Number(values['max-mana'])
  )
}

if (require.main === module)
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
