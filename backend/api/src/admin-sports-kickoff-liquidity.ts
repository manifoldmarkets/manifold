// Kickoff liquidity for the sports game markets on /admin/sports: the switch
// (everything, a competition, one game), and what both plans did and are
// about to do. The job is shared/sports-kickoff-liquidity.ts; its rules are
// common/sports-kickoff-liquidity.ts.

import { uniqBy } from 'lodash'

import { ENV } from 'common/envs/constants'
import { getCommittedLiquidityWithdrawalSwitches } from 'common/liquidity-withdrawal'
import { SPORTS_CALENDAR } from 'common/sports-calendar'
import {
  getKickoffMaxMode,
  isKickoffModeTarget,
  KickoffAdminRow,
  KICKOFF_GLOBAL_TARGET,
} from 'common/sports-kickoff-liquidity'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import {
  getKickoffContext,
  KICKOFF_OUTSTANDING_SQL,
  KickoffActionRow,
  listKickoffRows,
  readKickoffModes,
  setKickoffMode,
  getKickoffRows,
} from 'shared/sports-kickoff-liquidity'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { LOCAL_ONLY, log } from 'shared/utils'
import { HOUR_MS } from 'common/util/time'
import { APIError, APIHandler } from './helpers/endpoint'

type Result = {
  amount?: unknown
  houseCredit?: unknown
  credits?: unknown
  ownPending?: unknown
  capped?: unknown
  reason?: unknown
  attention?: unknown
  incident?: unknown
  secondsLate?: unknown
}
const num = (x: unknown) =>
  typeof x === 'number' && Number.isFinite(x) ? x : undefined
const numbers = (x: unknown): { [id: string]: number } =>
  x && typeof x === 'object'
    ? Object.fromEntries(
        Object.entries(x as Record<string, unknown>).flatMap(([k, v]) =>
          num(v) === undefined ? [] : [[k, v as number]]
        )
      )
    : {}

const toAdminRow = (
  row: KickoffActionRow,
  houseId: string
): KickoffAdminRow => {
  const r = (row.result ?? {}) as Result
  const credits = numbers(r.credits)
  const own = numbers(r.ownPending)
  const others = Object.keys(credits).filter((id) => id !== houseId)
  return {
    run: row.kind,
    id: row.id,
    contractId: row.contractId,
    question: row.plan.question ?? '',
    action: row.action,
    seq: row.seq,
    state: row.state,
    kickoffTime: row.kickoffTime,
    dueTime: row.dueTime,
    finishedTime: row.finishedTime,
    emergencyReason: row.emergencyReason,
    attempts: row.attempts,
    lastError: row.lastError,
    amount: num(r.amount),
    houseCredit: num(r.houseCredit),
    othersPending: others.reduce((s, id) => s + (own[id] ?? 0), 0),
    othersByUnits: others.reduce(
      (s, id) => s + (credits[id] ?? 0) - (own[id] ?? 0),
      0
    ),
    capped: r.capped === true,
    reason: typeof r.reason === 'string' ? r.reason : undefined,
    attention: r.attention === true,
    incident: r.incident === true,
    secondsLate: num(r.secondsLate),
  }
}

export const adminSportsKickoffLiquidity: APIHandler<
  'admin-sports-kickoff-liquidity'
> = async (_props, auth) => {
  throwErrorIfNotAdmin(auth.uid)
  const pg = createSupabaseDirectClient()
  const ctx = getKickoffContext()
  const now = Date.now()
  const modes = await readKickoffModes(pg)
  const meta = await pg.map(
    `select target, updated_by, updated_time from sports_kickoff_liquidity_modes`,
    [],
    (r: { target: string; updated_by: string; updated_time: string }) => r
  )
  const byTarget = new Map(meta.map((m) => [m.target, m]))
  const next = await listKickoffRows(pg, now, now + 24 * HOUR_MS)
  const last = await listKickoffRows(pg, now - 48 * HOUR_MS, now)
  // Terminal errors, and finished withdrawals flagged for attention, of
  // the last 30 days, selected in SQL.
  const since = now - 30 * 24 * HOUR_MS
  const attention = [
    ...(await getKickoffRows(pg, 'live', { attentionSince: since })),
    ...(await getKickoffRows(pg, 'dry-run', { attentionSince: since })),
  ]
  const beat = await pg.oneOrNone<{
    line: string
    switches: { lpUnitsEnabled: boolean; linkedPoolWithdrawalEnabled: boolean }
    mode: string
    updated_time: string
  }>(
    `select line, switches, mode, updated_time
     from sports_kickoff_liquidity_heartbeat where id = 'scheduler'`
  )
  const startOfDay = new Date(now).setUTCHours(0, 0, 0, 0)
  const doneToday = (rows: KickoffActionRow[], kind: 'live' | 'dry-run') =>
    rows
      .filter(
        (r) =>
          r.kind === kind &&
          r.action === 'withdraw' &&
          r.state === 'done' &&
          (r.finishedTime ?? 0) >= startOfDay
      )
      .reduce((s, r) => s + (num((r.result as Result)?.amount) ?? 0), 0)
  const recent = [...next, ...last]
  const outstanding = Number(
    (
      await pg.one<{ outstanding: number }>(KICKOFF_OUTSTANDING_SQL, [
        ctx.houseId,
      ])
    ).outstanding
  )
  // The legacy Odds competitions, which a competition row is set for.
  const competitions = uniqBy(
    SPORTS_CALENDAR.filter((e) => !!e.oddsKey && e.provider === undefined),
    (e) => e.competitionId
  ).map((e) => ({ id: e.competitionId, label: e.competition }))
  return {
    competitions,
    modes: modes.map((m) => ({
      ...m,
      updatedBy: byTarget.get(m.target)?.updated_by ?? '',
      updatedTime: new Date(
        byTarget.get(m.target)?.updated_time ?? 0
      ).getTime(),
    })),
    cap: getKickoffMaxMode(ENV, LOCAL_ONLY),
    switches: getCommittedLiquidityWithdrawalSwitches(),
    ...(beat
      ? {
          heartbeat: {
            switches: beat.switches,
            mode: beat.mode,
            line: beat.line,
            time: new Date(beat.updated_time).getTime(),
          },
        }
      : {}),
    next24h: next.map((r) => toAdminRow(r, ctx.houseId)),
    last48h: last.map((r) => toAdminRow(r, ctx.houseId)),
    needsAttention: attention.map((r) => toAdminRow(r, ctx.houseId)),
    totals: {
      outstanding,
      withdrawnToday: doneToday(recent, 'live'),
      dryRunWouldWithdraw: doneToday(recent, 'dry-run'),
    },
  }
}

export const adminSportsSetKickoffLiquidityMode: APIHandler<
  'admin-sports-set-kickoff-liquidity-mode'
> = async (props, auth) => {
  throwErrorIfNotAdmin(auth.uid)
  const {
    target,
    mode,
    liveFrom,
    liveUntil,
    clearWindow,
    autoAdd,
    addAnte,
    autoWithdraw,
    withdrawTo,
    expectedUpdatedTime,
  } = props
  const controls = { autoAdd, addAnte, autoWithdraw, withdrawTo }
  if (!isKickoffModeTarget(target))
    throw new APIError(
      400,
      `The target is ${KICKOFF_GLOBAL_TARGET}, competition:<id> or game:<market id>`
    )
  if (target.startsWith('competition:')) {
    const id = target.slice('competition:'.length)
    if (!SPORTS_CALENDAR.some((e) => e.competitionId === id))
      throw new APIError(400, `No competition ${id} in the sports calendar`)
  }
  if (
    !target.startsWith('competition:') &&
    Object.values(controls).some((c) => c !== undefined)
  )
    throw new APIError(
      400,
      'Auto-add and auto-withdraw are set on a competition:<id> row'
    )
  if (
    liveFrom !== undefined &&
    liveUntil !== undefined &&
    liveFrom >= liveUntil
  )
    throw new APIError(400, 'live_from must be before live_until')
  const pg = createSupabaseDirectClient()
  // The merged window and the controls are checked again as written.
  await setKickoffMode(
    pg,
    {
      target,
      mode,
      liveFrom,
      liveUntil,
      clearWindow,
      expectedUpdatedTime,
      ...controls,
    },
    auth.uid
  )
  log(
    `[sports-kickoff-liquidity] ${auth.uid} set ${target}${
      mode ? ` to ${mode}` : ''
    }${
      liveFrom || liveUntil
        ? ` for kickoffs in [${
            liveFrom ? new Date(liveFrom).toISOString() : '…'
          }, ${liveUntil ? new Date(liveUntil).toISOString() : '…'})`
        : ''
    }${clearWindow ? ' (window cleared first)' : ''}${
      autoAdd !== undefined ? `; auto-add ${autoAdd ? 'on' : 'off'}` : ''
    }${addAnte !== undefined ? ` at Ṁ${addAnte}` : ''}${
      autoWithdraw !== undefined
        ? `; auto-withdraw ${autoWithdraw ? 'on' : 'off'}`
        : ''
    }${withdrawTo !== undefined ? `, leaving Ṁ${withdrawTo}` : ''}`
  )
  return { target, mode }
}
