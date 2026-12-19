import {
  MONEYLINE_LEAGUES,
  isMajorLeague,
  type MoneylineLeague,
} from 'common/bdl/major-leagues'
import {
  BDL_LIVE_NO_RESULT_NA_MS,
  BDL_NO_RESULT_NA_MS,
} from 'common/bdl/constants'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import { fetchFundedTeamGame } from './funded-team-game'
import { SPORTS_CALENDAR } from 'common/sports-calendar'
import { groupBy } from 'lodash'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { MULTI_CPMM_MECHANISMS_SQL } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { parseBdlEventId } from 'common/sports-ids'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import {
  bdlLiveInterval,
  finalsPollInterval,
  OVERDUE_FINALS_INTERVAL,
  pollingTarget,
} from 'common/sports-score-polling'
import { createBdlClient } from '../balldontlie-client'
import { publishSportsLiveScore } from '../publish-sports-live-score'
import type { SupabaseDirectClient } from '../supabase/init'
import { getScorePollingSettings } from '../supabase/sports-score-polling'
import { updateSportsScore } from '../update-sports-score'
import { isProd, log } from '../utils'
import { createFailureTracker, isProviderAuthFailure } from '../ops-alerts'
import { fetchMajorGames, fetchMajorGameById, MajorGame } from './major-games'
import {
  NBA_CORRECTION_WINDOW_MS,
  nbaFirstResolution,
  recordNbaResultCheck,
} from './nba-result-watch'

const majorMoneyline = {
  sportsProvider: 'bdl',
  sportsMarketType: 'moneyline',
  sportsStartKnown: true,
} as const
const easternDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
})
// The job ticks every 10 seconds and a tick can start a moment late, which
// would push a 10 s setting to every other tick. A live read counts as due
// this much early: 10 s reads on every tick, 15 s on every second tick (20 s),
// 30 s on every third. Under 5 s, so 15 s never collapses to every tick.
// Finals checks and the paid-game correction reads keep exact intervals.
const LIVE_DUE_SLACK_MS = 2_000
// A provider read (a slate's scores, a game's detail) that keeps failing
// emails on the third failure in a row; the poll retries it meanwhile. A
// refused key or plan (401, 403) emails at once: no retry fixes it.
const readFailures = createFailureTracker({
  label: '[sports-bdl-major] read',
  afterFailures: 3,
})
type Market = {
  id: string
  event: string
  competition: string
  league: MoneylineLeague
  homeName: string
  awayName: string
  phase: string | null
  paid: boolean
  firstPaidAt: number | null
  fundedAnswers: string[]
  entrants: (number | null)[]
  start: string
  closeMs: number
  home: string
  away: string
}

async function nbaPolling(pg: SupabaseDirectClient, markets: Market[]) {
  const settings = await getScorePollingSettings(pg, [
    pollingTarget.finals,
    ...new Set(markets.map((m) => pollingTarget.league(m.league))),
    ...markets.map((m) => pollingTarget.game(m.id)),
  ])
  return (market: Market) => {
    const start = parseSportsKickoffMs(market.start)
    const scope = SPORTS_CALENDAR.find(
      (p) =>
        p.bdlLeagueKey === market.league &&
        p.competitionId === market.competition &&
        (!market.phase || p.phase === market.phase)
    )
    if (!scope?.autoResolve || scope.locked) return { live: 0, finals: 0 }
    if (market.paid) {
      const remaining =
        market.firstPaidAt! + NBA_CORRECTION_WINDOW_MS - Date.now()
      // Take shorter intervals near expiry so an earlier poll cannot consume
      // the remainder of the window. The scheduler already limits tick rate.
      return {
        live: 0,
        finals: Math.max(
          1,
          Math.min(OVERDUE_FINALS_INTERVAL, remaining / 2000)
        ),
      }
    }
    if (Date.now() < start) return { live: 0, finals: OVERDUE_FINALS_INTERVAL }
    const now = Date.now()
    const closeTime = market.closeMs
    const live =
      now < closeTime ? bdlLiveInterval(market.league, market.id, settings) : 0
    const finals = finalsPollInterval(
      {
        sport: BDL_LEAGUES[market.league].sportId,
        startTime: start,
        closeTime,
      },
      now,
      settings.finals
    )
    return { live, finals }
  }
}

export function majorScorePatch(
  market: Pick<Market, 'home' | 'away' | 'league'>,
  game: MajorGame | undefined,
  receivedAt: number
) {
  if (!game?.eligible) return null
  const cancelled = game.status === 'canceled' || game.status === 'abandoned'
  if (
    !cancelled &&
    (!game.startTime ||
      Date.parse(game.startTime) > receivedAt ||
      (game.status !== 'in_progress' && game.status !== 'final') ||
      game.homeScore === null ||
      game.awayScore === null ||
      (game.status === 'final' &&
        game.homeScore === game.awayScore &&
        !BDL_LEAGUES[market.league].threeWay &&
        !(market.league === 'nfl' && game.postseason === false)))
  )
    return null
  const same =
    market.home === String(game.home.id) && market.away === String(game.away.id)
  const swapped =
    market.home === String(game.away.id) && market.away === String(game.home.id)
  if (!same && !swapped) return null
  return {
    sportsHomeScore: cancelled ? null : same ? game.homeScore : game.awayScore,
    sportsAwayScore: cancelled ? null : same ? game.awayScore : game.homeScore,
    sportsLiveStatus: cancelled
      ? 'CANCELLED'
      : game.status === 'final'
      ? 'FINISHED'
      : 'IN_PLAY',
    sportsLiveMinute: null,
    sportsLiveUpdatedTime: receivedAt,
    sportsScoreUpdatedTime: null,
  }
}

/**
 * A funded game that still has no usable final a day after its scheduled
 * start: postponed without a new date, reissued under another provider ID,
 * stuck in progress, or a final with missing or impossible scores. It resolves
 * N/A instead of waiting on a person. A dated reschedule moves the start first,
 * so it keeps following the rescheduled game. A real final that arrives inside
 * the 72-hour correction window re-resolves the market to the winner.
 */
export function unplayedGamePatch(
  market: Pick<Market, 'home' | 'away' | 'start'>,
  game: MajorGame,
  receivedAt: number
) {
  if (!game.eligible) return null
  let start = parseSportsKickoffMs(game.startTime ?? market.start)
  // A reschedule can publish the new date before its time. Wait from the end
  // of that day (generous for any US time zone) rather than the old start.
  if (!game.startTime && game.slateDate) {
    const dayEnd = Date.parse(game.slateDate + 'T00:00:00Z') + 32 * 3600_000
    if (Number.isFinite(dayEnd)) start = Math.max(start, dayEnd)
  }
  const wait =
    game.status === 'in_progress'
      ? BDL_LIVE_NO_RESULT_NA_MS
      : BDL_NO_RESULT_NA_MS
  if (!Number.isFinite(start) || receivedAt - start < wait) return null
  const ids = [String(game.home.id), String(game.away.id)]
  if (!ids.includes(market.home) || !ids.includes(market.away)) return null
  if (market.home === market.away) return null
  return {
    sportsHomeScore: null,
    sportsAwayScore: null,
    sportsLiveStatus: 'CANCELLED' as const,
    sportsLiveMinute: null,
    sportsLiveUpdatedTime: receivedAt,
    sportsScoreUpdatedTime: null,
  }
}

export type MajorPollAttempts = Map<string, { live?: number; finals?: number }>

/** Share US-major slates; read college and domestic club finals by the funded game identity. */
export async function pollMajorScores(
  pg: SupabaseDirectClient,
  lastAttempts: MajorPollAttempts,
  signal?: AbortSignal,
  leagues: readonly MoneylineLeague[] = MONEYLINE_LEAGUES
) {
  const active = () => !signal?.aborted && isSportsBdlEnabled()
  if (
    !active() ||
    !(process.env.BALLDONTLIE_API_KEY || process.env.BDL_FIXTURE_DIR)
  )
    return
  const now = Date.now()
  const markets = await pg.manyOrNone<Market>(
    `select c.id, data->>'sportsEventId' as event, first_paid.value is not null as paid,
            (first_paid.value #>> '{}')::double precision as "firstPaidAt",
            data->'sportsFundedAnswerIds' as "fundedAnswers", data->'sportsEntrantIds' as entrants,
            data->>'sportsLeagueKey' as league, data->>'sportsCompetitionPhase' as phase,
            data->>'sportsCompetitionId' as competition, data->>'sportsStartTimestamp' as start,
            data->>'sportsHomeTeamId' as home, data->>'sportsAwayTeamId' as away,
            data->>'sportsHomeTeam' as "homeName", data->>'sportsAwayTeam' as "awayName",
            (extract(epoch from close_time)*1000)::double precision as "closeMs"
       from contracts c
       cross join lateral (select case when c.data ? 'sportsFinalObservation' then
         ${nbaFirstResolution} end as value) first_paid
      where creator_id = any($1) and data @> $2::jsonb and data->>'sportsLeagueKey'=any($5::text[]) and token = 'MANA'
        and visibility = 'public' and deleted is not true
        and coalesce(data->'sportsFixture', 'false'::jsonb) = 'false'::jsonb
        and mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
        and jsonb_typeof(data->'sportsFundedAnswerIds')='array'
        and jsonb_typeof(data->'sportsEntrantIds')='array'
        and ((resolution is null and first_paid.value is null and not data ? 'sportsPendingCorrection' and data->>'isResolved' is distinct from 'true'
              and coalesce(data->>'sportsLiveStatus','') not in ('FINISHED','CANCELLED'))
          or (((resolution is not null and data->'isResolved'='true'::jsonb and
                  data->'resolutionTime' >= to_jsonb($3::bigint - $4::bigint))
               or resolution is null)
              and data ? 'sportsFinalObservation'
              and first_paid.value between to_jsonb($3::bigint - $4::bigint) and to_jsonb($3::bigint)))`,
    [
      MANIFOLD_SPORTS_USER_IDS,
      JSON.stringify(majorMoneyline),
      now,
      NBA_CORRECTION_WINDOW_MS,
      leagues,
    ]
  )
  if (!active()) return
  const currentIds = new Set(markets.map((m) => m.id))
  for (const id of lastAttempts.keys())
    if (!currentIds.has(id)) lastAttempts.delete(id)
  if (!markets.length) return
  const interval = await nbaPolling(pg, markets)
  if (!active()) return
  // A pending permission read inside the shared limiter must also release its
  // place when this run expires, even if its database connection stays stuck.
  const abandoned = new Promise<null>((resolve) => {
    signal?.addEventListener('abort', () => resolve(null), { once: true })
  })
  const eligible = markets.flatMap((market) => {
    const parsed = parseBdlEventId(market.event)
    const threeWay = BDL_LEAGUES[market.league].threeWay
    const answerCount = threeWay ? 3 : 2
    const start = parseSportsKickoffMs(market.start)
    if (
      !parsed ||
      parsed.league !== market.league ||
      'entrantIds' in parsed ||
      parsed.suffix ||
      !Number.isFinite(start) ||
      !/^[1-9]\d*$/.test(market.home) ||
      !/^[1-9]\d*$/.test(market.away) ||
      market.home === market.away ||
      market.fundedAnswers.length !== answerCount ||
      market.fundedAnswers.some((id) => typeof id !== 'string' || !id) ||
      new Set(market.fundedAnswers).size !== answerCount ||
      market.entrants.length !== answerCount ||
      (threeWay && market.entrants[2] !== null) ||
      !market.entrants.includes(Number(market.home)) ||
      !market.entrants.includes(Number(market.away))
    )
      return []
    const { live, finals } = interval(market)
    const last = lastAttempts.get(market.id)
    const liveDue =
      live > 0 &&
      now - (last?.live ?? -Infinity) + LIVE_DUE_SLACK_MS >= live * 1000
    const finalsDue =
      finals > 0 && now - (last?.finals ?? -Infinity) >= finals * 1000
    if (!live && !finals) return []
    const due = liveDue || finalsDue
    return [
      {
        ...market,
        gameId: parsed.id,
        // Paid games always use the canonical game record, never a sibling's slate.
        slate:
          market.paid || !isMajorLeague(market.league)
            ? 'game:' + parsed.id
            : easternDay.format(start),
        liveDue,
        finalsDue,
        // A requesting market must keep its original due lane. A sibling may
        // reuse a final only under a lane enabled before the request began.
        allowLive: due ? liveDue : live > 0,
        allowFinals: due ? finalsDue : finals > 0,
      },
    ]
  })
  const enabled = async (candidates: typeof eligible, liveOnly = false) => {
    if (!active()) return false
    const polling = await Promise.race([nbaPolling(pg, candidates), abandoned])
    return (
      active() &&
      !!polling &&
      candidates.some((m) => {
        const { live, finals } = polling(m)
        return (
          (m.allowLive && live > 0) ||
          (!liveOnly && m.allowFinals && finals > 0)
        )
      })
    )
  }
  const broadcasts: {
    market: (typeof eligible)[number]
    patch: NonNullable<ReturnType<typeof majorScorePatch>>
  }[] = []
  for (const slate of Object.values(
    groupBy(eligible, (m) =>
      isMajorLeague(m.league)
        ? m.league + ':' + m.slate
        : JSON.stringify([m.league, m.gameId, m.competition, m.home, m.away])
    )
  )) {
    if (!active()) return
    const { league, slate: day } = slate[0]
    const due = slate.filter((m) => m.liveDue || m.finalsDue)
    if (!due.length) continue
    const client = createBdlClient({
      role: isProd() ? 'scheduler' : 'dev',
      key: process.env.BALLDONTLIE_API_KEY,
      enabledLeagues: new Set([league]),
      isLeagueEnabled: () => enabled(due),
    })
    for (const market of due) {
      const last = lastAttempts.get(market.id) ?? {}
      if (market.liveDue) last.live = now
      if (market.finalsDue) last.finals = now
      lastAttempts.set(market.id, last)
    }
    const ids = new Set(due.map((m) => m.gameId))
    const readStartedAt = Date.now()
    let games: MajorGame[] = []
    if (isMajorLeague(league) && !due[0].paid) {
      const readKey = `scores ${league} ${day}`
      try {
        games = await fetchMajorGames(client, league, day, day, ids)
        readFailures.succeed(readKey)
      } catch (error) {
        readFailures.fail(
          readKey,
          '[sports-bdl-major] score read failed for ' + day + ': ' + error,
          { escalate: isProviderAuthFailure(error) }
        )
        continue
      }
    }
    const slateReceivedAt = Date.now()
    const byId = new Map(
      games.map((game) => [game.id, { game, receivedAt: slateReceivedAt }])
    )
    const candidates = due[0].paid ? due : slate
    const missing = new Set(
      due
        .filter(
          (m) =>
            (m.finalsDue || (!isMajorLeague(league) && m.liveDue)) &&
            !byId.has(m.gameId)
        )
        .map((m) => m.gameId)
    )
    // Close a verified slate final before an unrelated postponed game waits
    // on its detail endpoint. A missing row alone never certifies a result.
    const ordered = [
      ...candidates.filter((m) => byId.has(m.gameId)),
      ...candidates.filter((m) => !byId.has(m.gameId)),
    ]
    for (const market of ordered) {
      if (!active()) return
      if (missing.delete(market.gameId)) {
        // By league too: two leagues' games can share an id.
        const detailKey = `detail ${league} ${market.gameId}`
        try {
          const canonical = isMajorLeague(league)
            ? await fetchMajorGameById(client, league, market.gameId)
            : await fetchFundedTeamGame(client, league, {
                id: market.gameId,
                competitionId: market.competition,
                home: { id: Number(market.home), name: market.homeName },
                away: { id: Number(market.away), name: market.awayName },
              })
          readFailures.succeed(detailKey)
          if (canonical)
            byId.set(market.gameId, { game: canonical, receivedAt: Date.now() })
        } catch (error) {
          readFailures.fail(
            detailKey,
            '[sports-bdl-major] detail read failed for ' +
              league +
              ' ' +
              market.gameId +
              ': ' +
              error,
            { escalate: isProviderAuthFailure(error) }
          )
        }
      }
      const found = byId.get(market.gameId)
      if (!active() || !found) continue
      const { game, receivedAt } = found
      if (!game.eligible) continue
      const same = market.home === String(game.home.id)
      const teams = {
        sportsHomeTeam: isMajorLeague(league)
          ? same
            ? game.home.name
            : game.away.name
          : market.homeName,
        sportsAwayTeam: isMajorLeague(league)
          ? same
            ? game.away.name
            : game.home.name
          : market.awayName,
      }
      const identity = {
        ...majorMoneyline,
        sportsLeagueKey: league,
        ...(market.phase ? { sportsCompetitionPhase: market.phase } : {}),
        sportsEventId: market.event,
        sportsCompetitionId: market.competition,
        sportsStartTimestamp: market.start,
        sportsHomeTeamId: market.home,
        sportsAwayTeamId: market.away,
      }
      if (!same && market.home !== String(game.away.id)) continue
      if (market.away !== String(same ? game.away.id : game.home.id)) continue
      try {
        const funding = {
          sportsFundedAnswerIds: market.fundedAnswers,
          sportsEntrantIds: market.entrants,
        }
        // A confirmed reschedule changes the fixture display. Only resolution
        // can change an already funded market's trading cutoff in this job.
        const nextStart = parseSportsKickoffMs(game.startTime ?? undefined)
        if (
          !market.paid &&
          ['scheduled', 'postponed'].includes(game.status) &&
          Number.isFinite(nextStart) &&
          nextStart !== parseSportsKickoffMs(market.start)
        ) {
          if ((await enabled([market])) && active()) {
            await updateSportsScore(
              pg,
              market.id,
              {
                sportsStartTimestamp: game.startTime,
                sportsLiveStatus:
                  game.status === 'postponed' ? 'POSTPONED' : 'SCHEDULED',
                sportsLiveUpdatedTime: receivedAt,
              },
              { identity: { ...identity, ...teams, ...funding }, readStartedAt }
            )
          }
          continue
        }
        const scored = majorScorePatch(market, game, receivedAt)
        // An unpaid game with no final, or one stuck in progress, past its wait.
        const patch =
          !market.paid && (!scored || scored.sportsLiveStatus === 'IN_PLAY')
            ? unplayedGamePatch(market, game, receivedAt) ?? scored
            : scored
        if (!patch) continue
        const final = patch.sportsLiveStatus !== 'IN_PLAY'
        if (!final && !market.liveDue) continue
        // An in-flight live-only read cannot acquire a new finals permission
        // after an operator disables live updates. The next due final can retry.
        const permitted = () => enabled([market], !final)
        if (!(await permitted()) || !active()) continue
        if (market.paid) {
          await recordNbaResultCheck(
            pg,
            market.id,
            { ...identity, ...teams },
            patch,
            readStartedAt,
            funding,
            market.firstPaidAt!
          )
          continue
        }
        // A historical FINISHED badge alone is insufficient evidence for payout.
        const observedStart = game.startTime ?? market.start
        const stored = final
          ? {
              ...patch,
              sportsStartTimestamp: observedStart,
              sportsFinalObservation: {
                ...identity,
                sportsStartTimestamp: observedStart,
                ...teams,
                ...patch,
              },
            }
          : patch
        const written = await updateSportsScore(pg, market.id, stored, {
          identity: { ...identity, ...funding, ...(final ? teams : {}) },
          readStartedAt,
          closeOnFinal: final ? { closeTime: market.closeMs } : undefined,
        })
        if (written) broadcasts.push({ market, patch })
      } catch (error) {
        log.error(
          `[sports-bdl-major] score update failed for ${market.id}: ${error}`
        )
      }
    }
  }
  // Commit every verified cutoff before waiting on external score delivery.
  for (const { market, patch } of broadcasts) {
    if (!active()) return
    try {
      if (
        (await enabled([market], patch.sportsLiveStatus === 'IN_PLAY')) &&
        active()
      )
        await publishSportsLiveScore(market.id, patch)
    } catch (error) {
      log.error(
        '[sports-bdl-major] score broadcast failed for ' +
          market.id +
          ': ' +
          error
      )
    }
  }
}

export type NbaPollAttempts = MajorPollAttempts
export const nbaScorePatch = (
  market: Pick<Market, 'home' | 'away'>,
  game: MajorGame | undefined,
  receivedAt: number
) => majorScorePatch({ ...market, league: 'nba' }, game, receivedAt)
export const pollNbaScores = (
  pg: SupabaseDirectClient,
  attempts: MajorPollAttempts,
  signal?: AbortSignal
) => pollMajorScores(pg, attempts, signal, ['nba'])
