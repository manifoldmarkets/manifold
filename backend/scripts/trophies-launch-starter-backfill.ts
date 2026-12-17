import { ENV } from 'common/envs/constants'
import {
  PRELAUNCH_HELD_LADDER_IDS,
  STARTER_TROPHIES_START_TIME,
  starterTrophiesLaunched,
} from 'common/trophies'
import { backfillStarterTrophies } from 'shared/backfill-starter-trophies'
import { getLocalEnv } from 'shared/init-admin'
import { assertStarterStatsReadable } from 'shared/starter-trophy-stats'
import { pgp } from 'shared/supabase/init'
import { runScript } from './run-script'

runScript(async ({ pg }) => {
  const destination = getLocalEnv()
  if (ENV !== destination)
    throw new Error(
      `Set NEXT_PUBLIC_FIREBASE_ENV to ${destination} to use the destination's launch time.`
    )
  // Refuse anything else, such as "--limit 100" without the =, rather than
  // run unlimited.
  const unknown = process.argv
    .slice(2)
    .filter(
      (arg) =>
        !['--apply', '--live'].includes(arg) &&
        !/^--(concurrency|limit)=\d+$/.test(arg)
    )
  if (unknown.length)
    throw new Error(
      `Unknown options ${unknown.join(
        ' '
      )}. Use --apply, --live, --concurrency=N and --limit=N with whole numbers.`
    )
  const apply = process.argv.includes('--apply')
  const start = STARTER_TROPHIES_START_TIME
  // A dry run can run before launch to time the run and count accounts.
  if (start === null || (apply && !starterTrophiesLaunched()))
    throw new Error('Trophies have not launched yet.')
  if (!starterTrophiesLaunched())
    console.log(
      'Before launch: a dry run only. Counts are an estimate of progress so far.'
    )
  // Read starter, streak and league stats from the same launch copy or
  // live database. Member and Bring a Friend are always skipped. For
  // other steps with --live, progress up to the account's turn counts as
  // done before launch. Mutable stats such as follows can change too.
  // Recently active accounts go first to keep this window short.
  const connectionString = process.env.TROPHY_STARTER_LAUNCH_DATABASE_URL
  const live = process.argv.includes('--live')
  if (!connectionString && !live)
    throw new Error(
      'Set TROPHY_STARTER_LAUNCH_DATABASE_URL to a read-only copy of the database at launch, or pass --live to read live stats (see the trophies README).'
    )
  // Most of each account's time is spent waiting on round trips, so more
  // accounts at once shortens the run. Recently active accounts have heavier
  // stats and go first at a lower setting. Each account in flight uses up to
  // two connections of the script's pool of 40.
  const option = (name: string) =>
    process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1]
  const concurrency = Math.min(
    Math.max(Number(option('concurrency') ?? (connectionString ? 3 : 16)), 1),
    20
  )
  // Stop after this many accounts, e.g. to time a dry run on 100.
  const limit = Number(option('limit') ?? Infinity)
  if (!Number.isFinite(concurrency) || !(limit > 0))
    throw new Error('--concurrency and --limit take positive numbers.')
  const snapshot = connectionString
    ? pgp({ connectionString, max: concurrency })
    : null
  const source = snapshot ?? pg
  const launch = new Date(start)
  // A dry run writes no markers, so it remembers whom it has counted.
  const counted = new Set<string>()
  let cursor: string | null = null
  let accounts = 0
  let milestones = 0
  let processed = 0
  // Accounts whose last attempt failed; a later success removes one.
  const failed = new Set<string>()
  let failedInARow = 0
  const MAX_FAILED_IN_A_ROW = 50
  // Set when too many fail in a row: workers finish their accounts and stop.
  let stopped = false
  const startedAt = Date.now()
  const byTrophy: Record<string, number> = Object.fromEntries(
    PRELAUNCH_HELD_LADDER_IDS.map((id) => [id, 0])
  )
  try {
    if (snapshot) {
      // A copy from after launch, or long before it (a stale backup, or
      // another environment's), would move the boundary.
      const { latest } = await snapshot.one<{ latest: Date | null }>(
        `select max(created_time) as latest from users`
      )
      const latestMs = latest ? new Date(latest).valueOf() : NaN
      if (!(latestMs <= launch.valueOf()))
        throw new Error(
          'The launch copy has accounts created after launch, or none at all.'
        )
      if (latestMs < launch.valueOf() - 60 * 60 * 1000)
        throw new Error(
          `The launch copy's newest account is from ${new Date(
            latestMs
          ).toISOString()}, over an hour before launch: is it the right copy?`
        )
    } else {
      console.log(
        'Reading live stats (--live), recently active accounts first.'
      )
    }
    await assertStarterStatsReadable(source)
    const passes = [
      {
        // numeric: lastBetTime can hold fractional milliseconds.
        where: `(u.data->>'lastBetTime')::numeric >= extract(epoch from now() - interval '30 days') * 1000`,
        workers: Math.min(concurrency, 8),
      },
      { where: 'true', workers: concurrency },
    ]
    const backfill = async (id: string) => {
      try {
        const recorded = await backfillStarterTrophies(pg, id, source, apply)
        failed.delete(id)
        failedInARow = 0
        if (!recorded) return
        accounts++
        milestones += recorded.length
        for (const { trophyId } of recorded)
          byTrophy[trophyId] = (byTrophy[trophyId] ?? 0) + 1
      } catch (error) {
        // Keep going: the account has no marker, so a rerun retries it.
        // A run of failures means something is wrong, such as a dropped
        // connection, so stop rather than fail every account after it.
        failed.add(id)
        failedInARow++
        console.error(
          `Failed ${id}:`,
          error instanceof Error ? error.message : String(error)
        )
        if (failedInARow >= MAX_FAILED_IN_A_ROW) stopped = true
      } finally {
        processed++
      }
    }
    passLoop: for (const { where: pass, workers } of passes) {
      cursor = null
      for (;;) {
        const batch: { id: string }[] = await pg.manyOrNone(
          `select u.id from users u
         where ($1::text is null or u.id > $1) and u.created_time < $2 and ${pass}
           and not exists (select 1 from trophy_starter_backfill b where b.user_id = u.id)
         order by u.id limit 150`,
          [cursor, launch]
        )
        if (!batch.length) break
        const todo = batch
          .filter(({ id }) => !counted.has(id))
          .slice(0, limit - processed)
        if (!apply) for (const { id } of todo) counted.add(id)
        // A steady pool of workers, so one slow account holds up no others.
        let next = 0
        await Promise.all(
          Array.from({ length: workers }, async () => {
            while (!stopped && next < todo.length)
              await backfill(todo[next++].id)
          })
        )
        cursor = batch[batch.length - 1].id
        const seconds = (Date.now() - startedAt) / 1000
        console.log({
          apply,
          cursor,
          processed,
          accounts,
          milestones,
          failed: failed.size,
          perSecond: Math.round((processed / seconds) * 10) / 10,
        })
        if (stopped || processed >= limit) break passLoop
      }
    }
    console.log(
      stopped
        ? 'Stopped early'
        : apply
        ? 'Backfill complete'
        : 'Dry run complete',
      {
        processed,
        accounts,
        milestones,
        byTrophy,
        seconds: Math.round((Date.now() - startedAt) / 1000),
      }
    )
    if (failed.size) {
      console.error(
        `${failed.size} accounts failed and have no marker; run again to retry them:`,
        [...failed]
      )
      process.exitCode = 1
    }
    if (stopped) {
      console.error(
        `${MAX_FAILED_IN_A_ROW} accounts failed in a row, so the run stopped. Fix the cause, then run again: it resumes where it stopped.`
      )
      process.exitCode = 1
    }
  } finally {
    await snapshot?.$pool.end()
  }
})
