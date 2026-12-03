// DEV ONLY. Puts one or more dev accounts back to "never claimed a trophy",
// so the trophies flow can be tried again. Lives on the trophies-dev branch
// only; it is not part of any PR.
//
//   cd backend/scripts      (in the trophies-dev worktree)
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node dev-trophies-reset.ts Gen          (dry run)
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node dev-trophies-reset.ts Gen --apply
//
// It undoes what claiming did: claims, profile pins, prize receipts, the
// streak freezes trophies paid (never below zero), the free membership days
// trophies granted (and the membership those days started), rank peaks and
// the Getting Started launch marker. Mana stays, and so do net worth peaks
// and old "membership ending" notices: claiming again pays the mana again.
//
// An account made before Getting Started launched on dev (1 Nov 2026) is then
// run through the launch backfill with live stats, as older accounts will be
// at launch: Getting Started steps it has done are marked claimed with no
// prize, and steps it does later pay as usual. Its Account Age anniversaries
// before launch are held automatically (getAutomaticClaims) and pay nothing.
// Pass --no-backfill to leave Getting Started hidden for it instead.
// If the backfill fails, run the same command again.
//
// Don't claim on the account while it resets. A prize paid in the last two
// minutes, or one still being granted, makes it wait: a worker may still be
// holding it.
//
// Accepted for dev: a prize sweep that read a receipt and reaches it more than
// two minutes later can still grant those days again after the reset (prod
// never deletes grants, so there it can't). The final counts show it as
// trophy_grants > 0; running the reset again clears it.
import { ENV } from 'common/envs/constants'
import { DEV_CONFIG } from 'common/envs/dev'
import { getServiceAccountCredentials, loadSecretsToEnv } from 'common/secrets'
import { STARTER_TROPHIES_START_TIME } from 'common/trophies'
import { backfillStarterTrophies } from 'shared/backfill-starter-trophies'
import { getLocalEnv } from 'shared/init-admin'
import { createSupabaseDirectClient, getInstanceId } from 'shared/supabase/init'

const TROPHY_GRANT_SOURCES = ['trophy', 'trophy-rank']
const DEV_DB_HOST = `db.${DEV_CONFIG.supabaseInstanceId}.supabase.co`
// The nightly rank job holds this lock from publishing ranks to paying titles.
const RANK_JOB_LOCK =
  "select pg_advisory_xact_lock(hashtext('update-trophy-ranks'))"

type Counts = {
  claims: number
  receipts: number
  pending: number
  recent: number
  holding: number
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
   (select count(*)::int from user_trophy_rewards where user_id = $1
      and greatest(created_time, coalesce(membership_settled_time, created_time)) > statement_timestamp() - interval '2 minutes') as recent,
   (select count(*)::int from membership_grants where user_id = $1 and source = any($2)
      and status = 'active' and paused_paid is not null) as holding,
   (select coalesce(sum(freezes), 0)::int from user_trophy_rewards where user_id = $1) as freezes_paid,
   (select coalesce(cardinality(pins), 0) from user_showcase where user_id = $1) as pins,
   (select count(*)::int from user_trophy_rank_peaks where user_id = $1) as rank_peaks,
   exists (select 1 from trophy_starter_backfill where user_id = $1) as marker,
   (select count(*)::int from membership_grants where user_id = $1 and source = any($2)) as trophy_grants,
   (select count(*)::int from user_entitlements e join membership_grants g
      on e.metadata->>'membershipGrantId' = g.id::text
    where e.user_id = $1 and g.user_id = $1 and g.source = any($2)) as entitlements,
   (select coalesce(floor((data->>'streakForgiveness')::numeric), 0)::int from users where id = $1) as freezes_held`

// A cleanup pass clears what a worker granted after the first pass, so
// recent or pending prizes are what it is there for.
const blockers = (c: Counts, cleanup = false) =>
  [
    !cleanup &&
      c.pending > 0 &&
      `${c.pending} membership prizes are still being granted`,
    !cleanup && c.recent > 0 && 'a prize was paid in the last two minutes',
    c.holding > 0 &&
      'a trophy grant is holding a paid membership (reset by hand)',
  ].filter((b): b is string => !!b)

const errorCode = (e: unknown) =>
  typeof e === 'object' && e !== null && 'code' in e
    ? String((e as { code: unknown }).code)
    : ''

async function main() {
  // Every check comes before any secret loads, and the secrets loaded are
  // the ones from the credential checked here.
  if (ENV !== 'DEV' || process.env.LOCAL_ONLY)
    throw new Error(
      `Dev only. Run with NEXT_PUBLIC_FIREBASE_ENV=DEV (ENV=${ENV}).`
    )
  const project = getLocalEnv()
  const credentials = getServiceAccountCredentials('DEV')
  if (project !== 'DEV' || credentials?.project_id !== 'dev-mantic-markets')
    throw new Error(
      `Dev only. Firebase project=${project}, credential project=${credentials?.project_id}. Run \`firebase use dev\` in this worktree.`
    )
  await loadSecretsToEnv(credentials)
  const pg = createSupabaseDirectClient()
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
    const blocked = blockers(before)
    console.log(apply ? 'Resetting' : 'Would reset (dry run)', {
      username,
      userId,
      account: preLaunch
        ? 'made before Getting Started launched: done steps held, later steps pay'
        : 'made after launch (new user)',
      ...before,
      ...(blocked.length ? { wouldWait: blocked } : {}),
    })
    if (!apply) continue

    const removeAll = (cleanup: boolean) =>
      pg.tx(async (tx) => {
        // Wait out a nightly rank run, then hold off grant writes (the prize
        // sweep, grant expiry, a claim) until this commits.
        await tx.one(RANK_JOB_LOCK)
        await tx.none(
          'lock table membership_grants in share row exclusive mode'
        )
        await tx.one('select id from users where id = $1 for no key update', [
          userId,
        ])
        const now = await tx.one<Counts>(COUNTS_SQL, [
          userId,
          TROPHY_GRANT_SOURCES,
        ])
        const stop = blockers(now, cleanup)
        if (stop.length)
          throw new Error(
            `@${username}: ${stop.join(
              '; '
            )}. Try again in a couple of minutes.`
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

    // Grant expiry can lock the supporter row before the grants table and
    // deadlock with this; Postgres aborts one side. Try again.
    const removeWithRetry = async (cleanup = false) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await removeAll(cleanup)
        } catch (e) {
          if (attempt >= 3 || !['40P01', '40001'].includes(errorCode(e)))
            throw e
          console.log(`Lock conflict on attempt ${attempt}; trying again`)
        }
      }
    }

    await removeWithRetry()
    // A worker that read a prize before the lock can still grant it after.
    // Look again, and clear anything that came back.
    await new Promise((r) => setTimeout(r, 5000))
    const again = await pg.one<Counts>(COUNTS_SQL, [
      userId,
      TROPHY_GRANT_SOURCES,
    ])
    if (again.trophy_grants || again.receipts || again.claims) {
      console.log('Something came back after the reset; clearing again', again)
      await removeWithRetry(true)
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
  await pg.$pool.end()
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
)
