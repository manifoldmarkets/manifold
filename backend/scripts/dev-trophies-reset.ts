// DEV ONLY. Puts one or more dev accounts back to "never claimed a trophy",
// so the trophies flow can be tried again. Lives on the trophies-dev branch
// only; it is not part of any PR.
//
//   cd backend/scripts
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node dev-trophies-reset.ts Gen          (dry run)
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node dev-trophies-reset.ts Gen --apply
//
// It undoes what claiming did: claims, profile pins, prize receipts, the
// streak freezes trophies paid, the free membership days trophies granted
// (and the membership those days started), rank peaks and the Getting Started
// launch marker. Mana stays: it is dev mana.
//
// An account made before Getting Started launched on dev (1 Nov 2026) is then
// run through the launch backfill, as every older account will be at launch:
// Getting Started steps it had already done are marked claimed with no prize.
// Pass --no-backfill to leave Getting Started hidden for it instead.
import { ENV } from 'common/envs/constants'
import { STARTER_TROPHIES_START_TIME } from 'common/trophies'
import { backfillStarterTrophies } from 'shared/backfill-starter-trophies'
import { getLocalEnv } from 'shared/init-admin'
import { runScript } from './run-script'

const TROPHY_GRANT_SOURCES = ['trophy', 'trophy-rank']

runScript(async ({ pg }) => {
  // Two independent checks: the env the code was built for, and the Firebase
  // project whose secrets (and so database password) were loaded.
  if (ENV !== 'DEV' || getLocalEnv() !== 'DEV')
    throw new Error(
      `Dev only. ENV=${ENV}, Firebase project=${getLocalEnv()}. Run with NEXT_PUBLIC_FIREBASE_ENV=DEV after \`firebase use dev\`.`
    )
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const backfill = !args.includes('--no-backfill')
  const usernames = args.filter((a) => !a.startsWith('--'))
  if (!usernames.length)
    throw new Error('Usage: dev-trophies-reset.ts <username>... [--apply]')
  const launch =
    STARTER_TROPHIES_START_TIME === null
      ? null
      : new Date(STARTER_TROPHIES_START_TIME)

  for (const username of usernames) {
    const result = await pg.tx(async (tx) => {
      const user = await tx.oneOrNone<{ id: string; created_time: Date }>(
        `select id, created_time from users where username = $1 for no key update`,
        [username]
      )
      if (!user) throw new Error(`No dev account @${username}`)
      const userId = user.id

      const grants = await tx.manyOrNone<{
        id: string
        status: string
        paused: boolean
      }>(
        `select id::text as id, status, paused_paid is not null as paused
         from membership_grants where user_id = $1 and source = any($2)`,
        [userId, TROPHY_GRANT_SOURCES]
      )
      if (grants.some((g) => g.paused))
        throw new Error(
          `@${username}: a trophy grant has paused a paid membership. Reset this one by hand.`
        )
      const grantIds = grants.map((g) => g.id)
      const counts = await tx.one<{
        claims: number
        receipts: number
        freezes_paid: number
        pins: number
        rank_peaks: number
        marker: boolean
        entitlements: number
        freezes_held: number
      }>(
        `select
           (select count(*)::int from user_trophy_milestones where user_id = $1) as claims,
           (select count(*)::int from user_trophy_rewards where user_id = $1) as receipts,
           (select coalesce(sum(freezes), 0)::int from user_trophy_rewards where user_id = $1) as freezes_paid,
           (select coalesce(cardinality(pins), 0) from user_showcase where user_id = $1) as pins,
           (select count(*)::int from user_trophy_rank_peaks where user_id = $1) as rank_peaks,
           exists (select 1 from trophy_starter_backfill where user_id = $1) as marker,
           (select count(*)::int from user_entitlements
             where user_id = $1 and metadata->>'membershipGrantId' = any($2::text[])) as entitlements,
           (select coalesce(floor((data->>'streakForgiveness')::numeric), 0)::int from users where id = $1) as freezes_held`,
        [userId, grantIds]
      )
      const summary = {
        username,
        userId,
        created_time: user.created_time,
        ...counts,
        trophyGrants: grants.length,
        activeTrophyGrants: grants.filter((g) => g.status === 'active').length,
      }
      if (!apply) return summary

      // The supporter row a running trophy grant owns, then the grants.
      await tx.none(
        `delete from user_entitlements
         where user_id = $1 and metadata->>'membershipGrantId' = any($2::text[])`,
        [userId, grantIds]
      )
      await tx.none(
        `delete from membership_grants where user_id = $1 and source = any($2)`,
        [userId, TROPHY_GRANT_SOURCES]
      )
      // Take back the freezes trophies paid, never below zero.
      await tx.none(
        `update users set data = jsonb_set(coalesce(data, '{}'::jsonb), '{streakForgiveness}',
           to_jsonb(greatest(coalesce(floor((data->>'streakForgiveness')::numeric), 0)::int - $2::int, 0)))
         where id = $1`,
        [userId, counts.freezes_paid]
      )
      for (const table of [
        'user_trophy_rewards',
        'user_trophy_milestones',
        'user_showcase',
        'user_trophy_rank_peaks',
        'trophy_starter_backfill',
      ])
        await tx.none(`delete from ${table} where user_id = $1`, [userId])
      return summary
    })

    const preLaunch =
      launch !== null && new Date(result.created_time).valueOf() < launch.valueOf()
    console.log(apply ? 'Reset' : 'Would reset (dry run)', {
      ...result,
      createdTime: new Date(result.created_time).toISOString(),
      account: preLaunch
        ? 'made before Getting Started launched (veteran)'
        : 'made after launch (new user)',
    })
    if (apply && preLaunch && backfill) {
      const recorded = await backfillStarterTrophies(
        pg,
        result.userId,
        pg,
        true
      )
      console.log(
        `Launch backfill for @${username}: ${
          recorded?.length ?? 0
        } Getting Started steps marked done with no prize`
      )
    }
  }
})
