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

// Withdraw at kickoff: the whole-percent share of a market's opening house ante
// taken back 2 minutes before kickoff. 0 is off; shared scopes always keep 0.
export const MAX_KICKOFF_WITHDRAW_PCT = 100

export type LeagueAutomationRow = {
  scope: string
  enabled: boolean
  baseAnte: number | null
  cap: number | null
  kickoffWithdrawPct: number
  esportsTournaments?: string[]
}
export type LeagueAutomationChange = {
  expected: LeagueAutomationRow
  next: LeagueAutomationRow
}
