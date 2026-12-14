import type { AutomationLeague } from './league-automation'
import type { BdlLeagueKey } from './leagues'
import type { SportsOpeningLine } from '../sports-kickoff-interface'

/** PostgreSQL integer columns hold whole-mana funding settings. */
export const MAX_SPORTS_CREATION_AMOUNT = 2_147_483_647
/** A typo in a starting ante must not open markets with a huge house stake. */
export const MAX_SPORTS_BASE_ANTE = 10_000
export const MAX_CREATION_GAME_KEYS = 200

/**
 * The budget holds that a preview reports for games only because the games
 * before them would use the cap up. Sports Admin lets those be ticked.
 */
export const CAP_HOLD_REASONS = [
  'league-daily-cap',
  'wave-monthly-cap',
  'global-open-cap',
] as const
export const isCapHold = (reason: string | null | undefined) =>
  CAP_HOLD_REASONS.some((cap) => cap === reason)

export const MAJOR_LEAGUES = ['nba', 'nhl', 'wnba', 'mlb', 'nfl'] as const
export type MajorLeague = (typeof MAJOR_LEAGUES)[number]
export const isMajorLeague = (key: string): key is MajorLeague =>
  MAJOR_LEAGUES.some((league) => league === key)

export const REGULATION_SOCCER_LEAGUES = [
  'epl',
  'laliga',
  'seriea',
  'bundesliga',
  'ligue1',
] as const
export type RegulationSoccerLeague = (typeof REGULATION_SOCCER_LEAGUES)[number]
const soccerOddsKeys: Record<RegulationSoccerLeague, string> = {
  epl: 'soccer_epl',
  laliga: 'soccer_spain_la_liga',
  seriea: 'soccer_italy_serie_a',
  bundesliga: 'soccer_germany_bundesliga',
  ligue1: 'soccer_france_ligue_one',
}
export const COLLEGE_MONEYLINE_LEAGUES = ['ncaab', 'ncaaw', 'ncaaf'] as const
export type CollegeMoneylineLeague = (typeof COLLEGE_MONEYLINE_LEAGUES)[number]
export const isCollegeMoneyline = (
  key: string
): key is CollegeMoneylineLeague =>
  COLLEGE_MONEYLINE_LEAGUES.some((league) => league === key)
export const MONEYLINE_LEAGUES = [
  ...MAJOR_LEAGUES,
  ...REGULATION_SOCCER_LEAGUES,
  ...COLLEGE_MONEYLINE_LEAGUES,
] as const
export type MoneylineLeague = (typeof MONEYLINE_LEAGUES)[number]
export const isMoneylineLeague = (key: string): key is MoneylineLeague =>
  MONEYLINE_LEAGUES.some((league) => league === key)

export function moneylineLeagueForOdds(sport: string, oddsKey?: string) {
  if (!oddsKey) return undefined
  if (isMajorLeague(sport)) return sport
  if (sport === 'cbb' && oddsKey === 'basketball_ncaab') return 'ncaab'
  if (sport === 'wcbb' && oddsKey === 'basketball_wncaab') return 'ncaaw'
  if (sport === 'cfb' && oddsKey === 'americanfootball_ncaaf') return 'ncaaf'
  return sport === 'soccer'
    ? REGULATION_SOCCER_LEAGUES.find((key) => soccerOddsKeys[key] === oddsKey)
    : undefined
}

export const MAJOR_WAVES: Record<MajorLeague, number> = {
  nba: 1,
  nhl: 2,
  wnba: 3,
  mlb: 3,
  nfl: 3,
}

export interface MajorSettings<L extends AutomationLeague = MajorLeague> {
  league: L
  baseAnte: number
  startsOn: string
  groupSlugs: string[]
  waveLeagueKeys: BdlLeagueKey[]
  limits: {
    perLeagueDailyAnte: number | null
    perWaveAnte: number | null
    globalOpenAnte: number | null
  }
}

export type MajorSettingRow = {
  scope: string
  cap: number | null
  baseAnte: number | null
  startsOn: string | null
  groupSlugs: string[] | null
}

export type StoredMajorSettingRow = MajorSettingRow

export type MajorCreationConfirmation = {
  awayId: number
  homeId: number
  startTime: number
  /** Only for a forced preview: every prior canceled official copy of this event. */
  canceledContractIds?: string[]
}

export interface MajorCreationDecision {
  league: MoneylineLeague
  eventId: string | null
  question: string | null
  status: 'created' | 'dry-run' | 'skipped' | 'error'
  reason: string | null
  contractId?: string
  answerLabels?: string[]
  confirmation?: MajorCreationConfirmation
  line?: SportsOpeningLine
  ante?: number
  /** Scheduled start (ms), once the game has a confirmed kickoff. */
  startTime?: number
}

export interface MajorCreationResult {
  created: number
  wouldCreate: number
  skipped: number
  errors: number
  log: MajorCreationDecision[]
}
