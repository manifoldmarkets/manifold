import type { BdlLeagueKey } from 'common/bdl/leagues'
import {
  BDL_DEFAULT_STARTING_LIQUIDITY,
  BDL_MIN_CREATION_LEAD_MS,
  BDL_REISSUED_EVENT_MATCH_WINDOW_MS,
} from 'common/bdl/constants'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import {
  MONEYLINE_LEAGUES,
  MAX_CREATION_GAME_KEYS,
  MajorCreationConfirmation,
  MoneylineLeague,
  MajorCreationDecision,
  MajorCreationResult,
} from 'common/bdl/major-leagues'
import {
  reportMissingPolymarketTeams,
  selectOpeningLine,
} from 'common/bdl/opening-line'
import {
  autoCreates,
  calendarEntriesOverlapping,
  calendarPhaseKey,
  CompetitionSwitches,
  getSportsCalendar,
  SPORT_LEAGUE_LABEL,
  SportsCalendarEntry,
} from 'common/sports-calendar'
import { bdlEventId } from 'common/sports-ids'
import {
  chooseSportsGameAnte,
  SportsOpeningLine,
} from 'common/sports-kickoff-interface'
import { manifoldSportsUserId } from 'common/sports'
import { teamCode } from 'common/sports-team-codes'
import { gameAnswerColors } from 'common/sports-team-colors'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { groupBy, isEqual } from 'lodash'
import { bdlClock, BdlClock, createBdlClient } from '../balldontlie-client'
import { sportsCreator } from '../odds-markets'
import { resolveSportsGameAnte } from '../sports-game-ante'
import {
  findLockedSportsMarket,
  UnidentifiedSportsMoneyline,
} from '../sports-market-dedupe'
import {
  createSportsContract,
  flushSportsGroupEmbeddings,
  SportsContractParams,
  SportsGameStartedError,
  SportsMarketAlreadyExistsError,
} from '../sports-markets'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from '../supabase/init'
import { getCreationSwitches } from '../supabase/sports-competition-switches'
import { anythingToRichText } from '../tiptap'
import { isProd, log } from '../utils'
import {
  BdlCreationBudgetError,
  inspectBdlCreationBudget,
  requireBdlCreationBudget,
} from './creation-budget'
import {
  canceledMajorContractIds,
  existingMajorGroups,
  majorCreationHold,
} from './major-creation-store'
import {
  fetchMoneylineGames,
  fetchMoneylineOdds,
  matchesMoneylinePhase,
  MoneylineGame,
} from './moneyline-feed'
import { getMajorSettings } from './major-settings'

export type MajorCreationOptions = {
  league?: MoneylineLeague
  competitionId?: string
  keys?: readonly string[]
  maxAntes?: Readonly<Record<string, number>>
  confirmations?: Readonly<Record<string, MajorCreationConfirmation>>
  operator?: true
  /**
   * Sports Admin's preview of one league, or its creation of selected games:
   * the league's BDL phases count as switched on, exactly as turning the
   * league on would make them, so it works while the league is off. It needs
   * a league, and a real run needs keys. The scheduler never sets it, so the
   * hourly job still creates nothing for a league that is off.
   */
  manual?: true
  dryRun?: boolean
  force?: boolean
  role?: 'api' | 'scheduler' | 'dev' | 'codex'
}
type Dependencies = {
  pg?: SupabaseDirectClient
  clock?: BdlClock
  client?: ReturnType<typeof createBdlClient>
}

const easternDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const titleDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  month: 'short',
  day: 'numeric',
})

function eligiblePhases(
  league: MoneylineLeague,
  from: number,
  to: number,
  switches: CompetitionSwitches,
  options: MajorCreationOptions,
  game?: MoneylineGame
) {
  const applicable = calendarEntriesOverlapping(from, to).filter(
    (phase) =>
      phase.bdlLeagueKey === league &&
      phase.provider === 'bdl' &&
      (!game || matchesMoneylinePhase(league, phase, game))
  )
  const enabled = applicable.filter(
    (phase) =>
      (!options.competitionId ||
        phase.competitionId === options.competitionId) &&
      autoCreates(phase, switches)
  )
  // A schedule window can span several phases. For a particular game, every
  // indistinguishable phase covering its kickoff must permit creation.
  return game && enabled.length !== applicable.length ? [] : enabled
}

function gameMarket(
  league: MoneylineLeague,
  game: MoneylineGame,
  start: number,
  phase: SportsCalendarEntry,
  line: SportsOpeningLine,
  groupIds: string[]
): SportsContractParams {
  const config = BDL_LEAGUES[league]
  const home = game.home.name,
    away = game.away.name
  const suffix = league === 'mlb' && game.gameNumber === 2 ? ' (Game 2)' : ''
  const threeWay = config.threeWay
  const date = threeWay
    ? new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: config.titleDateTz,
      }).format(start)
    : titleDate.format(start)
  const question = threeWay
    ? `${home} vs ${away}, ${date}`
    : `${away} at ${home}, ${date}${suffix}`
  const teams = threeWay ? [game.home, game.away] : [game.away, game.home]
  const codes = teams.map((t) => teamCode(config.sportId, t.name))
  if (threeWay) codes.push('Draw')
  const colors = gameAnswerColors(config.sportId, home, away, threeWay)
  const tie = league === 'nfl' ? ' A final tie pays 50% to each team.' : ''
  const rules = threeWay
    ? `${home} vs ${away}. Resolves to the winner after 90 minutes plus stoppage time, or Draw if level. Extra time and penalties are excluded. A postponement follows the rescheduled match. A confirmed cancellation, or no result 24 hours after the scheduled start, resolves N/A.`
    : `${away} at ${home}. Resolves to the official winner including overtime${
        league === 'nhl' ? ' and any shootout' : ''
      }.${tie} A postponement follows the rescheduled game. A confirmed cancellation, or no result 24 hours after the scheduled start, resolves N/A.`
  return {
    outcomeType: 'MULTIPLE_CHOICE',
    question,
    description: anythingToRichText({
      raw:
        rules +
        ' If the official result changes within 72 hours of resolution, this market will be re-resolved and @ManifoldSports will post a correction.',
    })!,
    liquidityTier: BDL_DEFAULT_STARTING_LIQUIDITY,
    answers: threeWay ? [home, away, 'Draw'] : [away, home],
    answerProbs: line.probs.map((p) => p * 100),
    answerShortTexts: codes.every((c): c is string => !!c) ? codes : undefined,
    answerColors: threeWay ? colors : colors && [colors[1], colors[0]],
    closeTime:
      start + (config.closeAtStart ? 0 : config.closeBufferHours! * HOUR_MS),
    sportsStartTimestamp: new Date(start).toISOString(),
    sportsEventId: bdlEventId(league, game.id),
    sportsMarketType: 'moneyline',
    sportsProvider: 'bdl',
    sportsLeagueKey: league,
    sportsCompetitionId: phase.competitionId,
    sportsCompetitionPhase: phase.phase,
    sportsLeague: SPORT_LEAGUE_LABEL[config.sportId],
    sportsHomeTeam: home,
    sportsAwayTeam: away,
    sportsHomeTeamId: String(game.home.id),
    sportsAwayTeamId: String(game.away.id),
    sportsEntrantIds: threeWay
      ? [game.home.id, game.away.id, null]
      : [game.away.id, game.home.id],
    sportsStartKnown: true,
    openingLineSource: line.source,
    openingProbs: line.probs,
    openingBookCount: line.bookCount,
    openingLineVendors: line.vendors,
    openingSampledTime: line.sampledTime,
    groupIds,
  }
}

class CreationHold extends Error {}
function hold(reason: string): never {
  throw new CreationHold(reason)
}

const assertFundingEnabled = () => {
  if (!isSportsBdlEnabled()) hold('sports creation disabled')
}

export async function runMajorCreation(
  options: MajorCreationOptions = {},
  deps: Dependencies = {}
): Promise<MajorCreationResult> {
  if (options.force && (!options.league || !options.competitionId))
    throw Error('A forced run requires a selected league and competition')
  if (options.keys && options.keys.length > MAX_CREATION_GAME_KEYS)
    throw Error('Select at most 200 games')
  if (options.manual && !options.league)
    throw Error('A manual run selects one league')
  if (options.manual && !options.dryRun && !options.keys?.length)
    throw Error('A manual run creates only selected games')
  const result: MajorCreationResult = {
    created: 0,
    wouldCreate: 0,
    skipped: 0,
    errors: 0,
    log: [],
  }
  if (!isSportsBdlEnabled()) return result
  const pg = deps.pg ?? createSupabaseDirectClient()
  const clock = deps.clock ?? bdlClock()
  const role = options.role ?? 'dev'
  const readSwitches = async (
    db: Parameters<typeof getCreationSwitches>[0]
  ): Promise<CompetitionSwitches> => {
    const current = { ...(await getCreationSwitches(db)) }
    if (options.manual)
      for (const phase of getSportsCalendar())
        if (phase.provider === 'bdl' && phase.bdlLeagueKey === options.league)
          current[calendarPhaseKey(phase)] = true
    return current
  }
  const switches = await readSwitches(pg)
  const selected = options.keys && new Set(options.keys)
  const batch = new Set<string>(),
    planned = new Map<BdlLeagueKey, number>()
  let warnedLow = false
  const creatorId = manifoldSportsUserId(isProd())
  let creator: Awaited<ReturnType<typeof sportsCreator>> | undefined
  const push = (decision: MajorCreationDecision) => {
    result.log.push(decision)
    if (decision.status === 'dry-run') result.wouldCreate++
    else if (decision.status === 'error') result.errors++
    else result[decision.status]++
  }
  const reportLeague = (
    league: MoneylineLeague,
    status: 'skipped' | 'error',
    reason: string
  ) => {
    const unreported =
      selected && options.league === league
        ? [...selected].filter(
            (id) => !result.log.some((r) => r.eventId === id)
          )
        : [null]
    for (const eventId of unreported)
      push({ league, eventId, question: null, status, reason })
  }
  const reportLow = (low: boolean) => {
    if (low && !warnedLow) {
      warnedLow = true
      log.error('[sports-bdl-create] low funding balance')
    }
  }
  try {
    for (const league of options.league
      ? [options.league]
      : MONEYLINE_LEAGUES) {
      try {
        const config = BDL_LEAGUES[league],
          began = clock.now(),
          maxLead = config.maxLeadDays * DAY_MS
        if (
          !eligiblePhases(league, began, began + maxLead, switches, options)
            .length
        ) {
          if (selected) reportLeague(league, 'skipped', 'phase disabled')
          // The league counts as on here, so it has no season in range.
          else if (options.manual)
            reportLeague(league, 'skipped', 'no season in the creation window')
          continue
        }
        const settings = await getMajorSettings(pg, league)
        if (!settings && !options.dryRun) {
          reportLeague(league, 'skipped', 'budget-unconfigured')
          continue
        }
        if (
          settings &&
          easternDay.format(began + maxLead) < settings.startsOn
        ) {
          reportLeague(league, 'skipped', 'game before starts_on')
          continue
        }
        const client =
          deps.client ??
          createBdlClient({
            role,
            clock,
            key: process.env.BALLDONTLIE_API_KEY,
            enabledLeagues: new Set([league]),
            isLeagueEnabled: async (requested) =>
              requested === league &&
              eligiblePhases(
                league,
                began,
                began + maxLead,
                await readSwitches(pg),
                options
              ).length > 0,
          })
        const games = await fetchMoneylineGames(
          client,
          league,
          easternDay.format(began - BDL_REISSUED_EVENT_MATCH_WINDOW_MS),
          easternDay.format(began + maxLead)
        )
        const seen = games.map((g) => bdlEventId(league, g.id))
        if (selected && league === options.league) {
          const present = new Set(seen)
          for (const eventId of selected) {
            if (!present.has(eventId))
              push({
                league,
                eventId,
                question: null,
                status: 'skipped',
                reason: 'selected game missing from current slate',
              })
          }
        }
        const slate = games.map((game) => ({
          game,
          eventId: bdlEventId(league, game.id),
          start: Date.parse(game.startTime ?? ''),
        }))
        const candidates = slate.filter(
          ({ game, start }) =>
            game.eligible &&
            game.status === 'scheduled' &&
            start > began + BDL_MIN_CREATION_LEAD_MS &&
            start <= began + maxLead
        )
        const odds = await fetchMoneylineOdds(
          client,
          league,
          candidates.map((x) => x.game),
          clock.now
        )
        // The diagnostic needs a whole date even on an admin-selected run.
        for (const day of Object.values(
          groupBy(candidates, (x) => x.game.slateDate)
        )) {
          reportMissingPolymarketTeams(
            league,
            day.map(({ eventId, start, game }) => ({
              eventId,
              startTimeMs: start,
              homeTeam: game.home.name,
              awayTeam: game.away.name,
            })),
            day.flatMap(({ game }) => odds.get(game.id) ?? []),
            clock.now(),
            (event, detail) => log.warn('[sports-bdl-odds] ' + event, detail)
          )
        }
        let groupIds: string[] | null | undefined
        for (const { game, start, eventId } of slate.sort(
          (a, b) => a.start - b.start || a.game.id - b.game.id
        )) {
          if (selected && !selected.has(eventId)) continue
          if (!selected && !(start > began)) continue
          const decision: MajorCreationDecision = {
            league,
            eventId,
            question: null,
            status: 'skipped',
            reason: null,
            ...(Number.isFinite(start) ? { startTime: start } : {}),
          }
          try {
            if (!game.eligible || game.status !== 'scheduled')
              hold('ineligible game or status')
            const now = clock.now()
            if (!Number.isFinite(start)) hold('unconfirmed kickoff')
            if (
              start <= now + BDL_MIN_CREATION_LEAD_MS ||
              start > now + maxLead
            )
              hold('outside creation window')
            const phases = eligiblePhases(
              league,
              start,
              start,
              switches,
              options,
              game
            )
            if (new Set(phases.map((p) => p.competitionId)).size !== 1)
              hold('no unique enabled phase')
            const phase = phases[0]
            if (settings && easternDay.format(start) < settings.startsOn)
              hold('game before starts_on')
            const target = {
              league,
              eventId,
              entrantIds: config.threeWay
                ? ([String(game.home.id), String(game.away.id)] as const)
                : ([String(game.away.id), String(game.home.id)] as const),
            }
            const rows = odds.get(game.id) ?? []
            const line = selectOpeningLine(rows, target, now)
            decision.line = line
            const params = gameMarket(league, game, start, phase, line, [])
            decision.question = params.question
            decision.answerLabels = params.answers
            if (line.source === 'none') hold('no eligible moneyline')
            decision.ante = settings?.baseAnte ?? BDL_DEFAULT_STARTING_LIQUIDITY
            if (!settings) hold('budget-unconfigured')
            groupIds ??= await existingMajorGroups(pg, settings.groupSlugs)
            if (!groupIds) hold('configured group unavailable')
            params.groupIds = groupIds
            const budget = {
              creatorId,
              leagueKey: league,
              waveLeagueKeys: settings.waveLeagueKeys,
              limits: settings.limits,
              expectedBaseAnte: settings.baseAnte,
              ante: settings.baseAnte,
            }
            const holdInput = {
              league,
              eventId,
              homeId: game.home.id,
              awayId: game.away.id,
              home: game.home.name,
              away: game.away.name,
              start,
              seenEventIds: seen,
            }
            const funding = {
              creatorId,
              competitionId: phase.competitionId,
              kickoffTime: start,
              startKnown: true,
              baseAnte: settings.baseAnte,
              line,
            }
            const allowCanceledEventId =
              options.force && selected?.has(eventId) ? eventId : undefined
            const confirmation: MajorCreationConfirmation = {
              awayId: game.away.id,
              homeId: game.home.id,
              startTime: start,
            }
            const confirmCurrent = async (
              tx: Parameters<typeof canceledMajorContractIds>[0]
            ) => {
              if (allowCanceledEventId) {
                const canceled = await canceledMajorContractIds(
                  tx,
                  eventId,
                  league
                )
                if (!canceled)
                  hold('canceled market identity unconfirmed; preview again')
                if (canceled.length === 0) hold('no canceled market to replace')
                confirmation.canceledContractIds = canceled
              }
              if (
                !options.dryRun &&
                !isEqual(confirmation, options.confirmations?.[eventId])
              )
                hold('game or canceled markets changed; preview again')
            }
            if (options.dryRun) {
              const prior = await pg.tx(async (tx) => {
                const existing = await findLockedSportsMarket(
                  tx,
                  params,
                  'moneyline',
                  allowCanceledEventId
                )
                if (!existing && options.operator) await confirmCurrent(tx)
                return existing
              })
              if (prior) throw new SportsMarketAlreadyExistsError(prior.id)
              const reason = await majorCreationHold(pg, {
                ...holdInput,
                now: clock.now(),
              })
              if (reason) hold(reason)
              const ante = chooseSportsGameAnte({
                ...funding,
                mode: 'off',
              }).ante
              const simulated = [...planned.values()].reduce((a, b) => a + b, 0)
              const status = await inspectBdlCreationBudget(
                pg,
                { ...budget, ante },
                {
                  dailyAnte: planned.get(league) ?? 0,
                  waveAnte: settings.waveLeagueKeys.reduce(
                    (a, k) => a + (planned.get(k) ?? 0),
                    0
                  ),
                  openAnte: simulated,
                  balanceDebits: simulated,
                }
              )
              reportLow(status.lowBalance)
              if (status.reason) hold(status.reason)
              planned.set(league, (planned.get(league) ?? 0) + ante)
              decision.status = 'dry-run'
              if (options.operator) decision.confirmation = confirmation
              decision.ante = ante
            } else {
              creator ??= await sportsCreator()
              const contract = await createSportsContract(pg, creator, params, {
                groupEmbeddingBatch: batch,
                assertFundingEnabled,
                minLeadMs: BDL_MIN_CREATION_LEAD_MS,
                now: () => clock.now(),
                allowCanceledEventId,
                chooseAnte: async (tx) => {
                  const ante = await resolveSportsGameAnte(tx, funding)
                  const status = await requireBdlCreationBudget(tx, {
                    ...budget,
                    ante: ante.ante,
                  })
                  assertFundingEnabled()
                  if (options.operator) {
                    await confirmCurrent(tx)
                    if (
                      !isEqual(
                        groupIds,
                        await existingMajorGroups(tx, settings.groupSlugs, true)
                      )
                    )
                      hold('configured topics changed; preview again')
                  }
                  if (options.maxAntes || options.operator) {
                    const maximum = options.maxAntes?.[eventId]
                    if (
                      maximum == null ||
                      !Number.isSafeInteger(maximum) ||
                      ante.ante > maximum
                    )
                      hold('ante exceeds confirmed maximum; preview again')
                  }
                  reportLow(status.lowBalance)
                  const [latest, current] = await Promise.all([
                    readSwitches(tx),
                    getMajorSettings(tx, league),
                  ])
                  if (
                    !current ||
                    current.startsOn !== settings.startsOn ||
                    !isEqual(current.groupSlugs, settings.groupSlugs)
                  )
                    hold('settings-changed')
                  if (
                    !eligiblePhases(
                      league,
                      start,
                      start,
                      latest,
                      options,
                      game
                    ).some(
                      (p) =>
                        p.competitionId === phase.competitionId &&
                        p.phase === phase.phase
                    )
                  )
                    hold('phase disabled')
                  const reason = await majorCreationHold(tx, {
                    ...holdInput,
                    now: clock.now(),
                  })
                  if (reason) hold(reason)
                  const lockedNow = clock.now()
                  if (start <= lockedNow + BDL_MIN_CREATION_LEAD_MS)
                    hold('kicks off too soon')
                  const fresh = selectOpeningLine(rows, target, lockedNow)
                  if (
                    !isEqual({ ...fresh, sampledTime: line.sampledTime }, line)
                  )
                    hold('opening line changed or expired')
                  assertFundingEnabled()
                  decision.ante = ante.ante
                  return ante
                },
              })
              decision.status = 'created'
              decision.contractId = contract.id
            }
          } catch (e) {
            if (e instanceof SportsMarketAlreadyExistsError) {
              decision.reason = 'market already exists'
              decision.contractId = e.contractId
            } else if (e instanceof SportsGameStartedError) {
              decision.reason = 'kicks off too soon'
            } else if (e instanceof BdlCreationBudgetError) {
              reportLow(e.status.lowBalance)
              decision.reason = e.status.reason
            } else if (
              e instanceof CreationHold ||
              e instanceof UnidentifiedSportsMoneyline
            ) {
              decision.reason = e.message
              if (e.message.startsWith('possible-reid:'))
                log.error('[sports-bdl-create] possible-reid', {
                  league,
                  eventId,
                  reason: e.message,
                })
            } else {
              decision.status = 'error'
              decision.reason = 'creation failed'
              log.error('[sports-bdl-create] game failed', {
                league,
                eventId,
                error: String(e),
              })
            }
          }
          push(decision)
        }
      } catch (e) {
        log.error('[sports-bdl-create] league failed', {
          league,
          error: String(e),
        })
        reportLeague(league, 'error', 'league unavailable')
      }
    }
  } finally {
    if (batch.size) {
      try {
        await flushSportsGroupEmbeddings(pg, batch)
      } catch (error) {
        log.error('[sports-bdl-create] group embedding refresh failed', {
          groupsRemaining: batch.size,
          error: String(error),
        })
      }
    }
  }
  return result
}
