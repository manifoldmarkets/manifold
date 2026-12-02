// DEV ONLY. Puts one or more dev accounts back to "never claimed a trophy",
// so the trophies flow can be tried again. Lives on the trophies-dev branch
// only; it is not part of any PR.
//
//   cd backend/scripts      (in the trophies-dev worktree, after `firebase use dev`)
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node dev-trophies-reset.ts Gen          (dry run)
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node dev-trophies-reset.ts Gen --apply
//
// It undoes what claiming did: claims, profile pins, prize receipts, the
// streak freezes trophies paid (never below zero), the free membership days
// trophies granted (and the membership those days started), rank peaks and
// the Getting Started launch marker. Mana stays, and so do net worth peaks:
// claiming again pays the mana again.
//
// An account made before Getting Started launched on dev (1 Nov 2026) is then
// run through the launch backfill with live stats, as older accounts will be
// at launch: Getting Started steps it has done are marked claimed with no
// prize. Pass --no-backfill to leave Getting Started hidden for it instead.
// If the backfill fails, run the same command again.
import { ENV } from 'common/envs/constants'
import { DEV_CONFIG } from 'common/envs/dev'
import { getServiceAccountCredentials } from 'common/secrets'
import { STARTER_TROPHIES_START_TIME } from 'common/trophies'
import { backfillStarterTrophies } from 'shared/backfill-starter-trophies'
import { getLocalEnv } from 'shared/init-admin'
import { getInstanceId } from 'shared/supabase/init'

const TROPHY_GRANT_SOURCES = ['trophy', 'trophy-rank']
const DEV_DB_HOST = `db.${DEV_CONFIG.supabaseInstanceId}.supabase.co`

// Checked before run-script is loaded: it reads the project's secrets.
function assertDev() {
  const project = getLocalEnv()
  const credentialProject = getServiceAccountCredentials('DEV')?.project_id
  if (
    ENV !== 'DEV' ||
    project !== 'DEV' ||
    credentialProject !== 'dev-mantic-markets' ||
    process.env.LOCAL_ONLY
  )
    throw new Error(
      `Dev only. ENV=${ENV}, Firebase project=${project}, credential project=${credentialProject}. Run with NEXT_PUBLIC_FIREBASE_ENV=DEV after \`firebase use dev\`.`
    )
}
assertDev()

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { runScript } = require('./run-script') as typeof import('./run-script')

type Counts = {
  claims: number
  receipts: number
  pending: number
  freezes_paid: number
  pins: number
  rank_peaks: number
  marker: boolean
  trophy_grants: number
  entitlements: number
  freezes_held: number
}

const COUNTS_SQL = `select
   (select count(*)::int from user_trophy_milestones where user_id = $1) as claims,
   (select count(*)::int from user_trophy_rewards where user_id = $1) as receipts,
   (select count(*)::int from user_trophy_rewards where user_id = $1 and membership_status = 'pending') as pending,
   (select coalesce(sum(freezes), 0)::int from user_trophy_rewards where user_id = $1) as freezes_paid,
   (select coalesce(cardinality(pins), 0) from user_showcase where user_id = $1) as pins,
   (select count(*)::int from user_trophy_rank_peaks where user_id = $1) as rank_peaks,
   exists (select 1 from trophy_starter_backfill where user_id = $1) as marker,
   (select count(*)::int from membership_grants where user_id = $1 and source = any($2)) as trophy_grants,
   (select count(*)::int from user_entitlements e join membership_grants g
      on e.metadata->>'membershipGrantId' = g.id::text
    where e.user_id = $1 and g.user_id = $1 and g.source = any($2)) as entitlements,
   (select coalesce(floor((data->>'streakForgiveness')::numeric), 0)::int from users where id = $1) as freezes_held`

runScript(async ({ pg }) => {
  // Secrets can name another database; check where this client points.
  const cn = pg.$cn
  const host = typeof cn === 'string' ? cn : cn.host
  if (getInstanceId() !== DEV_CONFIG.supabaseInstanceId || host !== DEV_DB_HOST)
    throw new Error(`Dev only: this client points at ${host}.`)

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
    const user = await pg.oneOrNone<{ id: string; created_time: string }>(
      `select id, created_time from users where username = $1`,
      [username]
    )
    if (!user) throw new Error(`No dev account @${username}`)
    const userId = user.id
    const preLaunch =
      launch !== null &&
      new Date(user.created_time).valueOf() < launch.valueOf()
    const before = await pg.one<Counts>(COUNTS_SQL, [
      userId,
      TROPHY_GRANT_SOURCES,
    ])
    console.log(apply ? 'Resetting' : 'Would reset (dry run)', {
      username,
      userId,
      account: preLaunch
        ? 'made before Getting Started launched (veteran)'
        : 'made after launch (new user)',
      ...before,
    })
    if (!apply) continue

    const removeAll = async () =>
      pg.tx(async (tx) => {
        // Hold off grant writes (the prize sweep, the nightly rank payer, a
        // claim) until this commits, so nothing lands between the deletes.
        await tx.none(
          'lock table membership_grants in share row exclusive mode'
        )
        await tx.one('select id from users where id = $1 for no key update', [
          userId,
        ])
        const pending = await tx.one<{ n: number }>(
          `select count(*)::int as n from user_trophy_rewards
           where user_id = $1 and membership_status = 'pending'`,
          [userId]
        )
        if (pending.n > 0)
          throw new Error(
            `@${username}: ${pending.n} membership prizes are still being granted. Try again in a few minutes.`
          )
        // Deleting a running grant that paused a paid membership would lose
        // the paid time. Finished grants keep their snapshot but no longer
        // hold anything.
        const holding = await tx.one<{ n: number }>(
          `select count(*)::int as n from membership_grants
           where user_id = $1 and source = any($2) and status = 'active' and paused_paid is not null`,
          [userId, TROPHY_GRANT_SOURCES]
        )
        if (holding.n > 0)
          throw new Error(
            `@${username}: a trophy grant is holding a paid membership. Reset this one by hand.`
          )
        await tx.none(
          `delete from user_entitlements e using membership_grants g
           where e.user_id = $1 and g.user_id = $1 and g.source = any($2)
             and e.metadata->>'membershipGrantId' = g.id::text`,
          [userId, TROPHY_GRANT_SOURCES]
        )
        await tx.none(
          `delete from membership_grants where user_id = $1 and source = any($2)`,
          [userId, TROPHY_GRANT_SOURCES]
        )
        // Take back the freezes trophies paid, never below zero. A freeze
        // bought after one was used can go too: fine on dev.
        await tx.none(
          `update users set data = jsonb_set(coalesce(data, '{}'::jsonb), '{streakForgiveness}',
             to_jsonb(greatest(coalesce(floor((data->>'streakForgiveness')::numeric), 0)::int
               - (select coalesce(sum(freezes), 0)::int from user_trophy_rewards where user_id = $1), 0)))
           where id = $1`,
          [userId]
        )
        for (const table of [
          'user_trophy_rewards',
          'user_trophy_milestones',
          'user_showcase',
          'user_trophy_rank_peaks',
          'trophy_starter_backfill',
        ])
          await tx.none(`delete from ${table} where user_id = $1`, [userId])
      })

    await removeAll()
    // A sweep that read a prize before the lock can still grant it after.
    // Look again, and clear anything that came back.
    await new Promise((r) => setTimeout(r, 3000))
    const again = await pg.one<Counts>(COUNTS_SQL, [
      userId,
      TROPHY_GRANT_SOURCES,
    ])
    if (again.trophy_grants || again.receipts || again.claims) {
      console.log('Something came back after the reset; clearing again', again)
      await removeAll()
    }

    if (preLaunch && backfill) {
      const recorded = await backfillStarterTrophies(pg, userId, pg, true)
      console.log(
        `Launch backfill for @${username}: ${
          recorded?.length ?? 0
        } Getting Started steps marked done with no prize`
      )
    }
    const after = await pg.one<Counts>(COUNTS_SQL, [
      userId,
      TROPHY_GRANT_SOURCES,
    ])
    console.log(`Reset @${username}`, after)
  }
})
