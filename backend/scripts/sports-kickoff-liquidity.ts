// Kickoff liquidity for the sports game markets, by hand: inspect a slate,
// reconcile the ledger, run the due actions, set an emergency trigger, add a
// follow-up withdrawal. Everything that moves mana goes through the job's
// own executor (shared/sports-kickoff-liquidity.ts): the same keys, the same
// locks, one transaction per action, so it can't double a withdrawal the
// scheduler makes at the same moment.
//
//   --inspect [--from <iso>] [--to <iso>]   Q1 for kickoffs in the range
//                                           (default: the last and next day)
//   --reconcile                             Q3, Q3b, Q3c, Q4 and Q6
//   --plan                                  run the planner once
//   --due [--apply]                         list what is due; --apply runs it
//   --contract <id> --emergency <reason>    due at once, whatever the market
//                                           stores as its kickoff
//   --contract <id> --follow-up --after <seq>   a new withdrawal (next seq)
//                                           after a finished one, due now;
//                                           run it with --due --apply
//
// Without --apply nothing is written, except by --plan, --emergency and
// --follow-up, which only write the job's own rows.

import * as fs from 'fs'
import * as path from 'path'
import { HOUR_MS } from 'common/util/time'
import {
  addKickoffFollowUp,
  executeKickoffAction,
  findDueKickoffWork,
  getKickoffContext,
  KickoffContext,
  planKickoffActions,
  setKickoffEmergency,
} from 'shared/sports-kickoff-liquidity'
import { SupabaseDirectClient } from 'shared/supabase/init'

const QUERIES = path.join(__dirname, 'sports-kickoff-liquidity-queries')
export const readKickoffQuery = (name: string) =>
  fs.readFileSync(path.join(QUERIES, `${name}.sql`), 'utf8')

const arg = (argv: string[], name: string) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

const print = (title: string, rows: unknown[]) => {
  console.log(`\n== ${title}: ${rows.length} row(s)`)
  if (rows.length > 0) console.table(rows)
}

export async function kickoffScript(
  pg: SupabaseDirectClient,
  argv: string[],
  ctx: KickoffContext
) {
  const contractId = arg(argv, '--contract')
  const apply = argv.includes('--apply')
  const house = ctx.houseId

  if (argv.includes('--inspect')) {
    const now = ctx.now()
    const from = Date.parse(arg(argv, '--from') ?? '') || now - 24 * HOUR_MS
    const to = Date.parse(arg(argv, '--to') ?? '') || now + 24 * HOUR_MS
    print(
      'Q1 slate',
      await pg.manyOrNone(readKickoffQuery('q1-slate'), [
        new Date(from).toISOString(),
        new Date(to).toISOString(),
      ])
    )
    return
  }

  if (argv.includes('--reconcile')) {
    print(
      'Q3 ledger against actions (expect none)',
      await pg.manyOrNone(readKickoffQuery('q3-reconcile'))
    )
    print(
      'Q3b done results (expect none)',
      await pg.manyOrNone(readKickoffQuery('q3b-done-results'))
    )
    print(
      'Q3b retained results (expect none)',
      await pg.manyOrNone(readKickoffQuery('q3b-retained-results'))
    )
    print(
      'Q3c pending left (expect none)',
      await pg.manyOrNone(readKickoffQuery('q3c-pending-left'))
    )
    print(
      'Q4 funded markets past kickoff',
      await pg.manyOrNone(readKickoffQuery('q4-funded-markets'), [house])
    )
    for (const q of [
      'q6-balance',
      'q6-outstanding',
      'q6-hypothetical-outstanding',
      'q6-hypothetical-cash',
    ])
      print(q, await pg.manyOrNone(readKickoffQuery(q), [house]))
    return
  }

  if (argv.includes('--plan')) {
    console.log(await planKickoffActions(pg, ctx))
    return
  }

  if (contractId && argv.includes('--emergency')) {
    const reason = arg(argv, '--emergency')
    if (!reason) throw new Error('--emergency needs a reason')
    const n = await setKickoffEmergency(pg, {
      contractId,
      reason: `by hand: ${reason}`,
      observedTime: ctx.now(),
      detail: { by: 'script' },
    })
    console.log(`emergency trigger set on ${n} withdrawal(s) of ${contractId}`)
    return
  }

  if (contractId && argv.includes('--follow-up')) {
    // The follow-up names the withdrawal it follows, which must have
    // finished: run again with the same --after, it returns the follow-up
    // already made rather than making a second.
    const after = Number(arg(argv, '--after'))
    if (!Number.isInteger(after) || after < 1) {
      print(
        'withdrawals of this market',
        await pg.manyOrNone(
          `select seq, state, due_time, finished_time
           from sports_kickoff_liquidity_actions
           where contract_id = $1 and action = 'withdraw' order by seq`,
          [contractId]
        )
      )
      console.log('Add --after <seq of the finished withdrawal to follow>.')
      return
    }
    const { key, created } = await addKickoffFollowUp(
      pg,
      contractId,
      after,
      ctx.now()
    )
    console.log(
      created
        ? `follow-up withdrawal ${key} is due now`
        : `follow-up withdrawal ${key} already exists; nothing added`
    )
    return
  }

  if (argv.includes('--due')) {
    const due = await findDueKickoffWork(pg, ctx.now())
    print('due', due)
    if (!apply) {
      console.log(
        '\nNothing run: add --apply to run these through the executor.'
      )
      return
    }
    for (const work of due) {
      const outcome = await executeKickoffAction(pg, ctx, work)
      console.log(
        `${work.kind} ${work.action} ${work.id}: ${outcome.state}${
          outcome.detail ? ` (${outcome.detail})` : ''
        }`
      )
    }
    return
  }

  console.log(
    'Usage: --inspect | --reconcile | --plan | --due [--apply] | --contract <id> --emergency <reason> | --contract <id> --follow-up --after <seq>'
  )
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  if (process.env.LOCAL_ONLY === 'true')
    // A local stack: its own database, no secrets to load.
    import('shared/supabase/init').then(
      async ({ createSupabaseDirectClient }) => {
        await kickoffScript(
          createSupabaseDirectClient(),
          argv,
          getKickoffContext()
        )
        process.exit(0)
      }
    )
  else
    import('run-script').then(({ runScript }) =>
      runScript(async ({ pg }) => {
        await kickoffScript(pg, argv, getKickoffContext())
      })
    )
}
