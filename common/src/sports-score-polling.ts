import { groupBy, sortBy, sum, uniq } from 'lodash'
import { BDL_LEAGUE_KEYS, BdlLeagueKey, isBdlLeagueKey } from './bdl/leagues'
import { ENV } from './envs/constants'
import {
  BDL_ADDITIONAL_SPORTS,
  SPORT_LEAGUE_LABEL,
  SportId,
} from './sports-calendar'
import { FINALS_FROM_MINUTES } from './sports-finals-timing'

// ─── How often the resolver asks for scores ───────────────────────────────────
//
// Two reasons to call /scores for a sport, set separately on /admin/sports:
// live scores while its games are on (per sport, with a per-game override for
// a big game), and finals once a game is due to end, so a game still resolves
// promptly with live scores off. One call covers every game of a sport key,
// so the fastest reason wins and the cost is per sport, not per game.
//
// The Odds API refreshes scores about every 30 seconds, so faster polling
// costs more and shows nothing new.

/** Live score speeds the panel offers, in seconds. 0 is off. */
export const LIVE_INTERVALS = [0, 300, 120, 60, 30] as const
/**
 * BALLDONTLIE live score speeds, in seconds, in the order the panel lists
 * them; 0 is off. BDL calls cost no credits and the key allows 600 a minute,
 * so a league can go faster than with the Odds API. The scheduler ticks every
 * 10 seconds: 10 s reads on every tick, 15 s on every second one (about
 * every 20 s).
 */
export const BDL_LIVE_INTERVALS = [10, 15, 30, 60, 120, 300, 0] as const
/**
 * Auto: how often a BDL league with no setting reads live scores while one of
 * its games is on, on dev and prod alike: every tick. BALLDONTLIE refreshes
 * live scores about every 15 s, so a 10 s read shows each change within 10 s.
 */
export const BDL_AUTO_LIVE_INTERVAL = 10
/** A stored game override may belong to either provider. */
const GAME_INTERVALS: readonly number[] = uniq([
  ...LIVE_INTERVALS,
  ...BDL_LIVE_INTERVALS,
])
/** Speeds for checking whether a game that's due to end has finished. */
export const FINALS_INTERVALS = [60, 300, 600] as const

/** Off on dev; dev games still resolve from the finals checks. */
export const DEFAULT_LIVE_INTERVAL = ENV === 'PROD' ? 300 : 0
export const DEFAULT_FINALS_INTERVAL = 300
/** A game still unresolved 3 hours after close is checked at most this often. */
export const OVERDUE_FINALS_INTERVAL = 30 * 60

export { FINALS_FROM_MINUTES }

/** The admin settings, from the sports_score_polling table. */
export interface ScorePollingSettings {
  /** Opt-in adaptive cadence for sports and games without explicit settings. */
  adaptive?: boolean
  /** Live interval per sport, in seconds; missing means the default. */
  sports: Partial<Record<SportId, number>>
  /**
   * Live interval per BDL league, independent of the legacy sport setting.
   * A league with no row runs at Auto (BDL_AUTO_LIVE_INTERVAL); 0 is off.
   */
  leagues?: Partial<Record<BdlLeagueKey, number>>
  /** Live interval per game market, overriding its sport or league. */
  games: Record<string, number>
  finals: number
}

/** Row keys in sports_score_polling. */
export const pollingTarget = {
  league: (key: BdlLeagueKey) => `league:${key}`,
  sport: (sport: SportId) => `sport:${sport}`,
  game: (contractId: string) => `game:${contractId}`,
  finals: 'finals',
  adaptive: 'adaptive',
}

// These are the existing Odds API polling settings. New BDL leagues have their own targets.
const SPORT_IDS = (Object.keys(SPORT_LEAGUE_LABEL) as SportId[]).filter(
  (id) => !Object.prototype.hasOwnProperty.call(BDL_ADDITIONAL_SPORTS, id)
)

/**
 * Why a setting can't be saved, or undefined when it can. A BDL league takes
 * the BDL speeds. A game override takes the BDL speeds for a BDL game
 * (`bdlGame: true`), the Odds API speeds for any other game (`false`), and
 * either when the caller can't tell (a stored row).
 */
export function pollingSettingError(
  target: string,
  intervalSeconds: number | null,
  { bdlGame }: { bdlGame?: boolean } = {}
): string | undefined {
  if (target === pollingTarget.adaptive)
    return intervalSeconds === null ||
      intervalSeconds === 0 ||
      intervalSeconds === 1
      ? undefined
      : 'Adaptive polling must be off (0) or on (1)'
  const [kind, id, ...extra] = target.split(':')
  if (extra.length) return `Unknown setting ${target}`
  if (target === pollingTarget.finals) {
    if (intervalSeconds === null) return undefined
    return (FINALS_INTERVALS as readonly number[]).includes(intervalSeconds)
      ? undefined
      : `Finals checks run every ${FINALS_INTERVALS.join(', ')} seconds`
  }
  if (kind === 'league' && !isBdlLeagueKey(id ?? ''))
    return `Unknown BDL league ${id}`
  if (kind === 'sport' && !SPORT_IDS.includes(id as SportId))
    return `Unknown sport ${id}`
  if (kind === 'game' && !/^[A-Za-z0-9]{1,40}$/.test(id ?? ''))
    return `Bad market id ${id}`
  if (kind !== 'sport' && kind !== 'game' && kind !== 'league')
    return `Unknown setting ${target}`
  if (intervalSeconds === null) return undefined
  const bdl = kind === 'league' || (kind === 'game' && bdlGame === true)
  const allowed: readonly number[] = bdl
    ? BDL_LIVE_INTERVALS
    : kind === 'game' && bdlGame === undefined
    ? GAME_INTERVALS
    : LIVE_INTERVALS
  if (allowed.includes(intervalSeconds)) return undefined
  const speeds = sortBy(allowed.filter((i) => i > 0)).join(', ')
  return `${
    bdl ? 'BDL live scores' : 'Live scores'
  } run every ${speeds} seconds, or 0 for off`
}

export function parsePollingRows(
  rows: { target: string; intervalSeconds: number }[]
): ScorePollingSettings {
  const settings: ScorePollingSettings = {
    sports: {},
    games: {},
    finals: DEFAULT_FINALS_INTERVAL,
  }
  for (const { target, intervalSeconds } of rows) {
    if (pollingSettingError(target, intervalSeconds)) continue
    const [kind, id] = target.split(':')
    if (target === pollingTarget.adaptive)
      settings.adaptive = intervalSeconds === 1
    else if (target === pollingTarget.finals) settings.finals = intervalSeconds
    else if (kind === 'league' && isBdlLeagueKey(id))
      (settings.leagues ??= {})[id] = intervalSeconds
    else if (kind === 'sport') settings.sports[id as SportId] = intervalSeconds
    else if (kind === 'game') settings.games[id] = intervalSeconds
  }
  return settings
}

/**
 * What the resolver falls back to when the admin's settings can't be read:
 * live scores off for every sport and BDL league, and finals at the default.
 * Nothing an admin switched off runs, and games still resolve.
 */
export function finalsOnlySettings(): ScorePollingSettings {
  return {
    sports: Object.fromEntries(SPORT_IDS.map((id) => [id, 0])) as Partial<
      Record<SportId, number>
    >,
    leagues: Object.fromEntries(
      BDL_LEAGUE_KEYS.map((key) => [key, 0])
    ) as Partial<Record<BdlLeagueKey, number>>,
    games: {},
    finals: DEFAULT_FINALS_INTERVAL,
  }
}

/**
 * BDL score jobs and the operator panel share the precedence: the game's
 * override, then its league's setting, then Auto. An explicit 0 is off.
 */
export function bdlLiveInterval(
  league: BdlLeagueKey,
  contractId: string | null,
  settings: ScorePollingSettings
) {
  const override =
    contractId &&
    Object.prototype.hasOwnProperty.call(settings.games, contractId)
      ? settings.games[contractId]
      : undefined
  return override ?? settings.leagues?.[league] ?? BDL_AUTO_LIVE_INTERVAL
}

/** The sport behind a market's `sportsLeague` label. */
export const sportForLeague = (league: string | undefined) =>
  SPORT_IDS.find((id) => SPORT_LEAGUE_LABEL[id] === league)

export interface PollingGame {
  contractId: string
  /** Count a provider event only once if it has multiple markets. */
  eventId?: string
  /** The Odds API sport key; one /scores call per key. */
  sportKey: string
  sport: SportId | undefined
  startTime: number
  closeTime: number | undefined
  /**
   * Absent from the last response (the provider only lists a completed game
   * when asked for finished ones, so it has probably ended, however early),
   * or completed but not resolvable yet. No live polls for it; its sport's
   * finals checks keep asking for finished games.
   */
  missing?: boolean
}

/** A game's live score interval in seconds; 0 is off. */
export function liveInterval(
  game: Pick<PollingGame, 'contractId' | 'sport'>,
  settings: ScorePollingSettings
): number {
  return (
    settings.games[game.contractId] ??
    (game.sport ? settings.sports[game.sport] : undefined) ??
    DEFAULT_LIVE_INTERVAL
  )
}

/** The same request covers every active game on one provider key. */
export function adaptiveLiveInterval(activeGames: number): number {
  if (!Number.isFinite(activeGames) || activeGames < 1) return 0
  return activeGames >= 4 ? 30 : activeGames >= 2 ? 60 : 120
}

/** Whether a game is due to have ended, so finals checks apply. */
export function finalsDue(
  game: Pick<PollingGame, 'sport' | 'startTime'>,
  now: number
): boolean {
  const minutes = game.sport
    ? FINALS_FROM_MINUTES[game.sport]
    : FINALS_FROM_MINUTES.soccer
  return minutes !== null && now >= game.startTime + minutes * 60_000
}

/** Finals-only cadence is independent of live polling, including its overdue backoff. */
export function finalsPollInterval(
  game: Pick<PollingGame, 'sport' | 'startTime' | 'closeTime' | 'missing'>,
  now: number,
  interval: number
) {
  if (!game.missing && !finalsDue(game, now)) return 0
  return game.closeTime !== undefined &&
    now - game.closeTime > 3 * 60 * 60 * 1000
    ? Math.max(interval, OVERDUE_FINALS_INTERVAL)
    : interval
}
// A tick that lands a moment early still counts as due.
const SLACK_MS = 5_000

/**
 * The sport keys to call /scores for on this tick. Two reasons to call, each
 * on its own clock:
 * - Live scores, for a game whose market is still open and that's still in
 *   the feed, at its live interval since the key's last call of any kind.
 * - Finals, for a game that's due to end or has gone missing from a
 *   live-only response, at the finals interval (at most every half hour once
 *   it's 3 hours overdue) since the key's last call that asked for finished
 *   games (`lastFinished`).
 * `withFinished` asks for completed games too, which costs 2 credits instead
 * of 1, so it's only set when a finals check is due: a game waiting on its
 * final doesn't double the cost of every live poll beside it. A key whose
 * calls keep failing waits twice as long per failure in a row, up to half an
 * hour, so a provider outage or an exhausted quota isn't called every
 * interval.
 */
export function scorePollPlan(
  games: PollingGame[],
  settings: ScorePollingSettings,
  lastPolled: Record<string, number>,
  now: number,
  failures: Record<string, number> = {},
  lastFinished: Record<string, number> = {}
): { sportKey: string; withFinished: boolean }[] {
  const plan: { sportKey: string; withFinished: boolean }[] = []
  for (const [sportKey, keyGames] of Object.entries(
    groupBy(games, (g) => g.sportKey)
  )) {
    const active = keyGames.filter(
      (game) =>
        Number.isFinite(game.startTime) &&
        game.startTime <= now &&
        (game.closeTime === undefined || now < game.closeTime) &&
        !game.missing &&
        liveInterval(game, settings) > 0
    )
    const activeCount = new Set(active.map((g) => g.eventId ?? g.contractId))
      .size
    const liveIntervals: number[] = []
    const finalsIntervals: number[] = []
    for (const game of keyGames) {
      if (!Number.isFinite(game.startTime) || game.startTime > now) continue
      const explicit =
        settings.games[game.contractId] !== undefined ||
        (game.sport !== undefined && settings.sports[game.sport] !== undefined)
      const live =
        settings.adaptive && !explicit
          ? adaptiveLiveInterval(activeCount)
          : liveInterval(game, settings)
      // A closed market isn't traded and a missing game isn't in the feed:
      // live scores for either would only cost credits.
      const open = game.closeTime === undefined || now < game.closeTime
      if (live > 0 && open && !game.missing) liveIntervals.push(live)
      const finals = finalsPollInterval(game, now, settings.finals)
      if (finals) finalsIntervals.push(finals)
    }
    const fails = failures[sportKey] ?? 0
    // After a failed call, nothing goes out on either clock until the
    // backed-off wait since the last attempt has passed: a finals check
    // coming due mustn't slip through a live-poll cooldown, or the other
    // way round. lastPolled records every attempt, failed ones included.
    const intervals = [...liveIntervals, ...finalsIntervals]
    if (fails > 0 && intervals.length > 0) {
      const cooldown = backedOff(Math.min(...intervals), fails) * 1000
      if (now - (lastPolled[sportKey] ?? -Infinity) + SLACK_MS < cooldown)
        continue
    }
    const due = (intervals: number[], last: number | undefined) => {
      if (intervals.length === 0) return false
      const wait = backedOff(Math.min(...intervals), fails) * 1000
      return now - (last ?? -Infinity) + SLACK_MS >= wait
    }
    const finals = due(finalsIntervals, lastFinished[sportKey])
    // A call with finished games lists the live ones too, so it counts as
    // a live poll: lastPolled covers both kinds.
    const live = due(liveIntervals, lastPolled[sportKey])
    if (finals || live) plan.push({ sportKey, withFinished: finals })
  }
  return plan
}

/**
 * How long to wait after `failures` failed calls in a row: the interval,
 * doubled per failure, up to half an hour (or the interval, if longer).
 */
export function backedOff(intervalSeconds: number, failures: number): number {
  const cap = Math.max(intervalSeconds, OVERDUE_FINALS_INTERVAL)
  return Math.min(intervalSeconds * 2 ** Math.max(0, failures), cap)
}

// ─── The panel on /admin/sports ───────────────────────────────────────────────

/** The Odds API's credits, from the headers of the calls we've recorded. */
export interface OddsApiUsageSummary {
  /** From the most recent call; null before any call is recorded. */
  used: number | null
  remaining: number | null
  asOf: number | null
  /** Credits per UTC day, oldest first, over the last 14 days. */
  byDay: { day: string; credits: number }[]
  /** Calls and credits per sport key over the last 7 days. */
  bySport: { sportKey: string; calls: number; credits: number }[]
}

const DAY_MS = 24 * 60 * 60 * 1000
const utcDay = (day: string) => Date.parse(`${day}T00:00:00Z`)

/**
 * What the last week cost per day, for how long the credits will last: the
 * full UTC days before today, back to the first recorded call or seven
 * days, whichever is nearer, so a quiet day in a week of history counts as
 * a day of nothing but a history that began two days ago is averaged over
 * two. Today is a partial day, so it's reported on its own, not averaged.
 */
export function creditsPerDay(
  byDay: { day: string; credits: number }[],
  now: number
): { perDay: number; days: number; today: number } {
  const today = Math.floor(now / DAY_MS) * DAY_MS
  const credits = (rows: { credits: number }[]) =>
    sum(rows.map((d) => d.credits))
  const todayCredits = credits(byDay.filter((d) => utcDay(d.day) === today))
  const before = byDay.filter((d) => utcDay(d.day) < today)
  if (before.length === 0) return { perDay: 0, days: 0, today: todayCredits }
  const from = Math.max(
    today - 7 * DAY_MS,
    Math.min(...before.map((d) => utcDay(d.day)))
  )
  const days = Math.max(1, Math.round((today - from) / DAY_MS))
  return {
    perDay: credits(before.filter((d) => utcDay(d.day) >= from)) / days,
    days,
    today: todayCredits,
  }
}

export interface ScorePollingPanel {
  /** Absent on servers predating BDL league controls. */
  leagues?: {
    leagueKey: BdlLeagueKey
    /** What the league runs at: its own setting, or Auto with no row. */
    intervalSeconds: number
    /** No row: the league runs at Auto. */
    isDefault: boolean
  }[]
  adaptive?: boolean
  sports: {
    sport: SportId
    intervalSeconds: number
    isDefault: boolean
  }[]
  finals: { intervalSeconds: number; isDefault: boolean }
  /** Games on now or starting in the next 12 hours. */
  games: {
    contractId: string
    question: string
    slug: string
    sport: SportId | undefined
    leagueKey?: BdlLeagueKey
    startTime: number
    /** This game's own setting, or null when it follows its sport. */
    overrideSeconds: number | null
  }[]
  usage: OddsApiUsageSummary
}
