import { featuredDecisions } from 'common/home/select-home'
import { DAY_MS } from 'common/util/time'
import {
  getHomeCandidates,
  getHomeSimilarities,
} from 'shared/home/home-candidates'
import { runScript } from './run-script'

function utcMidnight(day: string) {
  const time = Date.parse(`${day}T00:00:00Z`)
  if (
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 10) !== day
  )
    throw new Error('Expected a UTC date in YYYY-MM-DD format')
  return time
}

const [start, end] = process.argv.slice(2).map(utcMidnight)
if (!(start < end) || process.argv.length !== 4)
  throw new Error('Usage: npx ts-node home-replay.ts 2026-11-16 2026-11-30')

runScript(async ({ pg }) => {
  console.log(
    'UTC days. Bets, resolutions and moderator actions are dated. Lifetime trader counts, scores, close times, questions, topics and embeddings use current records.'
  )
  for (let day = start; day < end; day += DAY_MS) {
    const decisions = await pg.tx(async (tx) => {
      await tx.none(
        'set transaction isolation level repeatable read, read only'
      )
      await tx.none("set local statement_timeout = '20s'")
      const candidates = await getHomeCandidates(tx, day + DAY_MS)
      const similarity = await getHomeSimilarities(tx, candidates)
      return featuredDecisions(candidates, similarity)
    })
    console.log(`\n${new Date(day).toISOString().slice(0, 10)} UTC`)
    let picks = 0
    for (const { market, reason, fill } of decisions) {
      const action = reason ? `skip (${reason})` : `pick ${++picks}`
      console.log(
        `${action}${fill ? ' [importance fill]' : ''}  ${market.id}  ${
          market.tradersToday
        } today, ${market.tradersTotal} total  ${market.question}`
      )
    }
    if (!picks) console.log('No featured markets')
  }
})
