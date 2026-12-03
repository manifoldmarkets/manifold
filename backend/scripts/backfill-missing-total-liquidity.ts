// One-off: set totalLiquidity on open binary markets that have none on record,
// where their liquidity history makes the value clear.
//
// Some markets from 2022 and 2023 have no totalLiquidity in their data (or a
// JSON null there). Adding liquidity, a house subsidy or an answer to one
// fails, because a counter of money must exist before it is incremented
// (FieldVal.increment). totalLiquidity counts the ante, adds, house subsidies
// and answer costs, less withdrawals: what contract_liquidity records. So this
// sets it to the sum of a market's provisions, but only for a binary market
// whose provisions include exactly one ante, made with the market. Without
// that, a missing ante row would make the sum too small, and a multiple choice
// market's answers don't add up to its ante. Every other market is listed for
// a decision by hand. On markets from before bet fees went into the pools
// through provisions, the sum can be lower than what the counter would have
// been; it only has to be a number for adds to work.
//
// Dry run by default: it lists every market it would change and why it leaves
// the others. With --apply it writes, and only to a market that is still open
// and still has no totalLiquidity, so running it again changes nothing more.
//
//   cd backend/scripts
//   firebase use dev
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node backfill-missing-total-liquidity.ts --env dev
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node backfill-missing-total-liquidity.ts --env dev --apply
//
// For prod: `firebase use prod`, NEXT_PUBLIC_FIREBASE_ENV=PROD and --env prod.
// --env must name the database the script is connected to, and the Firebase
// project it initialized must be the same environment's, or it stops before
// reading anything. It refuses to run under LOCAL_ONLY.
import * as admin from 'firebase-admin'
import { runScript } from 'run-script'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { getInstanceId } from 'shared/supabase/init'

type Candidate = {
  id: string
  slug: string
  mechanism: string
  provisions: number
  ante_rows: number
  ante_with_market: number
  amounts_not_numbers: number
  provisions_total: number | null
}

// A market that is open: not resolved, not closed, not deleted.
const OPEN = `c.resolution is null and c.resolution_time is null
  and (c.close_time is null or c.close_time > now())
  and not coalesce(c.deleted, false)`
const MISSING = `(not (c.data ? 'totalLiquidity')
  or jsonb_typeof(c.data->'totalLiquidity') = 'null')`

const environmentOf = (instanceId: string, projectId: string | undefined) => {
  const database =
    instanceId === PROD_CONFIG.supabaseInstanceId
      ? 'prod'
      : instanceId === DEV_CONFIG.supabaseInstanceId
      ? 'dev'
      : `instance ${instanceId}`
  const firebase =
    projectId === PROD_CONFIG.firebaseConfig.projectId
      ? 'prod'
      : projectId === DEV_CONFIG.firebaseConfig.projectId
      ? 'dev'
      : `project ${projectId}`
  return { database, firebase }
}

// The value to set, or why there is none.
const totalFor = (c: Candidate): { total: number } | { leave: string } => {
  if (c.mechanism !== 'cpmm-1')
    return { leave: `${c.mechanism}: set by hand if needed` }
  if (c.provisions === 0) return { leave: 'no liquidity provisions on record' }
  if (c.amounts_not_numbers > 0)
    return {
      leave: `${c.amounts_not_numbers} provisions have no numeric amount`,
    }
  if (c.ante_rows !== 1 || c.ante_with_market !== 1)
    return {
      leave: `${c.ante_rows} ante rows, ${c.ante_with_market} made with the market`,
    }
  const total = c.provisions_total ?? NaN
  return Number.isFinite(total) && total > 0
    ? { total }
    : { leave: `provisions sum to ${c.provisions_total}` }
}

runScript(async ({ pg }) => {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const envIndex = args.indexOf('--env')
  const envArg = envIndex >= 0 ? args[envIndex + 1] : undefined
  if (process.env.LOCAL_ONLY) {
    console.error('Stopping: this script does not run under LOCAL_ONLY.')
    process.exitCode = 1
    return
  }
  const { database, firebase } = environmentOf(
    getInstanceId(),
    admin.app().options.projectId
  )
  console.log(
    `Connected to: ${database} (Firebase: ${firebase})${
      apply ? '' : ', dry run'
    }`
  )
  if (envArg !== database || firebase !== database) {
    console.error(
      `Stopping: --env must be ${database}, and the Firebase project must be the same environment's.`
    )
    process.exitCode = 1
    return
  }

  const candidates = await pg.manyOrNone<Candidate>(
    `select c.id, c.slug, c.mechanism,
      count(l.liquidity_id)::int as provisions,
      count(l.liquidity_id)
        filter (where (l.data->>'isAnte')::boolean)::int as ante_rows,
      count(l.liquidity_id)
        filter (where (l.data->>'isAnte')::boolean
          and abs(extract(epoch from l.created_time - c.created_time)) < 60
        )::int as ante_with_market,
      count(l.liquidity_id)
        filter (where jsonb_typeof(l.data->'amount') is distinct from 'number')
        ::int as amounts_not_numbers,
      sum((l.data->>'amount')::numeric)::float8 as provisions_total
    from contracts c
    left join contract_liquidity l on l.contract_id = c.id
    where c.mechanism like 'cpmm%' and ${OPEN} and ${MISSING}
    group by c.id, c.slug, c.mechanism, c.created_time
    order by c.created_time`
  )
  console.log(`${candidates.length} open markets have no totalLiquidity.`)

  let set = 0
  let left = 0
  for (const c of candidates) {
    const result = totalFor(c)
    if ('leave' in result) {
      left++
      console.log(`LEAVE      ${c.id} ${c.slug}: ${result.leave}`)
      continue
    }
    if (!apply) {
      set++
      console.log(
        `WOULD SET  ${c.id} ${c.slug}: totalLiquidity = ${result.total}`
      )
      continue
    }
    const updated = await pg.result(
      `update contracts c
      set data = c.data || jsonb_build_object('totalLiquidity', $2::numeric)
      where c.id = $1 and ${OPEN} and ${MISSING}`,
      [c.id, result.total]
    )
    if (updated.rowCount === 1) {
      set++
      console.log(
        `SET        ${c.id} ${c.slug}: totalLiquidity = ${result.total}`
      )
    } else {
      left++
      console.log(
        `SKIPPED    ${c.id} ${c.slug}: no longer open or no longer missing`
      )
    }
  }
  console.log(
    `${apply ? 'Set' : 'Would set'} ${set}; left ${left}.${
      apply ? '' : ' Nothing was written: add --apply to write.'
    }`
  )
})
