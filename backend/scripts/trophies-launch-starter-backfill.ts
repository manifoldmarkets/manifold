import { chunk } from 'lodash'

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
  const start = STARTER_TROPHIES_START_TIME
  if (start === null || !starterTrophiesLaunched())
    throw new Error('Trophies have not launched yet.')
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
  const concurrency = connectionString ? 3 : 8
  const snapshot = connectionString
    ? pgp({ connectionString, max: concurrency })
    : null
  const source = snapshot ?? pg
  const launch = new Date(start)
  const apply = process.argv.includes('--apply')
  // A dry run writes no markers, so it remembers whom it has counted.
  const counted = new Set<string>()
  let cursor: string | null = null
  let accounts = 0
  let milestones = 0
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
      // numeric: lastBetTime can hold fractional milliseconds.
      `(u.data->>'lastBetTime')::numeric >= extract(epoch from now() - interval '30 days') * 1000`,
      'true',
    ]
    for (const pass of passes) {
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
        const todo = batch.filter(({ id }) => !counted.has(id))
        if (!apply) for (const { id } of todo) counted.add(id)
        for (const group of chunk(todo, concurrency)) {
          const results = await Promise.allSettled(
            group.map(({ id }) =>
              backfillStarterTrophies(pg, id, source, apply)
            )
          )
          for (const result of results) {
            if (result.status === 'rejected') throw result.reason
            const recorded = result.value
            if (!recorded) continue
            accounts++
            milestones += recorded.length
            for (const { trophyId } of recorded)
              byTrophy[trophyId] = (byTrophy[trophyId] ?? 0) + 1
          }
        }
        cursor = batch[batch.length - 1].id
        console.log({ apply, cursor, accounts, milestones })
      }
    }
    console.log(apply ? 'Backfill complete' : 'Dry run complete', {
      accounts,
      milestones,
      byTrophy,
    })
  } finally {
    await snapshot?.$pool.end()
  }
})
