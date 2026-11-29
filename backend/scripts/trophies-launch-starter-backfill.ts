import { chunk } from 'lodash'

import { ENV } from 'common/envs/constants'
import {
  STARTER_TROPHIES_START_TIME,
  starterTrophiesLaunched,
} from 'common/trophies'
import { backfillStarterTrophies } from 'shared/backfill-starter-trophies'
import { getLocalEnv } from 'shared/init-admin'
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
    throw new Error('Getting Started trophies have not launched yet.')
  // Optional. Without a copy of the database at launch, stats are read live:
  // what an account does between launch and its turn counts as done before
  // launch, so it pays nothing. Recently active accounts go first to keep
  // that window short for the people most likely to act in it.
  const connectionString = process.env.TROPHY_STARTER_LAUNCH_DATABASE_URL
  const concurrency = 3
  const snapshot = connectionString
    ? pgp({ connectionString, max: concurrency })
    : null
  const source = snapshot ?? pg
  const launch = new Date(start)
  const apply = process.argv.includes('--apply')
  let cursor: string | null = null
  let accounts = 0
  let milestones = 0
  const byTrophy: Record<string, number> = {}
  try {
    if (snapshot) {
      const tooLate = await snapshot.oneOrNone(
        `select 1 from users where created_time > $1 limit 1`,
        [launch]
      )
      if (tooLate)
        throw new Error(
          'The launch snapshot contains accounts created after launch.'
        )
    } else {
      console.log(
        'No TROPHY_STARTER_LAUNCH_DATABASE_URL: reading live stats, recently active accounts first.'
      )
    }
    const passes = [
      `(u.data->>'lastBetTime')::bigint >= extract(epoch from now() - interval '30 days') * 1000`,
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
        for (const group of chunk(batch, concurrency)) {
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
