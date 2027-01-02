// From backend/scripts, with the target environment selected:
// yarn ts-node backfill-wrapped.ts                       (50-account dry run)
// yarn ts-node backfill-wrapped.ts --write --concurrency=1
import { shuffle } from 'lodash'

import { MINUTE_MS, sleep } from 'common/util/time'
import { wrappedYearStart } from 'common/wrapped'
import {
  getStoredWrapped,
  WRAPPED_VERSION,
} from 'shared/supabase/wrapped-store'
import { runScript } from './run-script'

const year = 2026
const write = process.argv.includes('--write')
const concurrency = Number(
  process.argv.find((a) => a.startsWith('--concurrency='))?.split('=')[1] ?? 1
)
if (![1, 2].includes(concurrency))
  throw new Error('Use --concurrency=1 or --concurrency=2')

// A single index-only probe per account on contract_bets_user_id_created_time.
// This also includes traders without a league season or a current metrics row.
// The dry run works before the migration. It never reads or writes user_wrapped.
const candidates = `
  select u.id as user_id from users u
  cross join lateral (
    select 1 from contract_bets b
    where b.user_id = u.id and b.created_time >= $[start] and b.created_time < $[end]
    limit 1
  ) traded`
const missing = `
  where not exists (
    select 1 from user_wrapped w
    where w.user_id = u.id and w.year = $[year] and w.version = $[version] and w.stats is not null
  )`

async function pauseForMaintenance() {
  const now = new Date()
  const start = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    9,
    30
  )
  const end = start + 120 * MINUTE_MS
  if (now.getTime() >= start && now.getTime() < end) {
    console.log('Pausing for database maintenance until 11:30 UTC')
    await sleep(end - now.getTime())
  }
}

runScript(async ({ pg }) => {
  await pauseForMaintenance()
  const params = {
    year,
    version: WRAPPED_VERSION,
    start: new Date(wrappedYearStart(year)),
    end: new Date(wrappedYearStart(year + 1)),
  }
  const sql = write ? candidates + missing : candidates
  const plan = await pg.manyOrNone<{ 'QUERY PLAN': string }>(
    'explain ' + sql,
    params
  )
  console.log(plan.map((p) => p['QUERY PLAN']).join('\n'))
  const users = await pg.manyOrNone<{ user_id: string }>(sql, params)
  const queue = write ? [...users] : shuffle(users).slice(0, 50)
  console.log(
    `${write ? 'Backfill' : 'Dry run'}: ${queue.length} of ${
      users.length
    } accounts, concurrency ${concurrency}`
  )
  let finished = 0
  let failed = 0
  let elapsed = 0
  const worker = async () => {
    while (queue.length) {
      await pauseForMaintenance()
      const user = queue.pop()
      if (!user) break
      const start = Date.now()
      try {
        const result = await getStoredWrapped(
          pg,
          user.user_id,
          year,
          write ? 'backfill' : 'sample'
        )
        if ('status' in result) {
          if (result.status === 'failed') throw result.error
          // Another worker owns this account, or all global slots are busy.
          queue.unshift(user)
          await sleep(5000)
          continue
        }
      } catch (error) {
        failed++
        console.error(
          user.user_id,
          error instanceof Error ? error.message : String(error)
        )
      }
      finished++
      const duration = Date.now() - start
      elapsed += duration
      const remaining = write ? users.length - finished : users.length
      const seconds = Math.ceil(
        ((elapsed / finished) * remaining) / concurrency / 1000
      )
      console.log(
        `${finished} done, ${failed} failed · ${
          user.user_id
        } ${duration} ms · ${
          write ? 'remaining' : 'full run'
        } ETA ${seconds}s excluding maintenance`
      )
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  if (failed)
    throw new Error(
      `${failed} accounts failed. Rerun to resume before enabling the promotion.`
    )
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
