import {
  DEFAULT_ESPORTS_TOURNAMENTS,
  isEsportsLeague,
} from 'common/bdl/esports-tournaments'
import { APIError } from 'common/api/utils'
import {
  AUTOMATION_SCOPES,
  AUTOMATION_WAVES,
  isAutomationLeague,
  LeagueAutomationChange,
  LeagueAutomationRow,
  MAX_KICKOFF_WITHDRAW_PCT,
} from 'common/bdl/league-automation'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { isEqual } from 'lodash'
import type { SupabaseDirectClient } from '../supabase/init'
import { SPORTS_CREATION_BUDGET_LOCK_SQL } from './major-settings'

export async function readLeagueAutomation(
  pg: Pick<SupabaseDirectClient, 'manyOrNone'>,
  scopes = AUTOMATION_SCOPES
) {
  const rows = await pg.manyOrNone<
    LeagueAutomationRow & { tournaments: string[] | null }
  >(
    `select scope, enabled, base_ante as "baseAnte", ante_cap as cap,
       kickoff_withdraw_pct as "kickoffWithdrawPct", esports_tournaments as tournaments
     from sports_creation_settings where scope = any($1::text[]) order by scope`,
    [scopes]
  )
  return rows.map(
    ({ tournaments, ...row }): LeagueAutomationRow =>
      isEsportsLeague(row.scope)
        ? {
            ...row,
            esportsTournaments:
              tournaments ?? DEFAULT_ESPORTS_TOURNAMENTS[row.scope],
          }
        : row
  )
}

export async function saveLeagueAutomation(
  pg: SupabaseDirectClient,
  changes: LeagueAutomationChange[],
  userId: string
) {
  const scopes = new Set(changes.map((change) => change.expected.scope))
  for (const { expected, next } of changes) {
    const pct = next.kickoffWithdrawPct
    if (
      !Number.isInteger(pct) ||
      pct < 0 ||
      pct > MAX_KICKOFF_WITHDRAW_PCT ||
      (pct !== 0 && !isAutomationLeague(next.scope))
    ) {
      throw new APIError(
        400,
        'Withdraw at kickoff must be a whole percent from 0 to 100, and 0 outside a league.'
      )
    }
    if (
      !expected.enabled &&
      next.enabled &&
      isAutomationLeague(next.scope) &&
      (!scopes.has('global') ||
        !scopes.has('wave:' + AUTOMATION_WAVES[next.scope]))
    ) {
      throw new APIError(
        409,
        'Include the current wave and global caps when enabling a league.'
      )
    }
  }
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
        kickoff_withdraw_pct = n."kickoffWithdrawPct",
        esports_tournaments = n."esportsTournaments", updated_by = $2, updated_at = now()
      from jsonb_to_recordset($1::jsonb) as n(scope text, enabled boolean, cap integer, "baseAnte" integer, "kickoffWithdrawPct" integer, "esportsTournaments" text[])
      where s.scope = n.scope`,
      [
        JSON.stringify(
          changes.filter((c) => !isEqual(c.expected, c.next)).map((c) => c.next)
        ),
        userId,
      ]
    )
  })
}
