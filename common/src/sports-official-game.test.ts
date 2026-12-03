import { Answer } from './answer'
import { Contract } from './contract'
import { MANIFOLD_SPORTS_USER_IDS } from './sports'
import { toOfficialGame } from './sports-official-game'

const now = Date.UTC(2026, 10, 21, 15)
const answers = [
  { id: 'away', text: 'Port City', index: 0, prob: 0.4, shortText: 'OLD' },
  { id: 'home', text: 'Lake City', index: 1, prob: 0.6, shortText: 'OLD' },
] as Answer[]
const market = {
  id: 'local-market',
  slug: 'local-game',
  creatorId: MANIFOLD_SPORTS_USER_IDS[0],
  sportsProvider: 'bdl',
  sportsEventId: 'bdl:nba:123',
  sportsLeagueKey: 'nba',
  sportsMarketType: 'moneyline',
  sportsLeague: 'Basketball',
  sportsHomeTeam: 'Lake City',
  sportsAwayTeam: 'Port City',
  sportsHomeTeamId: '17',
  sportsAwayTeamId: '9',
  mechanism: 'cpmm-multi-2',
  outcomeType: 'MULTIPLE_CHOICE',
  sportsStartTimestamp: new Date(now - 60_000).toISOString(),
  closeTime: now + 2 * 60_000,
}
const project = (data: Record<string, unknown>, rows = answers) =>
  toOfficialGame(
    { ...market, ...data } as unknown as Contract,
    rows,
    [],
    undefined,
    now
  )

it('keeps provider entrants, answer IDs and ID-keyed codes through team renames', () => {
  const renamed = answers.map((a) => ({ ...a, text: 'renamed-' + a.id }))
  expect(project({}, renamed)).toMatchObject({
    id: 'local-market',
    sportsEventId: 'bdl:nba:123',
    league: 'NBA',
    sport: 'nba',
    sportsLeagueKey: 'nba',
    home: { answerId: 'home', entrantId: '17', shortName: 'MIL' },
    away: { answerId: 'away', entrantId: '9', shortName: 'DET' },
  })
})

it('keeps unknown kickoffs out of live polling until an observation arrives', () => {
  expect(project({ sportsStartKnown: false })).toMatchObject({
    kickoffKnown: false,
    status: 'upcoming',
    startTime: market.closeTime,
  })
  expect(
    project({
      sportsStartKnown: false,
      sportsLiveStatus: 'in_progress',
      sportsHomeScore: 0,
      sportsAwayScore: 7,
      sportsLivePeriod: 2,
      sportsLiveClock: '0:00',
    })
  ).toMatchObject({
    kickoffKnown: false,
    status: 'live',
    gameState: 'live',
    period: 2,
    clock: '0:00',
    liveScore: { home: 0, away: 7, period: 2, clock: '0:00' },
  })
})

it('distinguishes a provider cancellation from an actual N/A and clears stale scoring', () => {
  const stale = {
    sportsHomeScore: 0,
    sportsAwayScore: 0,
    sportsLivePeriod: 4,
    sportsLiveDetail: { periodScores: [{ home: 0, away: 0 }] },
  }
  const observed = project({ ...stale, sportsLiveStatus: 'canceled' })
  expect(observed).toMatchObject({
    gameState: 'canceled',
    isResolved: false,
    winnerAnswerId: null,
    finalScore: null,
    liveScore: null,
  })
  expect(observed?.isCanceled).toBeUndefined()
  const voided = project(
    { ...stale, sportsLiveStatus: 'FINAL', resolution: 'CANCEL' },
    [{ ...answers[0], resolution: 'YES' }, answers[1]]
  )
  expect(voided).toMatchObject({
    isCanceled: true,
    isResolved: true,
    gameState: 'canceled',
    status: 'finished',
    winnerAnswerId: null,
    liveScore: null,
    finalScore: null,
  })
  expect(voided?.scoreboard).toBeUndefined()
  expect(voided?.period).toBeUndefined()
})

it('shows the actual final score during settlement and only the allowlisted public details', () => {
  const game = project({
    sportsLiveStatus: 'FINAL',
    sportsHomeScore: 0,
    sportsAwayScore: 2,
    sportsLiveDetail: {
      periodScores: [{ home: 0, away: 2, internal: 'PRIVATE' }],
      vendor: 'PRIVATE',
    },
    sportsAttentionReason: 'PRIVATE',
    openingLineVendors: ['PRIVATE'],
    sportsScoreUpdatedTime: now - 10000,
  })
  expect(game).toMatchObject({
    gameState: 'settling',
    isResolved: false,
    finalScore: { home: 0, away: 2 },
    scoreUpdatedTime: now - 10000,
    scoreboard: { periodScores: [{ home: 0, away: 2 }] },
  })
  expect(JSON.stringify(game)).not.toContain('PRIVATE')
})

it.each([
  { sportsEventId: 'bdl-f1:123:456' },
  { sportsProvider: 'odds' },
  { sportsMarketType: 'prop' },
  { sportsFixture: true },
  { sportsLeagueKey: 'nhl' },
  { creatorId: 'ordinary-user' },
  // A field market (a tournament winner) is not a game.
  { sportsEventId: 'bdl:pga:123', sportsLeagueKey: 'pga' },
])('excludes unrelated or unofficial BDL markets %o', (fields) =>
  expect(project(fields)).toBeNull()
)

it('does not publish an old in-progress score as a final score after a BDL resolution', () => {
  const row = project({
    resolution: 'home',
    sportsLiveStatus: 'IN_PROGRESS',
    sportsHomeScore: 0,
    sportsAwayScore: 1,
  })
  expect(row).toMatchObject({
    isResolved: true,
    winnerAnswerId: 'home',
    finalScore: null,
    liveScore: null,
  })
  expect(
    project({
      resolution: 'home',
      sportsLiveStatus: 'FINAL',
      sportsHomeScore: 2,
      sportsAwayScore: 1,
    })
  ).toMatchObject({ winnerAnswerId: 'home', finalScore: { home: 2, away: 1 } })
})

it.each([
  ['cs', 'CS2'],
  ['dota', 'Dota 2'],
  ['lol', 'LoL'],
  ['valorant', 'Valorant'],
])(
  'uses the existing two-team game card and native answer IDs for %s',
  (league, label) => {
    const game = project({
      sportsEventId: 'bdl:' + league + ':285',
      sportsLeagueKey: league,
      sportsLeague: label,
    })
    expect(game).toMatchObject({
      id: market.id,
      sport: 'esports',
      league: label,
      draw: null,
      home: { answerId: 'home', prob: 0.6 },
      away: { answerId: 'away', prob: 0.4 },
    })
  }
)

it.each(['FINISHED', 'FINAL', 'AWARDED'])(
  'shows a confirmed legacy %s score before native settlement only on the new navigation',
  (status) => {
    const legacy = {
      ...market,
      sportsProvider: undefined,
      sportsLeagueKey: undefined,
      sportsEventId: 'fd-537327',
      sportsLeague: 'FIFA World Cup',
      sportsLiveStatus: status,
      sportsHomeScore: 0,
      sportsAwayScore: 2,
    }
    const row = (overrides: Record<string, unknown>, enabled: boolean) =>
      toOfficialGame(
        { ...legacy, ...overrides } as unknown as Contract,
        answers,
        [],
        undefined,
        now,
        enabled
      )
    expect(row({}, true)).toMatchObject({
      gameState: 'settling',
      reportedFinal: true,
      isResolved: false,
      finalScore: { home: 0, away: 2 },
    })
    expect(row({}, false)?.finalScore).toBeNull()
    for (const score of [null, -1, NaN, Infinity])
      expect(row({ sportsHomeScore: score }, true)?.finalScore).toBeNull()
    expect(row({ resolution: 'CANCEL' }, true)?.finalScore).toBeNull()
    expect(row({ sportsLiveStatus: 'IN_PLAY' }, true)?.finalScore).toBeNull()
  }
)

it('gives a UFC fight a game row, with "Draw or no contest" as its third outcome', () => {
  const fight = [
    { id: 'lopes', text: 'Diego Lopes', index: 0, prob: 0.42 },
    { id: 'oliveira', text: 'Charles Oliveira', index: 1, prob: 0.56 },
    { id: 'nc', text: 'Draw or no contest', index: 2, prob: 0.02 },
  ] as Answer[]
  const game = project(
    {
      sportsEventId: 'bdl:mma:20426187:5106-11357',
      sportsLeagueKey: 'mma',
      sportsLeague: 'MMA',
      sportsHomeTeam: 'Charles Oliveira',
      sportsAwayTeam: 'Diego Lopes',
      sportsHomeTeamId: '5106',
      sportsAwayTeamId: '11357',
    },
    fight
  )
  expect(game).toMatchObject({
    sportsLeagueKey: 'mma',
    sport: 'mma',
    home: { answerId: 'oliveira', name: 'Charles Oliveira' },
    away: { answerId: 'lopes', name: 'Diego Lopes' },
    draw: { answerId: 'nc', prob: 0.02, label: 'Draw/NC' },
  })
  // Only UFC reads that answer as the third outcome.
  expect(
    project({}, [...answers, { ...fight[2], index: 2 }] as Answer[])
  ).toBeNull()
})

it('gives an ATP match a two-player game row with no draw', () => {
  const match = [
    { id: 'sinner', text: 'Jannik Sinner', index: 0, prob: 0.7 },
    { id: 'alcaraz', text: 'Carlos Alcaraz', index: 1, prob: 0.3 },
  ] as Answer[]
  const game = project(
    {
      sportsEventId: 'bdl:atp:555:1-2',
      sportsLeagueKey: 'atp',
      sportsLeague: 'ATP',
      sportsHomeTeam: 'Jannik Sinner',
      sportsAwayTeam: 'Carlos Alcaraz',
      sportsHomeTeamId: '1',
      sportsAwayTeamId: '2',
    },
    match
  )
  expect(game).toMatchObject({
    sportsLeagueKey: 'atp',
    home: { answerId: 'sinner' },
    away: { answerId: 'alcaraz' },
    draw: null,
  })
  // A field market (PGA) is still not a game.
  expect(
    project({ sportsEventId: 'bdl:pga:1', sportsLeagueKey: 'pga' }, match)
  ).toBeNull()
})

it('shows an esports series score live, and after payout from the result it was paid on', () => {
  const teams = [
    { id: 'navi', text: 'Natus Vincere', index: 0, prob: 0.6 },
    { id: 'onewin', text: '1w Team', index: 1, prob: 0.4 },
  ] as Answer[]
  const dota = {
    sportsEventId: 'bdl:dota:1131031',
    sportsLeagueKey: 'dota',
    sportsLeague: 'Dota 2',
    sportsAwayTeam: 'Natus Vincere',
    sportsHomeTeam: '1w Team',
    sportsAwayTeamId: '21',
    sportsHomeTeamId: '31',
  }
  const live = project(
    {
      ...dota,
      sportsLiveStatus: 'IN_PLAY',
      sportsAwayScore: 1,
      sportsHomeScore: 0,
      sportsLivePeriod: 2,
      sportsLiveMinute: null,
      sportsLiveUpdatedTime: now - 30_000,
    },
    teams
  )
  expect(live).toMatchObject({
    sport: 'esports',
    status: 'live',
    period: 2,
    away: { answerId: 'navi' },
    home: { answerId: 'onewin' },
    liveScore: { away: 1, home: 0, period: 2 },
    scoreUpdatedTime: null,
  })
  // The final write leaves the market's own scores null, as settlement
  // matches them; the series score comes from the official result.
  const final = {
    ...dota,
    sportsLiveStatus: 'FINISHED',
    sportsAwayScore: null,
    sportsHomeScore: null,
    sportsLivePeriod: 3,
    sportsLiveMinute: null,
    sportsLiveUpdatedTime: now - 30_000,
    sportsOfficialWinner: { kind: 'winner', id: 21, score: '2–1' },
    resolution: 'navi',
    isResolved: true,
  }
  expect(project(final, teams)?.finalScore).toEqual({ home: 1, away: 2 })
  expect(project({ ...final, resolution: undefined }, teams)?.finalScore).toBe(
    null
  )
  for (const sportsOfficialWinner of [
    // Paid to the other side, or a result that can't be placed or read.
    { kind: 'winner', id: 31, score: '2–1' },
    { kind: 'winner', id: 99, score: '2–1' },
    { kind: 'winner', id: 21 },
    { kind: 'winner', id: 21, score: '1–2' },
    { kind: 'winner', id: 21, score: '2-1' },
    { kind: 'cancel' },
    undefined,
  ])
    expect(
      project({ ...final, sportsOfficialWinner }, teams)?.finalScore
    ).toBeNull()
  // An accepted correction replaces the result, and the score follows it.
  expect(
    project(
      {
        ...final,
        resolution: 'onewin',
        sportsOfficialWinner: { kind: 'winner', id: 31, score: '2–0' },
      },
      teams
    )?.finalScore
  ).toEqual({ home: 2, away: 0 })
  expect(project({ ...final, resolution: 'CANCEL' }, teams)?.finalScore).toBe(
    null
  )
})
