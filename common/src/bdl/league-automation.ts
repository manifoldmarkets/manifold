import type { BdlLeagueKey } from './leagues'
import { MAJOR_WAVES } from './major-leagues'

export const AUTOMATION_WAVES = {
  ...MAJOR_WAVES,
  epl: 2,
  laliga: 2,
  seriea: 2,
  bundesliga: 2,
  ligue1: 2,
  ncaab: 2,
  ncaaw: 3,
  ncaaf: 3,
  mma: 2,
  atp: 3,
  pga: 3,
  cs: 4,
  valorant: 4,
  lol: 4,
  dota: 4,
} satisfies Partial<Record<BdlLeagueKey, number>>

export type AutomationLeague = keyof typeof AUTOMATION_WAVES
export const isAutomationLeague = (scope: string): scope is AutomationLeague =>
  Object.prototype.hasOwnProperty.call(AUTOMATION_WAVES, scope)
export const AUTOMATION_SHARED_SCOPES = [
  'wave:1',
  'wave:2',
  'wave:3',
  'wave:4',
  'global',
] as const
export const AUTOMATION_SCOPES = [
  ...Object.keys(AUTOMATION_WAVES),
  ...AUTOMATION_SHARED_SCOPES,
]

// Left at kickoff: the worst-case payout (Ṁ) the kickoff liquidity job
// withdraws a league's markets down to, 2 minutes before start. Null is off;
// 0 takes as much as the pools allow. Shared scopes always keep null.
export const MAX_KICKOFF_KEEP_AMOUNT = 2147483647
export const isKickoffKeepAmount = (x: unknown): x is number =>
  typeof x === 'number' &&
  Number.isInteger(x) &&
  x >= 0 &&
  x <= MAX_KICKOFF_KEEP_AMOUNT

export type LeagueAutomationRow = {
  scope: string
  enabled: boolean
  baseAnte: number | null
  cap: number | null
  kickoffKeepAmount: number | null
  esportsTournaments?: string[]
}
export type LeagueAutomationChange = {
  expected: LeagueAutomationRow
  next: LeagueAutomationRow
}
