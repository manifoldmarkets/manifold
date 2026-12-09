import { API } from './api/schema'
import {
  leaderboardBoardsForMarket,
  leaderboardFamilyForMarket,
  leaderboardSportForMarket,
  topicBoardKey,
} from './sports-leaderboards'
import {
  buildSportsIndex,
  SPORT_CATEGORIES,
  SPORTS_DEFAULT_GROUP_ID,
} from './sports-schedule'

describe('leaderboardSportForMarket', () => {
  const nfl = 'TNQwmbE5p6dnKx2e6Qlp'
  const sportsBetting = 'b3ll9Ch9rdbcrTRAbjUf'
  const index = buildSportsIndex(
    [
      {
        id: 'cycling',
        slug: 'road-bicycle-racing',
        name: '🚲  Cycling',
        totalMembers: 10,
      },
      {
        id: 'tdf',
        slug: 'tour-de-france',
        name: 'Tour de France',
        totalMembers: 2,
      },
      {
        id: sportsBetting,
        slug: 'sports-betting',
        name: 'Sports Betting',
        totalMembers: 5,
      },
    ],
    [
      { parentId: SPORTS_DEFAULT_GROUP_ID, childId: 'cycling' },
      { parentId: 'cycling', childId: 'tdf' },
      { parentId: SPORTS_DEFAULT_GROUP_ID, childId: sportsBetting },
    ]
  )
  const sportOf = (groupIds: string[], sportsLeague?: string) =>
    leaderboardSportForMarket({ groupIds, sportsLeague }, index)

  it('counts a market toward the sport it shows under', () => {
    expect(sportOf([SPORTS_DEFAULT_GROUP_ID, nfl])).toBe('nfl')
    expect(sportOf(['tdf'])).toBe('road-bicycle-racing')
    // The pipelines' league wins over the topics, as on the game cards.
    expect(sportOf([SPORTS_DEFAULT_GROUP_ID], 'NBA')).toBe('nba')
  })

  it('counts a market with no sport toward All only', () => {
    expect(sportOf([SPORTS_DEFAULT_GROUP_ID])).toBeUndefined()
    expect(sportOf([sportsBetting])).toBeUndefined()
    expect(sportOf([])).toBeUndefined()
  })

  const boardsOf = (groupIds: string[]) =>
    leaderboardBoardsForMarket({ groupIds }, index)

  it("counts a market toward its topic's board as well", () => {
    expect(boardsOf(['tdf'])).toEqual([
      'all',
      'road-bicycle-racing',
      topicBoardKey('tdf'),
    ])
    // A sport's main topic has the sport's board, not a topic board.
    expect(boardsOf(['cycling'])).toEqual(['all', 'road-bicycle-racing'])
    expect(boardsOf([sportsBetting, 'tdf'])).toEqual([
      'all',
      'road-bicycle-racing',
      topicBoardKey(sportsBetting),
      topicBoardKey('tdf'),
    ])
    expect(boardsOf([])).toEqual(['all'])
  })

  it('counts a market toward the board of each topic above its own', () => {
    const nested = buildSportsIndex(
      [
        {
          id: 'cycling',
          slug: 'road-bicycle-racing',
          name: 'Cycling',
          totalMembers: 9,
        },
        {
          id: 'tours',
          slug: 'grand-tours',
          name: 'Grand tours',
          totalMembers: 3,
        },
        {
          id: 'tdf',
          slug: 'tour-de-france',
          name: 'Tour de France',
          totalMembers: 2,
        },
      ],
      [
        { parentId: SPORTS_DEFAULT_GROUP_ID, childId: 'cycling' },
        { parentId: 'cycling', childId: 'tours' },
        { parentId: 'tours', childId: 'tdf' },
      ]
    )
    expect(leaderboardBoardsForMarket({ groupIds: ['tdf'] }, nested)).toEqual([
      'all',
      'road-bicycle-racing',
      topicBoardKey('tours'),
      topicBoardKey('tdf'),
    ])
  })
})

describe('family boards', () => {
  const index = buildSportsIndex([], [])
  const topic = (sport: string) =>
    SPORT_CATEGORIES.find((s) => s.key === sport)?.groupIds[0] ?? 'missing'
  const boardsOf = (market: Parameters<typeof leaderboardBoardsForMarket>[0]) =>
    leaderboardBoardsForMarket(market, index)

  it("counts a market toward its sport's family as well", () => {
    expect(boardsOf({ groupIds: [topic('nba')] })).toEqual([
      'all',
      'nba',
      'basketball',
    ])
    expect(boardsOf({ groupIds: [topic('wnba')] })).toEqual([
      'all',
      'wnba',
      'basketball',
    ])
    expect(boardsOf({ groupIds: [topic('ncaaf')] })).toEqual([
      'all',
      'ncaaf',
      'football',
    ])
    expect(boardsOf({ groupIds: [topic('mlb')] })).toEqual([
      'all',
      'mlb',
      'baseball',
    ])
    expect(boardsOf({ groupIds: [topic('nhl')] })).toEqual([
      'all',
      'nhl',
      'hockey',
    ])
    expect(boardsOf({ groupIds: [], sportsLeague: 'Formula 1' })).toEqual([
      'all',
      'f1',
      'racing',
    ])
  })

  it('keeps one board where the family is the sport', () => {
    expect(boardsOf({ groupIds: [topic('football')] })).toEqual([
      'all',
      'football',
    ])
    expect(boardsOf({ groupIds: [], sportsLeague: 'Basketball' })).toEqual([
      'all',
      'basketball',
    ])
    expect(boardsOf({ groupIds: [topic('soccer')] })).toEqual(['all', 'soccer'])
  })

  it('files a College Baseball game under Baseball by its league', () => {
    expect(
      boardsOf({ groupIds: [SPORTS_DEFAULT_GROUP_ID], sportsLeagueKey: 'cbb' })
    ).toEqual(['all', 'baseball'])
    expect(
      leaderboardFamilyForMarket({ groupIds: [SPORTS_DEFAULT_GROUP_ID] }, index)
    ).toBeUndefined()
    // A key that isn't a league changes nothing.
    expect(
      boardsOf({
        groupIds: [SPORTS_DEFAULT_GROUP_ID],
        sportsLeagueKey: 'not-a-league',
      })
    ).toEqual(['all'])
  })

  it("goes by a pipeline market's league before its topics", () => {
    // A CS2 series tagged with Sports alone: Esports, as on its game card.
    expect(
      boardsOf({
        groupIds: [SPORTS_DEFAULT_GROUP_ID],
        sportsLeague: 'CS2',
        sportsLeagueKey: 'cs',
      })
    ).toEqual(['all', 'esports'])
    expect(
      boardsOf({
        groupIds: [SPORTS_DEFAULT_GROUP_ID],
        sportsLeagueKey: 'ncaaw',
      })
    ).toEqual(['all', 'wncaab', 'basketball'])
    // College Baseball's league sport is Other, whatever topic it's in.
    expect(
      boardsOf({ groupIds: [topic('mlb')], sportsLeagueKey: 'cbb' })
    ).toEqual(['all', 'baseball'])
  })

  it('files markets as the older schedule does while the sports navigation is off', () => {
    const off = (market: Parameters<typeof leaderboardBoardsForMarket>[0]) =>
      leaderboardBoardsForMarket(market, index, undefined, {
        navigation: false,
      })
    // No family boards.
    expect(off({ groupIds: [topic('nba')] })).toEqual(['all', 'nba'])
    expect(off({ groupIds: [topic('football')] })).toEqual(['all', 'football'])
    // No league sports: a Sports-only CS2 series has no sport there.
    expect(
      off({
        groupIds: [SPORTS_DEFAULT_GROUP_ID],
        sportsLeague: 'CS2',
        sportsLeagueKey: 'cs',
      })
    ).toEqual(['all'])
  })

  it('accepts the family keys in the leaderboards request', () => {
    for (const sport of [
      'basketball',
      'football',
      'baseball',
      'hockey',
      'racing',
    ])
      expect(API['sports-leaderboards'].props.parse({ sport })).toEqual({
        sport,
      })
  })
})
