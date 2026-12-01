import {
  BDL_DEFAULT_STARTING_LIQUIDITY,
  BDL_MIN_CREATION_LEAD_MS,
  BDL_VENDOR_FEED_STALE_MS,
} from 'common/bdl/constants'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import { isCapHold } from 'common/bdl/major-leagues'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { getAnswerProbsError } from 'common/new-contract'
import { parseBdlEventId } from 'common/sports-ids'
import type { User } from 'common/user'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import type {
  SupabaseDirectClient,
  SupabaseTransaction,
} from '../supabase/init'
import { findLockedSportsMarket } from '../sports-market-dedupe'
import {
  createSportsContract,
  SportsContractParams,
  SportsGameStartedError,
  SportsMarketAlreadyExistsError,
} from '../sports-markets'
import { anythingToRichText } from '../tiptap'
import {
  BdlBudgetInput,
  BdlCreationBudgetError,
  inspectBdlCreationBudget,
  requireBdlCreationBudget,
} from './creation-budget'
import type { EntrantOffer } from './entrant-markets'
import { readLeagueAutomation } from './league-automation'
import { existingMajorGroups, getMajorSettings } from './major-settings'

const RULES =
  'This market resolves from the official final result. A cancellation, or no result 24 hours after the scheduled finish, resolves N/A. If the official result changes within 72 hours of resolution, this market will be re-resolved and @ManifoldSports will post a correction.'
const pairRule = ' A change to either named opponent resolves N/A.'
const hold = (reason: string) => ({ status: 'skipped', reason } as const)
class FundingHold extends Error {}
type Guard = (
  tx: Pick<SupabaseTransaction, 'oneOrNone' | 'manyOrNone'>
) => Promise<boolean>
const positiveId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0

export type EntrantFundingOptions = {
  /**
   * Sports Admin's preview of the league, or its creation of selected
   * events: proceed while the league's switch is off. The scheduler never
   * sets it.
   */
  manual?: boolean
  /**
   * Check everything funding checks and write nothing. plannedAnte is what
   * the earlier events of the same preview would spend, counted against the
   * same caps the way the team-game dry run counts them.
   */
  preview?: { plannedAnte: number }
  /**
   * A selected creation's ceiling: the ante the operator saw in the preview.
   * Checked under the funding lock; a higher ante holds the event.
   */
  maxAnte?: number
}

/** Use native issuance, native antes and the same serialized budgets as team games. */
export async function fundEntrantOffer(
  pg: SupabaseDirectClient,
  offer: EntrantOffer,
  creator: User,
  now = Date.now,
  admit?: Guard,
  options: EntrantFundingOptions = {}
) {
  const { league, eventId, parentId, season, line, entrants, start, close } =
    offer
  const field = league === 'pga',
    neutral = league === 'mma',
    esports = BDL_LEAGUES[league].adapter === 'esports'
  const { id: eventKey, ...identity } = parseBdlEventId(eventId) ?? {
    id: undefined,
    league: undefined,
  }
  const native = field ? entrants.slice(0, -1) : entrants
  const names = entrants.map((e) => e.name.trim().toLowerCase()),
    ids = entrants.map((e) => e.id)
  const probs = line.probs.slice(0, native.length).map((p) => p * 100)
  const invalid = getAnswerProbsError({
    answerProbs: probs,
    numAnswers: native.length,
    shouldAnswersSumToOne: true,
    hasOtherAnswer: field,
  })
  if (
    !positiveId(eventKey) ||
    identity.league !== league ||
    'suffix' in identity ||
    !positiveId(parentId) ||
    !Number.isSafeInteger(season) ||
    season < 1900 ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(close) ||
    close < start ||
    !offer.question.trim() ||
    new Set(names).size !== names.length ||
    names.some((n) => !n) ||
    new Set(ids).size !== ids.length ||
    ids.some(
      (id, i) =>
        !positiveId(id) &&
        !(id === null && i === ids.length - 1 && (field || neutral))
    ) ||
    ((field || neutral) && ids.at(-1) !== null) ||
    (!field && ids.length !== (neutral ? 3 : 2)) ||
    (field &&
      (parentId !== eventKey ||
        native.length < 1 ||
        names.at(-1) !== 'other')) ||
    (neutral && names.at(-1) !== 'draw or no contest') ||
    ('entrantIds' in identity &&
      !identity.entrantIds.every((id) => ids.includes(id))) ||
    line.probs.length !== ids.length ||
    line.probs.some((p) => !Number.isFinite(p) || p <= 0) ||
    Math.abs(line.probs.reduce((a, b) => a + b, 0) - 1) > 1e-8 ||
    invalid ||
    !MANIFOLD_SPORTS_USER_IDS.includes(creator.id)
  )
    return hold('Invalid participant market')
  if (
    esports
      ? !admit ||
        line.source !== 'none' ||
        line.bookCount !== 0 ||
        line.vendors.length !== 0 ||
        line.probs.some((p) => p !== 0.5)
      : line.source === 'none'
  )
    return hold('No eligible opening line')
  function checkSample() {
    const at = now()
    if (!isSportsBdlEnabled() || process.env.BDL_FIXTURE_DIR)
      throw new FundingHold('Sports funding disabled')
    if (
      !Number.isFinite(line.sampledTime) ||
      line.sampledTime > at ||
      at - line.sampledTime > BDL_VENDOR_FEED_STALE_MS ||
      start <= at + BDL_MIN_CREATION_LEAD_MS
    )
      throw new FundingHold('Opening offer expired')
  }
  // A voided matchup may be replaced only by a genuinely different opponent.
  async function refusePriorMatchup(
    tx: Pick<SupabaseTransaction, 'oneOrNone'>
  ) {
    if (league !== 'atp' && !neutral) return
    const previous = await tx.oneOrNone<{ id: string }>(
      `select id from contracts where creator_id=any($1) and token='MANA'
       and data->>'sportsLeagueKey'=$2 and data->>'sportsProvider'='bdl'
       and split_part(data->>'sportsEventId', ':', 3)=$3 and data->>'sportsMarketType'='moneyline'
       and (resolution is distinct from 'CANCEL'
         or nullif(trim(data->>'sportsAwayTeam'),'') is null or nullif(trim(data->>'sportsHomeTeam'),'') is null
         or array[lower(trim(data->>'sportsAwayTeam')), lower(trim(data->>'sportsHomeTeam'))] @> $4::text[])
       limit 1`,
      [MANIFOLD_SPORTS_USER_IDS, league, String(eventKey), names.slice(0, 2)]
    )
    if (previous) throw new SportsMarketAlreadyExistsError(previous.id)
  }
  try {
    checkSample()
    if (!options.manual) {
      const [controls] = await readLeagueAutomation(pg, [league])
      if (!controls?.enabled) return hold('League disabled')
    }
    const settings = await getMajorSettings(pg, league)
    if (
      !settings ||
      new Date(start).toISOString().slice(0, 10) < settings.startsOn
    )
      return hold('Outside configured season')
    const groups = await existingMajorGroups(pg, settings.groupSlugs)
    if (!groups?.length) return hold('Configured sports topics unavailable')
    const h2h = !field
    const marketType = field ? 'winner' : 'moneyline'
    const params: SportsContractParams = {
      question: offer.question,
      outcomeType: 'MULTIPLE_CHOICE',
      liquidityTier: BDL_DEFAULT_STARTING_LIQUIDITY,
      description: anythingToRichText({
        raw:
          RULES +
          (neutral ? ' A draw or no contest pays the third answer.' : '') +
          (h2h ? pairRule : ' Other covers the rest of the field.'),
      })!,
      answers: native.map((e) => e.name),
      answerProbs: probs,
      addAnswersMode: field ? 'ONLY_CREATOR' : 'DISABLED',
      closeTime: close,
      sportsStartTimestamp: new Date(start).toISOString(),
      sportsMarketType: marketType,
      sportsProvider: 'bdl',
      sportsLeagueKey: league,
      sportsLeague: BDL_LEAGUES[league].shortLabel,
      sportsCompetitionId: league + '-' + season,
      sportsEventId: eventId,
      sportsStartKnown: true,
      sportsEntrantEvent: { parentId, season },
      sportsEntrantIds: ids,
      sportsHomeTeam: h2h ? entrants[1].name : undefined,
      sportsAwayTeam: h2h ? entrants[0].name : undefined,
      sportsHomeTeamId: h2h ? String(ids[1]) : undefined,
      sportsAwayTeamId: h2h ? String(ids[0]) : undefined,
      openingLineSource: line.source,
      openingProbs: line.probs,
      openingBookCount: line.bookCount,
      openingLineVendors: line.vendors,
      openingSampledTime: line.sampledTime,
      groupIds: groups,
    }
    const expected = settings.baseAnte
    const budget: BdlBudgetInput = {
      creatorId: creator.id,
      leagueKey: league,
      expectedBaseAnte: expected,
      waveLeagueKeys: settings.waveLeagueKeys,
      limits: settings.limits,
      ante: expected,
    }
    if (options.preview) {
      // The same checks as below, in the same order, with nothing written:
      // the duplicate lookups only read, and the budget is inspected.
      await pg.tx(async (tx) => {
        const existing = await findLockedSportsMarket(tx, params, marketType)
        if (existing) throw new SportsMarketAlreadyExistsError(existing.id)
        await refusePriorMatchup(tx)
      })
      if (admit && !(await admit(pg)))
        throw new FundingHold('Event no longer eligible')
      const planned = options.preview.plannedAnte
      if (!Number.isFinite(planned) || planned < 0)
        throw new Error('Invalid planned ante')
      const status = await inspectBdlCreationBudget(pg, budget, {
        dailyAnte: planned,
        waveAnte: planned,
        openAnte: planned,
        balanceDebits: planned,
      })
      // Held only by what earlier events in this preview would spend: the
      // operator may tick it instead of them.
      if (isCapHold(status.reason))
        return {
          status: 'skipped',
          reason: 'BDL creation budget: ' + status.reason,
          ante: expected,
          capped: true,
        } as const
      if (status.reason) throw new BdlCreationBudgetError(status)
      checkSample()
      return { status: 'dry-run', ante: expected } as const
    }
    const contract = await createSportsContract(pg, creator, params, {
      minLeadMs: BDL_MIN_CREATION_LEAD_MS,
      now,
      assertFundingEnabled: checkSample,
      chooseAnte: async (tx) => {
        // Takes the funding lock and confirms the ante is still `expected`.
        await requireBdlCreationBudget(tx, budget)
        if (options.maxAnte !== undefined && !(expected <= options.maxAnte))
          throw new FundingHold(
            'ante exceeds the previewed amount; preview again'
          )
        if (!options.manual) {
          const [latest] = await readLeagueAutomation(tx, [league])
          if (!latest?.enabled) throw new FundingHold('League disabled')
        }
        const fresh = await getMajorSettings(tx, league)
        const groupIds =
          fresh && (await existingMajorGroups(tx, fresh.groupSlugs, true))
        if (
          !fresh ||
          fresh.startsOn !== settings.startsOn ||
          !groupIds ||
          groups.length !== groupIds.length ||
          groups.some((id, i) => groupIds[i] !== id)
        )
          throw new FundingHold('League settings changed')
        if (admit && !(await admit(tx)))
          throw new FundingHold('Event no longer eligible')
        await refusePriorMatchup(tx)
        checkSample()
        return { ante: expected, reason: 'Automated ' + league + ' winner' }
      },
    })
    return {
      status: 'created',
      contractId: contract.id,
      ante: expected,
    } as const
  } catch (error) {
    if (
      error instanceof FundingHold ||
      error instanceof SportsGameStartedError ||
      error instanceof SportsMarketAlreadyExistsError ||
      error instanceof BdlCreationBudgetError
    )
      return hold(error.message)
    throw error
  }
}
