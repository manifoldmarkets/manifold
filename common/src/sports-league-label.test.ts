import { isSportsBdlEnabled } from './bdl/rollout'
jest.mock('./bdl/rollout', () => ({ isSportsBdlEnabled: jest.fn(() => true) }))
import { SPORTS_CALENDAR } from './sports-calendar'
import { SPORT_CATEGORIES } from './sports-schedule'
import { MANIFOLD_SPORTS_USER_IDS } from './sports'
import {
  getSportsLeagueLabel,
  leagueForParam,
  sportsLeagueForSlug,
  sportsNavigationLeague,
  sportsLeagueHref,
  LEAGUE_LABEL_ODDS_KEYS,
} from './sports-league-label'

const sports = MANIFOLD_SPORTS_USER_IDS[0]

it('scopes official games across feeds without trusting an unverified league field', () => {
  const odds = { creatorId: sports, sportsEventId: 'odds:basketball_nba:one' }
  expect(sportsNavigationLeague(odds)).toBe('nba')
  expect(
    sportsNavigationLeague({ ...odds, sportsProvider: 'bdl' })
  ).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...odds, sportsLeagueKey: 'nhl' })
  ).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...odds, sportsFixture: true })
  ).toBeUndefined()
  expect(sportsNavigationLeague({ ...odds, creatorId: 'fan' })).toBeUndefined()
  const exhibition = {
    creatorId: sports,
    sportsEventId: 'exhibition-1',
    sportsLeague: 'ATP',
    sportsLeagueKey: 'atp' as const,
  }
  expect(sportsNavigationLeague(exhibition, ['atp'])).toBe('atp')
  expect(sportsNavigationLeague(exhibition, [])).toBeUndefined()
  expect(sportsNavigationLeague(exhibition, ['atp', 'wta'])).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...exhibition, sportsLeague: 'WTA' }, ['atp'])
  ).toBeUndefined()
})

it.each([
  ['UEFA Champions League', 'ucl'],
  ['Premier League', 'epl'],
  ['FIFA World Cup', 'fifa/worldcup'],
])('reads canonical football-data matches in %s', (name, key) => {
  const market = {
    creatorId: sports,
    sportsEventId: 'fd-537327',
    sportsLeague: name,
  }
  expect(sportsNavigationLeague(market)).toBe(key)
  expect(
    sportsNavigationLeague({ ...market, sportsLeagueKey: 'nba' })
  ).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...market, sportsProvider: 'odds' })
  ).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...market, creatorId: 'fan' })
  ).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...market, sportsEventId: 'fd-00' })
  ).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...market, sportsEventId: 'unknown:1' })
  ).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...market, sportsLeague: 'Unverified league' })
  ).toBeUndefined()
  expect(sportsNavigationLeague({ ...market, sportsEventId: '537327' })).toBe(
    key === 'fifa/worldcup' ? key : undefined
  )
})

it('revalidates a verified optional league against the hydrated public topic slugs', () => {
  const market = {
    creatorId: sports,
    sportsEventId: 'exhibition-2',
    sportsLeague: 'CBB',
    sportsLeagueKey: 'cbb' as const,
  }
  const league = (...slugs: string[]) =>
    sportsNavigationLeague(market, slugs.map(sportsLeagueForSlug))
  expect(league('sports-default', 'college-baseball')).toBe('cbb')
  expect(league('sports-default')).toBeUndefined()
  expect(league('college-baseball', 'nba')).toBeUndefined()
  expect(league('nba')).toBeUndefined()
  expect(
    sportsNavigationLeague({ ...market, creatorId: 'fan' }, ['cbb'])
  ).toBeUndefined()
})

describe('getSportsLeagueLabel', () => {
  it('labels an @ManifoldSports game market by its sport key', () => {
    expect(
      getSportsLeagueLabel({
        creatorId: sports,
        sportsEventId: 'odds:americanfootball_nfl:abc',
        sportsLeague: 'NFL',
      })
    ).toBe('NFL')
    // Every soccer league has sportsLeague 'Soccer'; the key tells them apart.
    expect(
      getSportsLeagueLabel({
        creatorId: MANIFOLD_SPORTS_USER_IDS[1],
        sportsEventId: 'odds:soccer_epl:abc',
        sportsLeague: 'Soccer',
      })
    ).toBe('EPL')
  })

  it('names college games the way the /sports chips do', () => {
    const chip = (key: string) =>
      SPORT_CATEGORIES.find((c) => c.key === key)?.label
    const label = (sportKey: string) =>
      getSportsLeagueLabel({
        creatorId: sports,
        sportsEventId: `odds:${sportKey}:abc`,
      })
    expect(label('americanfootball_ncaaf')).toBe(chip('ncaaf'))
    expect(label('basketball_ncaab')).toBe(chip('ncaab'))
  })

  it('labels the older football-data World Cup markets WC26', () => {
    expect(
      getSportsLeagueLabel({
        creatorId: sports,
        sportsEventId: '537327',
        sportsLeague: 'FIFA World Cup',
      })
    ).toBe('WC26')
  })

  it('labels the F1 session and title markets F1', () => {
    const label = (sportsEventId: string) =>
      getSportsLeagueLabel({
        creatorId: sports,
        sportsEventId,
        sportsLeague: 'Formula 1',
      })
    expect(label('bdl-f1:374:1869')).toBe('F1')
    expect(label('bdl-f1-title:2027:drivers')).toBe('F1')
    expect(label('bdl-f1-title:2027:constructors')).toBe('F1')
    // An id that isn't the pipeline's shape gets no label.
    expect(label('bdl-f1:374')).toBeUndefined()
    expect(label('bdl-f1-title:2027:fastest-lap')).toBeUndefined()
    expect(
      getSportsLeagueLabel({
        creatorId: 'someone',
        sportsEventId: 'bdl-f1:374:1869',
        sportsLeague: 'Formula 1',
      })
    ).toBeUndefined()
  })

  it("doesn't label a market someone else made with sports fields", () => {
    expect(
      getSportsLeagueLabel({
        creatorId: 'someone',
        sportsEventId: 'odds:americanfootball_nfl:abc',
        sportsLeague: 'NFL',
      })
    ).toBeUndefined()
  })

  it("doesn't label a non-game market or an unknown sport key", () => {
    expect(getSportsLeagueLabel({ creatorId: sports })).toBeUndefined()
    expect(
      getSportsLeagueLabel({
        creatorId: sports,
        sportsEventId: 'odds:cricket_ipl:abc',
      })
    ).toBeUndefined()
  })

  it.each(['nba', 'wnba', 'mlb', 'nhl', 'nfl'] as const)(
    'links %s games by event identity',
    (league) => {
      const game = {
        creatorId: sports,
        sportsEventId: 'bdl:' + league + ':22',
        sportsLeagueKey: league,
        sportsLeague: 'Other',
      }
      expect(getSportsLeagueLabel(game)).toBe(league.toUpperCase())
      expect(sportsLeagueHref(game)).toBe('/sports/' + league)
      expect(
        getSportsLeagueLabel({ ...game, sportsProvider: 'odds' })
      ).toBeUndefined()
      expect(
        getSportsLeagueLabel({ ...game, sportsFixture: true })
      ).toBeUndefined()
      expect(
        getSportsLeagueLabel({ ...game, creatorId: 'visitor' })
      ).toBeUndefined()
    }
  )

  it('rejects conflicting league identities and keeps legacy dashboard links', () => {
    expect(
      getSportsLeagueLabel({
        creatorId: sports,
        sportsEventId: 'bdl:nhl:22',
        sportsLeagueKey: 'nba',
      })
    ).toBeUndefined()
    for (const sportsEventId of ['fd-537327', 'legacy-1'])
      expect(
        sportsLeagueHref({
          creatorId: sports,
          sportsLeague: 'FIFA World Cup',
          sportsEventId,
        })
      ).toBe('/sports/world-cup-2026')
  })

  it("links a badge to the league's one URL, as the league rows do", () => {
    const link = (sportsEventId: string, rest = {}) =>
      sportsLeagueHref({ creatorId: sports, sportsEventId, ...rest })
    // College baseball lists under Baseball, not under no sport at all.
    expect(link('bdl:cbb:22', { sportsLeagueKey: 'cbb' })).toBe(
      '/sports/baseball?league=cbb'
    )
    expect(link('odds:soccer_epl:abc')).toBe('/sports/soccer?league=epl')
    expect(link('odds:soccer_uefa_champs_league:abc')).toBe(
      '/sports/soccer?league=ucl'
    )
    expect(link('bdl:ncaaw:22', { sportsLeagueKey: 'ncaaw' })).toBe(
      '/sports/wncaab'
    )
    expect(link('bdl-f1:17:22')).toBe('/sports/f1')
    expect(link('odds:basketball_nba:abc')).toBe('/sports/nba')
  })

  it('reads a league from its key, a name or an alias', () => {
    expect(leagueForParam('ufc')).toBe('mma')
    expect(leagueForParam('CS2')).toBe('cs')
    expect(leagueForParam('Premier League')).toBe('epl')
    expect(leagueForParam('wncaab')).toBe('ncaaw')
    expect(leagueForParam('fifa/worldcup')).toBe('fifa/worldcup')
    expect(leagueForParam('constructor')).toBeUndefined()
    expect(leagueForParam('toString')).toBeUndefined()
  })

  it('has a label for every sport key on the calendar', () => {
    const keys = SPORTS_CALENDAR.flatMap((e) => (e.oddsKey ? [e.oddsKey] : []))
    expect(keys.filter((k) => !LEAGUE_LABEL_ODDS_KEYS.includes(k))).toEqual([])
  })
})

it('uses the original Odds, World Cup and F1 badges and destinations with rollout off', () => {
  jest.mocked(isSportsBdlEnabled).mockReturnValue(false)
  try {
    const owner = { creatorId: MANIFOLD_SPORTS_USER_IDS[0] }
    for (const [sportsEventId, sportsLeague, label, href] of [
      ['odds:americanfootball_nfl:abc', 'NFL', 'NFL', '/sports/nfl'],
      ['fd-537327', 'FIFA World Cup', 'WC26', '/sports/world-cup-2026'],
      ['bdl-f1:17:22', 'Formula 1', 'F1', '/sports/f1'],
    ]) {
      const contract = { ...owner, sportsEventId, sportsLeague }
      expect(getSportsLeagueLabel(contract)).toBe(label)
      expect(sportsLeagueHref(contract)).toBe(href)
    }
    expect(
      getSportsLeagueLabel({ ...owner, sportsEventId: 'bdl:nba:22' })
    ).toBeUndefined()
  } finally {
    jest.mocked(isSportsBdlEnabled).mockReturnValue(true)
  }
})
