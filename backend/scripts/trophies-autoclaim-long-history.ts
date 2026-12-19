// Run once, right before the API deploy that unlocks starter trophies at
// 500 trades. Running it after deploy could take the usual prizes away
// from accounts that crossed 500 since then.
// Dry run: yarn --cwd=backend/scripts ts-node trophies-autoclaim-long-history.ts
// Apply:   yarn --cwd=backend/scripts ts-node trophies-autoclaim-long-history.ts --apply

import { ENV } from 'common/envs/constants'
import {
  autoclaimLongHistoryStarterTrophies,
  getLongHistoryStarterCandidates,
} from 'shared/autoclaim-long-history-starter'
import { getLocalEnv } from 'shared/init-admin'
import { assertStarterStatsReadable } from 'shared/starter-trophy-stats'
import { runScript } from './run-script'

runScript(async ({ pg }) => {
  const destination = getLocalEnv()
  if (ENV !== destination)
    throw new Error(
      `Set NEXT_PUBLIC_FIREBASE_ENV to ${destination} to use the destination's launch time.`
    )

  const args = process.argv.slice(2)
  const unknown = args.filter(
    (arg) => arg !== '--apply' && !/^--(concurrency|limit)=\d+$/.test(arg)
  )
  if (unknown.length)
    throw new Error(
      `Unknown options ${unknown.join(
        ' '
      )}. Use --apply, --concurrency=N and --limit=N.`
    )
  const option = (name: string) => {
    const arg = args.find((arg) => arg.startsWith(`--${name}=`))
    if (!arg) return undefined
    const n = Number(arg.split('=')[1])
    if (!Number.isSafeInteger(n) || n < 1)
      throw new Error(`--${name} takes a positive whole number.`)
    return n
  }
  const apply = args.includes('--apply')
  const concurrency = Math.min(option('concurrency') ?? 8, 20)
  const limit = option('limit')

  await assertStarterStatsReadable(pg)
  // Take the list once, most recently active first. This also checks launch.
  const candidates = await getLongHistoryStarterCandidates(pg, limit)
  console.log({ apply, concurrency, candidates: candidates.length })

  const startedAt = Date.now()
  const byMilestone: Record<string, number> = {}
  const failed: string[] = []
  const MAX_FAILED_IN_A_ROW = 50
  let failedInARow = 0
  let stopped = false
  let next = 0
  let processed = 0
  let accounts = 0
  let milestones = 0
  const progress = () => ({
    apply,
    processed,
    accounts,
    milestones,
    failed: failed.length,
    seconds: Math.round((Date.now() - startedAt) / 1000),
  })
  const worker = async () => {
    while (!stopped && next < candidates.length) {
      const { id } = candidates[next++]
      try {
        const recorded = await autoclaimLongHistoryStarterTrophies(
          pg,
          id,
          apply
        )
        failedInARow = 0
        if (recorded.length) accounts++
        milestones += recorded.length
        for (const { trophyId, milestoneId } of recorded) {
          const key = `${trophyId}/${milestoneId}`
          byMilestone[key] = (byMilestone[key] ?? 0) + 1
        }
      } catch (error) {
        console.error(
          `Failed ${id}:`,
          error instanceof Error ? error.message : String(error)
        )
        failed.push(id)
        if (++failedInARow >= MAX_FAILED_IN_A_ROW) stopped = true
      }
      if (++processed % 100 === 0) console.log(progress())
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  console.log(
    stopped
      ? 'Stopped early'
      : apply
      ? 'Autoclaim complete'
      : 'Dry run complete',
    { ...progress(), byMilestone }
  )
  if (failed.length) {
    console.error('Fix failures and retry before deploying the API.', failed)
    process.exitCode = 1
  }
})
