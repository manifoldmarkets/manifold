import type { AutomationLeague } from 'common/bdl/league-automation'
import { BDL_MIN_CREATION_LEAD_MS } from 'common/bdl/constants'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import {
  MajorLeague,
  MONEYLINE_LEAGUES,
  MoneylineLeague,
  MajorSettings,
} from 'common/bdl/major-leagues'
import { bdlEventId } from 'common/sports-ids'
import { ProviderOdds } from 'common/sports-provider'
import {
  calendarEntriesOverlapping,
  calendarPhaseKey,
  SPORTS_CALENDAR,
} from 'common/sports-calendar'
import { DAY_MS } from 'common/util/time'
import { createBdlClient } from '../balldontlie-client'
import {
  createSportsContract,
  flushSportsGroupEmbeddings,
  SportsMarketAlreadyExistsError,
} from '../sports-markets'
import { log } from '../utils'
import { findLockedSportsMarket } from '../sports-market-dedupe'
import { getCreationSwitches } from '../supabase/sports-competition-switches'
import type { SupabaseDirectClient } from '../supabase/init'
import {
  inspectBdlCreationBudget,
  requireBdlCreationBudget,
} from './creation-budget'
import { getMajorSettings } from './major-settings'
import {
  canceledMajorContractIds,
  majorCreationHold,
  existingMajorGroups,
} from './major-creation-store'
import { fetchMajorGames, fetchMajorOdds, MajorGame } from './major-games'
import { runMajorCreation, MajorCreationOptions } from './create-major-markets'

jest.mock('../balldontlie-client', () => ({ createBdlClient: jest.fn() }))
jest.mock('../supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('../sports-markets', () => ({
  createSportsContract: jest.fn(),
  flushSportsGroupEmbeddings: jest.fn(),
  SportsGameStartedError: class extends Error {},
  SportsMarketAlreadyExistsError: class extends Error {
    constructor(readonly contractId: string) {
      super()
    }
  },
}))
jest.mock('../sports-market-dedupe', () => ({
  findLockedSportsMarket: jest.fn(),
  UnidentifiedSportsMoneyline: class extends Error {},
}))
jest.mock('../odds-markets', () => ({
  sportsCreator: async () => ({ id: 'bot' }),
}))
jest.mock('../tiptap', () => ({ anythingToRichText: (x: unknown) => x }))
jest.mock('../utils', () => ({
  isProd: () => false,
  log: { error: jest.fn(), warn: jest.fn() },
}))
jest.mock('../supabase/sports-competition-switches', () => ({
  getCreationSwitches: jest.fn(),
}))
jest.mock('./creation-budget', () => ({
  inspectBdlCreationBudget: jest.fn(),
  requireBdlCreationBudget: jest.fn(),
  BdlCreationBudgetError: class extends Error {},
}))
jest.mock('./major-settings', () => ({
  getMajorSettings: jest.fn(),
}))
jest.mock('./major-creation-store', () => ({
  majorCreationHold: jest.fn(),
  existingMajorGroups: jest.fn(),
  canceledMajorContractIds: jest.fn(),
}))
jest.mock('./major-games', () => ({
  ...jest.requireActual('./major-games'),
  fetchMajorGames: jest.fn(),
  fetchMajorOdds: jest.fn(),
}))

const initial = Date.parse('2026-10-22T12:00:00Z')
const clock = { now: jest.fn(() => initial), sleep: async () => undefined }
const db = {
  tx: async (fn: (x: unknown) => Promise<unknown>) => fn({}),
} as unknown as SupabaseDirectClient
const run = (opts: MajorCreationOptions = {}) =>
  runMajorCreation({ league: 'nba', ...opts }, { pg: db, clock })
const firstPhase = (league: MajorLeague) =>
  SPORTS_CALENDAR.find(
    (e) =>
      e.bdlLeagueKey === league &&
      e.startDate <= '2026-10-23' &&
      e.endDate >= '2026-10-23'
  )!
const enabled = (league: MajorLeague) => ({
  [calendarPhaseKey(firstPhase(league))]: true,
})
const settings = <L extends AutomationLeague>(league: L): MajorSettings<L> => ({
  league,
  baseAnte: 175,
  startsOn: '2026-10-01',
  groupSlugs: ['sports'],
  waveLeagueKeys: [league],
  limits: {
    perLeagueDailyAnte: 5000,
    perWaveAnte: 10000,
    globalOpenAnte: 20000,
  },
})
const game = (id: number, extra: Partial<MajorGame> = {}): MajorGame => ({
  id,
  home: { id: 10, name: 'Home' },
  away: { id: 20, name: 'Away' },
  startTime: new Date(initial + DAY_MS + id * 1000).toISOString(),
  slateDate: '2026-10-23',
  status: 'scheduled',
  homeScore: null,
  awayScore: null,
  eligible: true,
  postseason: false,
  season: 2026,
  ...extra,
})
const line = (league: MoneylineLeague, g: MajorGame): ProviderOdds => ({
  eventId: bdlEventId(league, g.id),
  vendor: 'polymarket',
  updatedAtMs: initial,
  outcomes: [
    { outcome: { entrantId: '20' }, americanOdds: -150 },
    { outcome: { entrantId: '10' }, americanOdds: 150 },
  ],
})
const healthy = { reason: null, lowBalance: false } as Awaited<
  ReturnType<typeof inspectBdlCreationBudget>
>
const existing = jest.mocked(findLockedSportsMarket),
  readSettings = jest.mocked(getMajorSettings),
  switches = jest.mocked(getCreationSwitches),
  schedule = jest.mocked(fetchMajorGames),
  odds = jest.mocked(fetchMajorOdds),
  save = jest.mocked(createSportsContract),
  hold = jest.mocked(majorCreationHold)
beforeEach(() => {
  jest.resetAllMocks()
  process.env = { ...process.env, NEXT_PUBLIC_SPORTS_BDL_ENABLED: 'true' }
  clock.now.mockReturnValue(initial)
  switches.mockResolvedValue({
    ...Object.fromEntries(
      SPORTS_CALENDAR.filter((e) => e.oddsKey).map((e) => [
        calendarPhaseKey(e),
        false,
      ])
    ),
    ...enabled('nba'),
    ...enabled('mlb'),
  })
  readSettings.mockImplementation(async (_, league) => settings(league))
  schedule.mockResolvedValue([game(1)])
  odds.mockImplementation(
    async (_, league, games) =>
      new Map(games.map((g) => [g.id, [line(league, g)]]))
  )
  jest.mocked(existingMajorGroups).mockResolvedValue(['topic'])
  hold.mockResolvedValue(null)
  existing.mockResolvedValue(null)
  jest.mocked(inspectBdlCreationBudget).mockResolvedValue(healthy)
  jest.mocked(requireBdlCreationBudget).mockResolvedValue(healthy)
  save.mockImplementation(async (_, __, params, opts) => {
    await opts!.chooseAnte!(
      {} as Parameters<NonNullable<NonNullable<typeof opts>['chooseAnte']>>[0]
    )
    opts!.groupEmbeddingBatch!.add('topic')
    return { id: 'created-' + params.sportsEventId } as Awaited<
      ReturnType<typeof save>
    >
  })
})
afterEach(() => jest.restoreAllMocks())

it('funds a regulation match with the home, away and draw probabilities in native answer order', async () => {
  const league = 'epl'
  const switchRows = {
    'epl-2026-27:Season (BDL)': true,
    'epl-2026-27:Season': false,
  }
  switches.mockResolvedValue(switchRows)
  const startTime = '2026-10-23T14:00:00Z'
  const clubs = [
    { id: 10, name: 'Home' },
    { id: 20, name: 'Away' },
  ]
  const match = {
    id: 1,
    season: 2026,
    date: startTime,
    home_team_id: 10,
    away_team_id: 20,
    status_state: 'scheduled',
    status: 'STATUS_SCHEDULED',
  }
  const quotes = [
    {
      match_id: 1,
      vendor: 'test-book',
      updated_at: new Date(initial - 1000).toISOString(),
      moneyline_home_odds: -120,
      moneyline_away_odds: 175,
      moneyline_draw_odds: 300,
    },
  ]
  const client = {
    get: jest.fn(async () => ({ body: { data: clubs } })),
    getAll: jest.fn(
      async (
        path: string,
        params: { dates?: string[] },
        _opts: unknown,
        timing?: { onPage: (p: unknown[], t: number) => void }
      ) => {
        if (path.endsWith('/matches'))
          return params.dates?.includes(startTime.slice(0, 10)) ? [match] : []
        timing?.onPage(quotes, initial)
        return quotes
      }
    ),
  } as unknown as ReturnType<
    typeof import('../balldontlie-client').createBdlClient
  >
  const runSoccer = () =>
    runMajorCreation({ league }, { pg: db, clock, client })
  const funded = await runSoccer()
  expect(funded.log).toEqual([
    expect.objectContaining({ status: 'created', reason: null }),
  ])
  expect(funded).toMatchObject({ created: 1, errors: 0 })
  const market = save.mock.calls[0][2]
  expect(market).toMatchObject({
    sportsCompetitionId: 'epl-2026-27',
    sportsCompetitionPhase: 'Season (BDL)',
    sportsEntrantIds: [10, 20, null],
    answers: ['Home', 'Away', 'Draw'],
    sportsLeague: 'Soccer',
  })
  const probs = market.answerProbs!
  expect(probs[0]).toBeGreaterThan(probs[1])
  expect(probs[1]).toBeGreaterThan(probs[2])
  expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(100)
  switches.mockResolvedValue({
    ...switchRows,
    'epl-2026-27:Season (BDL)': false,
  })
  jest.mocked(client.get).mockClear()
  expect(await runSoccer()).toMatchObject({ created: 0, errors: 0 })
  expect(client.get).not.toHaveBeenCalled()
})

it('creates a priced market with its stored line, fixed answers, notified budget and one group refresh', async () => {
  const res = await run()
  expect(res).toMatchObject({
    created: 1,
    skipped: 0,
    errors: 0,
    log: [{ ante: 175, contractId: 'created-bdl:nba:1' }],
  })
  expect(save.mock.calls[0][2]).toMatchObject({
    sportsCompetitionPhase: 'Regular Season (BDL)',
    question: 'Away at Home, Oct 23',
    sportsProvider: 'bdl',
    sportsEventId: 'bdl:nba:1',
    sportsStartKnown: true,
    sportsCompetitionId: firstPhase('nba').competitionId,
    sportsMarketType: 'moneyline',
    sportsLeague: 'NBA',
    sportsHomeTeamId: '10',
    sportsAwayTeamId: '20',
    sportsEntrantIds: [20, 10],
    answers: ['Away', 'Home'],
    answerProbs: [60, 40],
    openingProbs: [0.6, 0.4],
    openingLineSource: 'polymarket',
    openingLineVendors: ['polymarket'],
    openingBookCount: 0,
    openingSampledTime: initial,
    groupIds: ['topic'],
  })
  expect(requireBdlCreationBudget).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ ante: 175, expectedBaseAnte: 175 })
  )
  expect(save.mock.calls[0][3]?.minLeadMs).toBe(BDL_MIN_CREATION_LEAD_MS)
  expect(save.mock.calls[0][3]?.now?.()).toBe(initial)
  const guard = save.mock.calls[0][3]?.assertFundingEnabled
  expect(guard).toBeDefined()
  expect(guard).not.toThrow()
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  expect(guard).toThrow('sports creation disabled')
  expect(flushSportsGroupEmbeddings).toHaveBeenCalledTimes(1)
  const opts = jest.mocked(createBdlClient).mock.calls[0][0]!
  expect(opts.enabledLeagues?.has('nba')).toBe(true)
})
it('returns committed market receipts when the final group embedding refresh fails', async () => {
  schedule.mockResolvedValue([game(1), game(2)])
  jest
    .mocked(flushSportsGroupEmbeddings)
    .mockRejectedValueOnce(new Error('unavailable'))
  const result = await run()
  expect(result).toMatchObject({
    created: 2,
    errors: 0,
    skipped: 0,
    log: [1, 2].map((id) => ({
      eventId: 'bdl:nba:' + id,
      contractId: 'created-bdl:nba:' + id,
      status: 'created',
      ante: 175,
    })),
  })
  expect(log.error).toHaveBeenCalledWith(
    '[sports-bdl-create] group embedding refresh failed',
    {
      groupsRemaining: 1,
      error: 'Error: unavailable',
    }
  )
})

const originalEnv = process.env
afterEach(() => {
  process.env = originalEnv
})
it('returns before reading switches or initializing any client with rollout off', async () => {
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  expect(
    (await run({ force: true, competitionId: firstPhase('nba').competitionId }))
      .log
  ).toEqual([])
  expect(switches).not.toHaveBeenCalled()
  expect(createBdlClient).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})
it('rechecks the league before subsequent pages and retry attempts', async () => {
  await run()
  const gate = jest.mocked(createBdlClient).mock.calls[0][0]?.isLeagueEnabled
  expect(gate).toBeDefined()
  expect(await gate!('nba')).toBe(true)
  switches.mockResolvedValue({})
  expect(await gate!('nba')).toBe(false)
  expect(await gate!('mlb')).toBe(false)
})
it('makes zero provider calls when all phases are off or switches cannot be read', async () => {
  switches.mockResolvedValue({})
  expect((await run()).log).toEqual([])
  switches.mockRejectedValue(new Error('unavailable'))
  await expect(run()).rejects.toThrow()
  expect(createBdlClient).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})
it('ignores an enabled EPL competition in the major creation job', async () => {
  const epl = SPORTS_CALENDAR.find(
    (phase) => phase.competitionId === 'epl-2026-27'
  )!
  switches.mockResolvedValue({ [calendarPhaseKey(epl)]: true })
  expect(await run({ league: undefined })).toMatchObject({
    created: 0,
    log: [],
  })
  expect(readSettings).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

it('checks the enable state for the requested league even when another league is enabled', async () => {
  switches.mockResolvedValue(enabled('nba'))
  expect((await run({ league: 'mlb' })).log).toEqual([])
  expect(schedule).not.toHaveBeenCalled()
})
it('does not fund a forced regular-season game when only a different NBA phase is enabled', async () => {
  const regular = firstPhase('nba')
  const playoff = SPORTS_CALENDAR.find(
    (entry) =>
      entry.bdlLeagueKey === 'nba' &&
      entry.competitionId === 'nba-playoffs-2027'
  )!
  const allOddsOff = Object.fromEntries(
    SPORTS_CALENDAR.filter((entry) => entry.oddsKey).map((entry) => [
      calendarPhaseKey(entry),
      false,
    ])
  )
  switches.mockResolvedValue({
    ...allOddsOff,
    [calendarPhaseKey(playoff)]: true,
  })
  expect(
    await run({
      force: true,
      competitionId: regular.competitionId,
      keys: ['bdl:nba:1'],
    })
  ).toMatchObject({
    created: 0,
    log: [
      { eventId: 'bdl:nba:1', status: 'skipped', reason: 'phase disabled' },
    ],
  })
  expect(schedule).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

it('never overrides an enabled overlapping Odds phase, even when forced', async () => {
  const p = firstPhase('nba'),
    legacy = SPORTS_CALENDAR.find(
      (e) => e.oddsKey && e.competitionId === p.competitionId
    )!
  switches.mockResolvedValue({ [calendarPhaseKey(legacy)]: true })
  expect(
    (await run({ force: true, competitionId: p.competitionId })).created
  ).toBe(0)
  expect(schedule).not.toHaveBeenCalled()
})
it('funds the admitted BDL game when the league is switched on over an existing Odds calendar phase', async () => {
  const phase = firstPhase('nba')
  const odds = SPORTS_CALENDAR.find(
    (p) => p.oddsKey && p.competitionId === phase.competitionId
  )!
  switches.mockResolvedValue({
    ...enabled('nba'),
    [calendarPhaseKey(odds)]: true,
  })
  expect((await run()).created).toBe(1)
})
it('only allows a targeted force and never bypasses cutover or budget', async () => {
  await expect(run({ force: true })).rejects.toThrow()
  await expect(
    run({ force: true, league: undefined, competitionId: 'c' })
  ).rejects.toThrow()
  await expect(run({ keys: Array(201).fill('x') })).rejects.toThrow()
  switches.mockResolvedValue({})
  const opts = {
    force: true,
    competitionId: firstPhase('nba').competitionId,
    dryRun: true,
  }
  expect((await run(opts)).log).toEqual([])
  expect(createBdlClient).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
  switches.mockResolvedValue(enabled('nba'))
  expect((await run(opts)).wouldCreate).toBe(1)
  readSettings.mockResolvedValue({
    ...settings('nba'),
    startsOn: '2026-10-25',
  })
  expect((await run(opts)).log[0].reason).toBe('game before starts_on')
})
it('funds games from starts_on inclusive using the Eastern kickoff date', async () => {
  readSettings.mockResolvedValue({ ...settings('nba'), startsOn: '2026-10-24' })
  schedule.mockResolvedValue([
    game(1, { startTime: '2026-10-24T03:59:59Z' }),
    game(2, { startTime: '2026-10-24T04:00:00Z' }),
  ])
  const result = await run()
  expect(result.log).toMatchObject([
    {
      eventId: bdlEventId('nba', 1),
      status: 'skipped',
      reason: 'game before starts_on',
    },
    { eventId: bdlEventId('nba', 2), status: 'created', ante: 175 },
  ])
  expect(save).toHaveBeenCalledTimes(1)
  expect(jest.mocked(requireBdlCreationBudget)).toHaveBeenCalledTimes(1)
})

it('only fetches or creates on phases inside the horizon; missing settings block spending', async () => {
  readSettings.mockResolvedValue(null)
  expect((await run()).log[0].reason).toBe('budget-unconfigured')
  expect(schedule).not.toHaveBeenCalled()
  expect((await run({ dryRun: true })).log[0]).toMatchObject({
    reason: 'budget-unconfigured',
    question: 'Away at Home, Oct 23',
    ante: 100,
  })
  readSettings.mockResolvedValue({
    ...settings('nba'),
    startsOn: '2028-01-01',
  })
  schedule.mockClear()
  expect((await run()).log[0].reason).toBe('game before starts_on')
  expect(schedule).not.toHaveBeenCalled()
})
it('defers games with an unknown start, non-scheduled status or unsupported stage and returns only selected keys', async () => {
  schedule.mockResolvedValue([
    game(1, { status: 'final' }),
    game(2, { eligible: false }),
    game(3, { startTime: null }),
    game(4, { status: 'unknown' }),
    game(5),
    game(6, { status: 'postponed' }),
  ])
  const keys = [1, 2, 3, 4, 6].map((i) => bdlEventId('nba', i))
  const r = await run({ keys })
  expect(r.skipped).toBe(5)
  expect(odds.mock.calls[0][2].map((g) => g.id)).toEqual([5])
  expect(r.log.map((d) => d.reason).sort()).toEqual(
    [
      'unconfirmed kickoff',
      ...Array(4).fill('ineligible game or status'),
    ].sort()
  )
  expect(save).not.toHaveBeenCalled()
})
it('uses completed schedule IDs to rule out a reissue without attempting to create a past game', async () => {
  const past = game(2, {
    status: 'final',
    startTime: new Date(initial - DAY_MS).toISOString(),
  })
  schedule.mockResolvedValue([past, game(1)])
  const report = await run({ dryRun: true })
  expect(report.log.map((x) => x.eventId)).toEqual(['bdl:nba:1'])
  expect(hold.mock.calls[0][1].seenEventIds).toEqual(['bdl:nba:2', 'bdl:nba:1'])
})
it('checks the five-minute cutoff and fourteen-day horizon including exact boundaries', async () => {
  schedule.mockResolvedValue(
    [
      BDL_MIN_CREATION_LEAD_MS,
      BDL_MIN_CREATION_LEAD_MS + 1,
      14 * DAY_MS,
      14 * DAY_MS + 1,
    ].map((lead, i) =>
      game(i + 1, { startTime: new Date(initial + lead).toISOString() })
    )
  )
  const r = await run({ dryRun: true })
  expect(
    r.log.filter((x) => x.status === 'dry-run').map((x) => x.eventId)
  ).toEqual(['bdl:nba:2', 'bdl:nba:3'])
  expect(odds.mock.calls[0][2].map((g) => g.id)).toEqual([2, 3])
})
it('reports the creation-window reason even when the odds fetch did not request an out-of-window game', async () => {
  schedule.mockResolvedValue([
    game(1, { startTime: new Date(initial + 1000).toISOString() }),
    game(2, { startTime: new Date(initial + 14 * DAY_MS + 1).toISOString() }),
  ])
  expect((await run({ dryRun: true })).log.map((d) => d.reason)).toEqual([
    'outside creation window',
    'outside creation window',
  ])
})
it('honors an off phase when two postseason windows cover the same game', async () => {
  schedule.mockResolvedValue([
    game(1, { startTime: '2026-10-25T18:00:00Z', postseason: true }),
  ])
  expect((await run({ league: 'mlb', dryRun: true })).log[0].reason).toBe(
    'no unique enabled phase'
  )
  const s = await switches(db)
  const series = SPORTS_CALENDAR.find(
    (p) => p.bdlLeagueKey === 'mlb' && p.phase === 'World Series (BDL)'
  )!
  switches.mockResolvedValue({ ...s, [calendarPhaseKey(series)]: true })
  expect((await run({ league: 'mlb', dryRun: true })).wouldCreate).toBe(1)
})
it('skips a game outside the selected phase or without a valid opening price', async () => {
  odds.mockResolvedValue(new Map())
  expect((await run()).log[0].reason).toBe('no eligible moneyline')
  expect(save).not.toHaveBeenCalled()
  expect((await run({ competitionId: 'wrong' })).log).toEqual([])
})
it('matches the actual regular or postseason to the registered phase, including an unknown stage', async () => {
  schedule.mockResolvedValue([
    game(1, { postseason: true }),
    game(2, { postseason: undefined }),
  ])
  expect((await run({ dryRun: true })).log.map((d) => d.reason)).toEqual([
    'no unique enabled phase',
    'no unique enabled phase',
  ])
  schedule.mockResolvedValue([
    game(1, { postseason: false }),
    game(2, { postseason: undefined }),
  ])
  expect(
    (await run({ league: 'mlb', dryRun: true })).log.map((d) => d.reason)
  ).toEqual(['no unique enabled phase', 'no unique enabled phase'])
})
it('counts planned games and their funding against the same caps in a dry run', async () => {
  schedule.mockResolvedValue([game(1), game(2)])
  jest
    .mocked(inspectBdlCreationBudget)
    .mockImplementation(async (_, __, p) =>
      p!.dailyAnte > 0 ? { ...healthy, reason: 'league-daily-cap' } : healthy
    )
  const r = await run({ dryRun: true })
  expect(r).toMatchObject({ created: 0, wouldCreate: 1, skipped: 1, errors: 0 })
  expect(jest.mocked(inspectBdlCreationBudget).mock.calls[1][2]).toEqual({
    dailyAnte: 175,
    waveAnte: 175,
    openAnte: 175,
    balanceDebits: 175,
  })
  expect(save).not.toHaveBeenCalled()
  expect(flushSportsGroupEmbeddings).not.toHaveBeenCalled()
})
it('logs a low balance only once per run while candidates within their caps can still proceed', async () => {
  schedule.mockResolvedValue([game(1), game(2)])
  jest
    .mocked(inspectBdlCreationBudget)
    .mockResolvedValue({ ...healthy, lowBalance: true })
  expect((await run({ dryRun: true })).wouldCreate).toBe(2)
  expect(log.error).toHaveBeenCalledTimes(1)
})
it('holds missing topics, detected prior IDs, existing markets, and latest open Odds kickoffs', async () => {
  jest.mocked(existingMajorGroups).mockResolvedValueOnce(null)
  expect((await run({ dryRun: true })).log[0].reason).toBe(
    'configured group unavailable'
  )
  existing.mockResolvedValueOnce({ id: 'old' })
  expect((await run({ dryRun: true })).log[0]).toMatchObject({
    reason: 'market already exists',
    contractId: 'old',
  })
  hold
    .mockResolvedValueOnce('possible-reid: old')
    .mockResolvedValueOnce('before latest open Odds kickoff')
  expect((await run({ dryRun: true })).log[0].reason).toBe('possible-reid: old')
  expect((await run()).log[0].reason).toBe('before latest open Odds kickoff')
})
it('checks the switch, current cutoff configuration, remaining lead and opening price again inside the transaction', async () => {
  switches.mockResolvedValueOnce(enabled('nba')).mockResolvedValueOnce({})
  expect((await run()).log[0].reason).toBe('phase disabled')
  readSettings
    .mockResolvedValueOnce(settings('nba'))
    .mockResolvedValueOnce({ ...settings('nba'), startsOn: '2026-10-25' })
  expect((await run()).log[0].reason).toBe('settings-changed')
  jest.mocked(requireBdlCreationBudget).mockImplementationOnce(async () => {
    clock.now.mockReturnValue(initial + DAY_MS)
    return healthy
  })
  expect((await run()).log[0].reason).toBe('kicks off too soon')
  clock.now.mockReturnValue(initial)
  jest.mocked(requireBdlCreationBudget).mockImplementationOnce(async () => {
    clock.now.mockReturnValue(initial + 31 * 60_000)
    return healthy
  })
  expect((await run()).log[0].reason).toBe('opening line changed or expired')
})
it('holds a disappeared or changed topic configuration under the creation lock', async () => {
  readSettings
    .mockResolvedValueOnce(settings('nba'))
    .mockResolvedValueOnce(null)
  expect((await run()).log[0].reason).toBe('settings-changed')
  readSettings
    .mockResolvedValueOnce(settings('nba'))
    .mockResolvedValueOnce({ ...settings('nba'), groupSlugs: ['replacement'] })
  expect((await run()).log[0].reason).toBe('settings-changed')
})
it('keeps both games of a doubleheader, marks Game 2 and discovers a late addition on the next scan', async () => {
  const one = game(1, { postseason: true }),
    two = game(2, { gameNumber: 2, postseason: true })
  schedule.mockResolvedValueOnce([one]).mockResolvedValueOnce([two, one])
  expect((await run({ league: 'mlb', dryRun: true })).wouldCreate).toBe(1)
  const r = await run({ league: 'mlb', dryRun: true })
  expect(r.log.map((x) => [x.eventId, x.question])).toEqual([
    ['bdl:mlb:1', 'Away at Home, Oct 23'],
    ['bdl:mlb:2', 'Away at Home, Oct 23 (Game 2)'],
  ])
  expect(hold.mock.calls.at(-1)?.[1].seenEventIds).toEqual([
    'bdl:mlb:2',
    'bdl:mlb:1',
  ])
})

it('restricts the canceled-market remedy to both a forced run and a selected event', async () => {
  const match = { competitionId: firstPhase('nba').competitionId }
  for (const opts of [
    { force: true },
    { keys: ['bdl:nba:1'] },
    { force: true, keys: ['bdl:nba:1'] },
  ]) {
    const expected = opts.force && opts.keys ? 'bdl:nba:1' : undefined
    await run({ ...match, ...opts, dryRun: true })
    expect(existing.mock.calls.at(-1)?.[3]).toBe(expected)
    await run({ ...match, ...opts })
    expect(save.mock.calls.at(-1)?.[3]?.allowCanceledEventId).toBe(expected)
  }
})

it('automatically funds every qualifying NBA game in kickoff order within the configured budgets', async () => {
  const ids = Array.from({ length: 27 }, (_, i) => i + 1)
  schedule.mockResolvedValue([...ids].reverse().map((id) => game(id)))
  const result = await run({ role: 'scheduler' })
  expect(result).toMatchObject({ created: 27, skipped: 0, errors: 0 })
  expect(result.log.map((row) => row.eventId)).toEqual(
    ids.map((id) => 'bdl:nba:' + id)
  )
  expect(requireBdlCreationBudget).toHaveBeenCalledTimes(27)
  expect(inspectBdlCreationBudget).not.toHaveBeenCalled()
})

it('stops automatic NBA funding when the master switch turns off during budget admission', async () => {
  jest.mocked(requireBdlCreationBudget).mockImplementationOnce(async () => {
    process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
    return healthy
  })
  const result = await run({ role: 'scheduler' })
  expect(result).toMatchObject({
    created: 0,
    log: [{ status: 'skipped', reason: 'sports creation disabled' }],
  })
  expect(flushSportsGroupEmbeddings).not.toHaveBeenCalled()
})

it('automatically funds the whole qualifying MLB slate against the operator budget', async () => {
  schedule.mockResolvedValue(
    Array.from({ length: 27 }, (_, i) => game(27 - i, { postseason: true }))
  )
  const r = await run({ league: 'mlb', role: 'scheduler' })
  expect(r.created).toBe(27)
  expect(r.log.map((entry) => entry.eventId)).toEqual(
    Array.from({ length: 27 }, (_, i) => 'bdl:mlb:' + (i + 1))
  )
  expect(requireBdlCreationBudget).toHaveBeenCalledTimes(27)
})
it('holds higher transaction ante and accepts the exact confirmed maximum for that game', async () => {
  schedule.mockResolvedValue([game(1), game(2)])
  const result = await run({
    keys: ['bdl:nba:1', 'bdl:nba:2'],
    maxAntes: { 'bdl:nba:1': 174, 'bdl:nba:2': 175 },
  })
  expect(result).toMatchObject({
    created: 1,
    skipped: 1,
    log: [
      {
        eventId: 'bdl:nba:1',
        status: 'skipped',
        reason: 'ante exceeds confirmed maximum; preview again',
      },
      {
        eventId: 'bdl:nba:2',
        status: 'created',
        ante: 175,
        answerLabels: ['Away', 'Home'],
      },
    ],
  })
  expect(requireBdlCreationBudget).toHaveBeenCalledTimes(2)
})

it('reconciles every explicit key with the fresh slate, without treating a failed list as a missing game', async () => {
  const options = { keys: ['bdl:nba:1', 'bdl:nba:2'], dryRun: true }
  expect(await run(options)).toMatchObject({
    wouldCreate: 1,
    skipped: 1,
    log: [
      {
        eventId: 'bdl:nba:2',
        reason: 'selected game missing from current slate',
      },
      { eventId: 'bdl:nba:1', answerLabels: ['Away', 'Home'] },
    ],
  })
  schedule.mockRejectedValueOnce(Error('offline fixture read error'))
  expect(await run(options)).toMatchObject({
    errors: 2,
    skipped: 0,
    log: [
      { eventId: 'bdl:nba:1', status: 'error', reason: 'league unavailable' },
      { eventId: 'bdl:nba:2', status: 'error', reason: 'league unavailable' },
    ],
  })
  switches.mockResolvedValue({})
  expect((await run(options)).log).toEqual(
    options.keys.map((eventId) =>
      expect.objectContaining({
        eventId,
        status: 'skipped',
        reason: 'phase disabled',
      })
    )
  )
})

it('previews one game without funding and refuses changed entrants, kickoff or topics before a confirmed debit', async () => {
  const key = 'bdl:nba:1'
  const scope = {
    operator: true as const,
    keys: [key],
    competitionId: firstPhase('nba').competitionId,
  }
  const preview = await run({ ...scope, dryRun: true })
  const confirmation = preview.log[0].confirmation!
  expect(confirmation).toEqual({
    awayId: 20,
    homeId: 10,
    startTime: Date.parse(game(1).startTime!),
  })
  expect(save).not.toHaveBeenCalled()
  expect(requireBdlCreationBudget).not.toHaveBeenCalled()
  const execute = {
    ...scope,
    maxAntes: { [key]: 175 },
    confirmations: { [key]: confirmation },
  }
  for (const updated of [
    game(1, { away: { id: 30, name: 'Replacement' } }),
    game(1, {
      startTime: new Date(confirmation.startTime + 1_000).toISOString(),
    }),
  ]) {
    schedule.mockResolvedValueOnce([updated])
    odds.mockImplementationOnce(
      async (_client, league, games) =>
        new Map(
          games.map((g) => [
            g.id,
            [
              {
                ...line(league, g),
                outcomes: [
                  {
                    outcome: { entrantId: String(g.away.id) },
                    americanOdds: -150,
                  },
                  {
                    outcome: { entrantId: String(g.home.id) },
                    americanOdds: 150,
                  },
                ],
              },
            ],
          ])
        )
    )
    expect(await run(execute)).toMatchObject({
      created: 0,
      skipped: 1,
      log: [{ reason: 'game or canceled markets changed; preview again' }],
    })
  }
  jest
    .mocked(existingMajorGroups)
    .mockResolvedValueOnce(['topic'])
    .mockResolvedValueOnce(null)
  expect(await run(execute)).toMatchObject({
    created: 0,
    log: [{ reason: 'configured topics changed; preview again' }],
  })
  expect(await run(execute)).toMatchObject({
    created: 1,
    log: [{ eventId: key, ante: 175 }],
  })
})
it('only previews and executes the replacement in a mixed forced selection', async () => {
  const fresh = 'bdl:nba:1'
  const replacement = 'bdl:nba:2'
  schedule.mockResolvedValue([game(1), game(2)])
  jest
    .mocked(canceledMajorContractIds)
    .mockImplementation(async (_tx, id) =>
      id === replacement ? ['original'] : []
    )
  const scope = {
    operator: true as const,
    force: true,
    keys: [fresh, replacement],
    competitionId: firstPhase('nba').competitionId,
  }
  const skipped = {
    eventId: fresh,
    status: 'skipped',
    reason: 'no canceled market to replace',
  }
  const preview = await run({ ...scope, dryRun: true })
  expect(preview).toMatchObject({
    created: 0,
    wouldCreate: 1,
    skipped: 1,
    log: [
      skipped,
      {
        eventId: replacement,
        status: 'dry-run',
        confirmation: { canceledContractIds: ['original'] },
      },
    ],
  })
  expect(preview.log[0].confirmation).toBeUndefined()
  expect(save).not.toHaveBeenCalled()

  // An earlier approval for the first game no longer has a matching canceled market.
  const execute = await run({
    ...scope,
    maxAntes: { [fresh]: 175, [replacement]: 175 },
    confirmations: {
      [fresh]: {
        awayId: 20,
        homeId: 10,
        startTime: Date.parse(game(1).startTime!),
        canceledContractIds: ['previously-seen'],
      },
      [replacement]: preview.log[1].confirmation!,
    },
  })
  expect(execute).toMatchObject({
    created: 1,
    skipped: 1,
    errors: 0,
    log: [
      skipped,
      {
        eventId: replacement,
        status: 'created',
        contractId: 'created-' + replacement,
      },
    ],
  })
})

it('binds force to the canceled contracts seen at preview; a later N/A requires a fresh explicit approval', async () => {
  const key = 'bdl:nba:1'
  const scope = {
    operator: true as const,
    force: true,
    keys: [key],
    competitionId: firstPhase('nba').competitionId,
  }
  const history = jest
    .mocked(canceledMajorContractIds)
    .mockResolvedValue(['original'])
  const preview = await run({ ...scope, dryRun: true })
  expect(save).not.toHaveBeenCalled()
  expect(preview.log[0].confirmation?.canceledContractIds).toEqual(['original'])
  const execute = {
    ...scope,
    maxAntes: { [key]: 175 },
    confirmations: { [key]: preview.log[0].confirmation! },
  }
  expect(await run(execute)).toMatchObject({ created: 1 })
  history.mockResolvedValue(['original', 'replacement'])
  expect(await run(execute)).toMatchObject({
    created: 0,
    skipped: 1,
    log: [{ reason: 'game or canceled markets changed; preview again' }],
  })
  const second = await run({ ...scope, dryRun: true })
  expect(second.log[0].confirmation?.canceledContractIds).toEqual([
    'original',
    'replacement',
  ])
  expect(
    await run({
      ...execute,
      confirmations: { [key]: second.log[0].confirmation! },
    })
  ).toMatchObject({ created: 1 })
})
it('one missing selected game has one receipt even when an unrelated odds read fails', async () => {
  odds.mockRejectedValueOnce(new Error('unavailable'))
  expect(
    await run({ operator: true, keys: ['bdl:nba:99'], dryRun: true })
  ).toMatchObject({
    skipped: 1,
    errors: 0,
    created: 0,
    log: [
      {
        eventId: 'bdl:nba:99',
        reason: 'selected game missing from current slate',
      },
    ],
  })
  expect(save).not.toHaveBeenCalled()
})

describe('Sports Admin manual runs', () => {
  const nbaOff = () => ({ [calendarPhaseKey(firstPhase('nba'))]: false })
  it('previews a switched-off league as switching it on would, without funding', async () => {
    const off = nbaOff()
    switches.mockResolvedValue(off)
    const preview = await run({ manual: true, dryRun: true, role: 'api' })
    expect(preview).toMatchObject({ wouldCreate: 1, created: 0, errors: 0 })
    expect(preview.log[0]).toMatchObject({
      eventId: bdlEventId('nba', 1),
      status: 'dry-run',
      ante: 175,
      startTime: initial + DAY_MS + 1000,
    })
    expect(save).not.toHaveBeenCalled()
    expect(requireBdlCreationBudget).not.toHaveBeenCalled()
    expect(jest.mocked(inspectBdlCreationBudget)).toHaveBeenCalledTimes(1)
    // The provider gate allows this league for this request only.
    const options = jest.mocked(createBdlClient).mock.calls[0][0]!
    expect(options.role).toBe('api')
    expect(await options.isLeagueEnabled!('nba')).toBe(true)
    expect(await options.isLeagueEnabled!('mlb')).toBe(false)
    // The switch rows read are never changed, so the job still sees it off.
    expect(off).toEqual(nbaOff())
    schedule.mockClear()
    expect((await run({ dryRun: true })).log).toEqual([])
    expect((await run()).log).toEqual([])
    expect((await runMajorCreation({}, { pg: db, clock })).log).toEqual([])
    expect(schedule).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })
  it('creates selected games of a switched-off league through the same funding transaction, once', async () => {
    switches.mockResolvedValue(nbaOff())
    schedule.mockResolvedValue([game(1), game(2)])
    const created = new Set<string>()
    save.mockImplementation(async (_, __, params, opts) => {
      // createSportsContract refuses a second market for the event in its own
      // transaction, under the same locks, before choosing an ante.
      if (created.has(params.sportsEventId))
        throw new SportsMarketAlreadyExistsError('c-' + params.sportsEventId)
      await opts!.chooseAnte!(
        {} as Parameters<NonNullable<NonNullable<typeof opts>['chooseAnte']>>[0]
      )
      created.add(params.sportsEventId)
      return { id: 'c-' + params.sportsEventId } as Awaited<
        ReturnType<typeof save>
      >
    })
    const key = bdlEventId('nba', 1)
    const first = await run({ manual: true, keys: [key], role: 'api' })
    expect(first).toMatchObject({ created: 1, skipped: 0, errors: 0 })
    expect(first.log).toEqual([
      expect.objectContaining({
        eventId: key,
        status: 'created',
        contractId: 'c-' + key,
        ante: 175,
      }),
    ])
    // Same ante, budgets, opening line rules and lead window as the job.
    expect(requireBdlCreationBudget).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        leagueKey: 'nba',
        expectedBaseAnte: 175,
        ante: 175,
        limits: settings('nba').limits,
      })
    )
    expect(save.mock.calls[0][3]).toMatchObject({
      minLeadMs: BDL_MIN_CREATION_LEAD_MS,
    })
    expect(save.mock.calls[0][2]).toMatchObject({
      sportsEventId: key,
      openingLineSource: expect.any(String),
      liquidityTier: expect.any(Number),
    })
    const again = await run({ manual: true, keys: [key], role: 'api' })
    expect(again).toMatchObject({ created: 0, skipped: 1 })
    expect(again.log[0]).toMatchObject({
      status: 'skipped',
      reason: 'market already exists',
      contractId: 'c-' + key,
    })
    expect(created).toEqual(new Set([key]))
    expect(save).toHaveBeenCalledTimes(2)
  })
  it('holds a selected game whose ante rose above the previewed ceiling', async () => {
    switches.mockResolvedValue(nbaOff())
    const key = bdlEventId('nba', 1)
    const select = (max: number) =>
      run({ manual: true, keys: [key], maxAntes: { [key]: max } })
    expect((await select(174)).log[0]).toMatchObject({
      status: 'skipped',
      reason: 'ante exceeds confirmed maximum; preview again',
    })
    expect((await select(175)).log[0]).toMatchObject({
      status: 'created',
      ante: 175,
    })
  })
  it('holds a selected game exactly as the job would', async () => {
    switches.mockResolvedValue(nbaOff())
    const key = bdlEventId('nba', 1)
    existing.mockResolvedValueOnce({ id: 'odds-locked' })
    expect(
      (await run({ manual: true, dryRun: true, keys: [key] })).log[0]
    ).toMatchObject({ status: 'skipped', reason: 'market already exists' })
    jest
      .mocked(inspectBdlCreationBudget)
      .mockResolvedValueOnce({ ...healthy, reason: 'league-daily-cap' })
    expect(
      (await run({ manual: true, dryRun: true, keys: [key] })).log[0]
    ).toMatchObject({ status: 'skipped', reason: 'league-daily-cap' })
    clock.now.mockReturnValue(initial + DAY_MS)
    expect(
      (await run({ manual: true, dryRun: true, keys: [key] })).log[0]
    ).toMatchObject({ status: 'skipped', reason: 'outside creation window' })
    expect(save).not.toHaveBeenCalled()
  })
  it('needs one league, and a real manual run needs selected games', async () => {
    await expect(
      runMajorCreation({ manual: true, dryRun: true }, { pg: db, clock })
    ).rejects.toThrow('one league')
    await expect(run({ manual: true })).rejects.toThrow('only selected')
    await expect(run({ manual: true, keys: [] })).rejects.toThrow(
      'only selected'
    )
    expect(switches).not.toHaveBeenCalled()
    expect(createBdlClient).not.toHaveBeenCalled()
  })
  it('says when a league has no season in the creation window', async () => {
    const league = MONEYLINE_LEAGUES.find(
      (key) =>
        !calendarEntriesOverlapping(
          initial,
          initial + BDL_LEAGUES[key].maxLeadDays * DAY_MS
        ).some((p) => p.provider === 'bdl' && p.bdlLeagueKey === key)
    )!
    expect(league).toBeDefined()
    expect((await run({ league, manual: true, dryRun: true })).log).toEqual([
      expect.objectContaining({
        eventId: null,
        status: 'skipped',
        reason: 'no season in the creation window',
      }),
    ])
    expect(createBdlClient).not.toHaveBeenCalled()
  })
})
