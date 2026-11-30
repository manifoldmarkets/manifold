// One-off: set totalLiquidity on open markets that have none on record.
//
// Some markets from 2022 and 2023 have no totalLiquidity in their data (or a
// JSON null there). Adding liquidity, a house subsidy or an answer to one
// fails, because a counter of money must exist before it is incremented
// (FieldVal.increment). This sets it to what totalLiquidity counts:
// - the sum of the market's liquidity provisions (contract_liquidity: antes,
//   adds, house subsidies and answer costs, less withdrawals);
// - or, for a multiple choice market with no provisions on record, the sum of
//   its answers' own total_liquidity.
// A market with neither is left alone and listed.
//
// Dry run by default: it lists every market it would change and why it would
// leave the others. With --apply it writes, and only where the field is still
// missing or null, so running it again changes nothing more.
//
//   cd backend/scripts
//   firebase use dev
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node backfill-missing-total-liquidity.ts --env dev
//   NEXT_PUBLIC_FIREBASE_ENV=DEV npx ts-node backfill-missing-total-liquidity.ts --env dev --apply
//
// For prod: `firebase use prod`, NEXT_PUBLIC_FIREBASE_ENV=PROD and --env prod.
// --env must name the database the script is connected to, and the Firebase
// project must agree, or it stops before reading anything.
import { runScript } from 'run-script'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { getLocalEnv } from 'shared/init-admin'
import { getInstanceId } from 'shared/supabase/init'

type Candidate = {
  id: string
  slug: string
  mechanism: string
  provisions: number
  provisions_total: number | null
  answers: number
  answers_missing_total: number
  answers_total: number | null
}

const connectedTo = () => {
  const id = getInstanceId()
  return id === PROD_CONFIG.supabaseInstanceId
    ? 'prod'
    : id === DEV_CONFIG.supabaseInstanceId
    ? 'dev'
    : `instance ${id}`
}

// The value to set, or why there is none.
const totalFor = (c: Candidate): { total: number } | { skip: string } => {
  if (c.provisions > 0) {
    const total = c.provisions_total ?? NaN
    return Number.isFinite(total) && total > 0
      ? { total }
      : { skip: `provisions sum to ${c.provisions_total}` }
  }
  if (c.mechanism.startsWith('cpmm-multi') && c.answers > 0) {
    if (c.answers_missing_total > 0)
      return { skip: `${c.answers_missing_total} answers have no total` }
    const total = c.answers_total ?? NaN
    return Number.isFinite(total) && total > 0
      ? { total }
      : { skip: `answers' totals sum to ${c.answers_total}` }
  }
  return { skip: 'no liquidity provisions on record' }
}

runScript(async ({ pg }) => {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const envIndex = args.indexOf('--env')
  const envArg = envIndex >= 0 ? args[envIndex + 1] : undefined
  const target = connectedTo()
  const firebaseProject = getLocalEnv().toLowerCase()
  console.log(
    `Connected to: ${target} (Firebase project: ${firebaseProject})${
      apply ? '' : ', dry run'
    }`
  )
  if (envArg !== target || firebaseProject !== target) {
    console.error(
      `Stopping: --env must be ${target}, and the Firebase project must match it.`
    )
    process.exitCode = 1
    return
  }

  const candidates = await pg.manyOrNone<Candidate>(
    `select c.id, c.slug, c.mechanism,
      coalesce(l.n, 0)::int as provisions,
      l.total::float8 as provisions_total,
      coalesce(a.n, 0)::int as answers,
      coalesce(a.missing, 0)::int as answers_missing_total,
      a.total::float8 as answers_total
    from contracts c
    left join (
      select contract_id, count(*) as n, sum((data->>'amount')::numeric) as total
      from contract_liquidity group by contract_id
    ) l on l.contract_id = c.id
    left join (
      select contract_id, count(*) as n,
        count(*) filter (where total_liquidity is null) as missing,
        sum(total_liquidity) as total
      from answers group by contract_id
    ) a on a.contract_id = c.id
    where c.mechanism like 'cpmm%'
      and c.resolution is null
      and (not (c.data ? 'totalLiquidity')
        or jsonb_typeof(c.data->'totalLiquidity') = 'null')
    order by c.created_time`
  )
  console.log(`${candidates.length} open markets have no totalLiquidity.`)

  let set = 0
  let left = 0
  for (const c of candidates) {
    const result = totalFor(c)
    if ('skip' in result) {
      left++
      console.log(`LEAVE  ${c.id} ${c.slug} (${c.mechanism}): ${result.skip}`)
      continue
    }
    console.log(
      `${apply ? 'SET   ' : 'WOULD SET'} ${c.id} ${c.slug} (${
        c.mechanism
      }): totalLiquidity = ${result.total}`
    )
    if (apply) {
      const updated = await pg.result(
        `update contracts
        set data = data || jsonb_build_object('totalLiquidity', $2::numeric)
        where id = $1
          and (not (data ? 'totalLiquidity')
            or jsonb_typeof(data->'totalLiquidity') = 'null')`,
        [c.id, result.total]
      )
      if (updated.rowCount === 1) set++
    } else set++
  }
  console.log(
    `${apply ? 'Set' : 'Would set'} ${set}; left ${left}. ${
      apply ? '' : 'Nothing was written: add --apply to write.'
    }`
  )
})
