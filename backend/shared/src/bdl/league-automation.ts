import { APIError } from 'common/api/utils'
import {
  AUTOMATION_SCOPES,
  LeagueAutomationChange,
  LeagueAutomationRow,
} from 'common/bdl/league-automation'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { isEqual } from 'lodash'
import type { SupabaseDirectClient } from '../supabase/init'
import { SPORTS_CREATION_BUDGET_LOCK_SQL } from './major-settings'

export function readLeagueAutomation(
  pg: Pick<SupabaseDirectClient, 'manyOrNone'>,
  scopes = AUTOMATION_SCOPES
) {
  return pg.manyOrNone<LeagueAutomationRow>(
    `select scope, enabled, base_ante as "baseAnte", ante_cap as cap
     from sports_creation_settings where scope = any($1::text[]) order by scope`,
    [scopes]
  )
}

export async function saveLeagueAutomation(
  pg: SupabaseDirectClient,
  changes: LeagueAutomationChange[],
  userId: string
) {
  await pg.tx(async (tx) => {
    await tx.one(SPORTS_CREATION_BUDGET_LOCK_SQL)
    const current = await readLeagueAutomation(
      tx,
      changes.map((c) => c.expected.scope)
    )
    if (
      current.length !== changes.length ||
      changes.some(
        ({ expected }) =>
          !isEqual(
            expected,
            current.find((r) => r.scope === expected.scope)
          )
      )
    ) {
      throw new APIError(
        409,
        'The league or shared budget changed. Refresh the settings and try again.'
      )
    }
    if (!isSportsBdlEnabled()) throw new APIError(404, 'Sports BDL disabled')
    await tx.none(
      `update sports_creation_settings s set
        enabled = n.enabled, ante_cap = n.cap, base_ante = n."baseAnte",
        updated_by = $2, updated_at = now()
      from jsonb_to_recordset($1::jsonb) as n(scope text, enabled boolean, cap integer, "baseAnte" integer)
      where s.scope = n.scope`,
      [JSON.stringify(changes.map((c) => c.next)), userId]
    )
  })
}
