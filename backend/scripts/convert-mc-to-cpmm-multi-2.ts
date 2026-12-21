import { runScript } from 'run-script'

import * as fs from 'fs'
import * as os from 'os'
import {
  conversionTarget,
  runConversionCommand,
} from 'shared/cpmm-multi-2-conversion/run'
import { getInstanceId } from 'shared/supabase/init'
import { LOCAL_ONLY } from 'shared/utils'

/**
 * Converts open cpmm-multi-1 multiple choice markets to cpmm-multi-2, from an
 * allowlist of market ids or slugs. Read dev-docs/cpmm-multi-2-conversion.md
 * before running it on production: converting a market cannot be undone.
 *
 * A dry run unless --apply is given. A dry run locks and writes nothing; it
 * prints, for each market, whether it would convert and why not, with its
 * pools and prices before and after.
 *
 * With --apply, each market is converted in its own transaction, under a lock,
 * after every check has passed again on the locked rows. A market that fails a
 * check is left as it is and the run goes on. A market already converted is
 * reported as such, so running the same list again is safe. --env must name
 * the database the script is connected to, and --operator an admin there.
 *
 * The report is also written to a JSON file, whose path is printed. The exit
 * code is 1 if any market failed unexpectedly.
 *
 * Usage (from backend/scripts):
 *   npx ts-node convert-mc-to-cpmm-multi-2.ts wave-1.txt
 *   npx ts-node convert-mc-to-cpmm-multi-2.ts wave-1.txt --apply --env prod --operator <admin user id>
 *   npx ts-node convert-mc-to-cpmm-multi-2.ts --ids <id or slug>,<id or slug>
 *   npx ts-node convert-mc-to-cpmm-multi-2.ts wave-2.txt --allow-resting-orders
 *
 * The markets a wave can take are listed by
 * convert-mc-to-cpmm-multi-2-eligible.sql: wave 1 as it is, wave 2 (markets
 * with resting limit orders too, with --allow-resting-orders) with its
 * with_resting_orders setting turned on.
 */
runScript(async ({ pg }) => {
  const { exitCode } = await runConversionCommand(pg, process.argv.slice(2), {
    target: conversionTarget({
      localOnly: LOCAL_ONLY,
      localHost: process.env.SUPABASE_HOST,
      instanceId: LOCAL_ONLY ? undefined : getInstanceId(),
    }),
    readFile: (file) => fs.readFileSync(file, 'utf8'),
    writeFile: (file, text) => fs.writeFileSync(file, text),
    print: (line) => console.log(line),
    // Recorded beside the operator: the operator id is what the person
    // running this says, and these say where it ran.
    runner: { osUser: os.userInfo().username, host: os.hostname() },
  })
  // runScript exits with this.
  process.exitCode = exitCode
})
