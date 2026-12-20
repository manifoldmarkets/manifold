// Run once, right before the API deploy that unlocks starter trophies at
// 500 trades. Running it after deploy could take the usual prizes away
// from accounts that crossed 500 since then.
// Dry run: yarn --cwd=backend/scripts ts-node trophies-autoclaim-long-history.ts
// Apply:   yarn --cwd=backend/scripts ts-node trophies-autoclaim-long-history.ts --apply
// A plain --apply creates trophies-autoclaim-candidates.json in the working
// directory and refuses to run if it already exists. Before deploying, retry
// with --apply --ids-file="<printed path>" to reuse the first selection.

import { ENV } from 'common/envs/constants'
import {
  loadAutoclaimCandidates,
  parseAutoclaimOptions,
} from 'shared/autoclaim-long-history-options'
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

  const options = parseAutoclaimOptions(process.argv.slice(2))
  const { apply, concurrency } = options

  // Saved IDs skip selection. Otherwise, run the file guard before any SQL.
  if (options.idsFile) await assertStarterStatsReadable(pg)
  const { ids, idsFile } = await loadAutoclaimCandidates(
    options,
    async (limit) => {
      await assertStarterStatsReadable(pg)
      return getLongHistoryStarterCandidates(pg, limit)
    }
  )
  if (apply)
    console.log(
      `Keep the saved candidates file. For every retry before deploying the API, use --apply --ids-file="${idsFile}".`
    )
  console.log({ apply, concurrency, candidates: ids.length })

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
    while (!stopped && next < ids.length) {
      const id = ids[next++]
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
    console.error(
      apply
        ? `Fix failures and retry from the saved file with --apply --ids-file="${idsFile}" before deploying the API.`
        : 'Fix failures and retry before deploying the API.',
      failed
    )
    process.exitCode = 1
  }
})
