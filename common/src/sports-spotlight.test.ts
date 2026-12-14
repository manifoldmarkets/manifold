import { raceSessionEvents, RaceWeekend } from './race-weekends'
import { ScheduleGame, ScheduleTeam } from './sports-schedule'
import {
  selectSpotlight,
  SPOTLIGHT_SIZE,
  SPOTLIGHT_SWAP_MARGIN,
  spotlightFamily,
  spotlightLabel,
} from './sports-spotlight'

const HOUR = 60 * 60 * 1000
const T0 = Date.UTC(2026, 11, 1, 18)

type Item = Pick<
  ScheduleGame,
  | 'id'
  | 'status'
  | 'volume'
  | 'startTime'
  | 'sport'
  | 'sportsLeagueKey'
  | 'navigationLeagueKey'
>
const item = (
  id: string,
  sport: string,
  volume: number,
  extra: Partial<Item> = {}
): Item => ({ id, sport, volume, status: 'upcoming', startTime: T0, ...extra })
const ids = (items: { id: string }[]) => items.map((i) => i.id)

describe('selectSpotlight', () => {
  it("takes each sport's most traded item, for the three busiest sports", () => {
    const items = [
      item('nba-small', 'nba', 100),
      item('nba-big', 'nba', 900),
      item('soccer', 'soccer', 500),
      item('mma', 'mma', 700),
      item('nhl', 'nhl', 50),
      item('tennis', 'tennis', 300),
    ]
    expect(ids(selectSpotlight(items))).toEqual(['nba-big', 'mma', 'soccer'])
    expect(SPOTLIGHT_SIZE).toBe(3)
  })

  it('counts sports as the navigation groups them', () => {
    // NBA and WNBA are both Basketball; F1 is Racing.
    const items = [
      item('nba', 'nba', 900),
      item('wnba', 'wnba', 800),
      item('ncaab', 'ncaab', 700),
      item('f1-quali', 'f1', 600),
      item('f1-race', 'f1', 650),
      item('nfl', 'nfl', 100),
    ]
    expect(ids(selectSpotlight(items))).toEqual(['nba', 'f1-race', 'nfl'])
    expect(spotlightFamily(item('x', 'f1', 0))).toBe('racing')
    // A league can move a game: college baseball filed under 'other'.
    expect(
      spotlightFamily(item('x', 'other', 0, { navigationLeagueKey: 'cbb' }))
    ).toBe('baseball')
  })

  it('counts an F1 session as Racing beside the games', () => {
    const weekend: RaceWeekend = {
      id: 'bdl-f1:374',
      sport: 'f1',
      name: '2026 Abu Dhabi Grand Prix',
      startTime: T0,
      status: 'upcoming',
      sessions: [1, 2].map((sessionId) => ({
        sessionId,
        label: sessionId === 1 ? 'Qualifying' : 'Race',
        startTime: T0 + sessionId * HOUR,
        closeTime: T0 + sessionId * HOUR,
        status: 'upcoming' as const,
        markets: [
          {
            id: `m${sessionId}`,
            slug: `m${sessionId}`,
            creatorUsername: 'ManifoldSports',
            question: '',
            marketType: 'winner' as const,
            label: 'Winner',
            isResolved: false,
            leaders: [],
            answerCount: 0,
            volume: sessionId * 1000,
          },
        ],
      })),
    }
    const sessions = raceSessionEvents([weekend])
    const picked = selectSpotlight([
      ...sessions,
      item('nba', 'nba', 1500),
      item('soccer', 'soccer', 10),
    ])
    expect(ids(picked)).toEqual(['bdl-f1:374:2', 'nba', 'soccer'])
  })

  it('leaves out finished items, and shows fewer with fewer sports', () => {
    expect(selectSpotlight([])).toEqual([])
    expect(
      ids(
        selectSpotlight([
          item('done', 'mma', 5000, { status: 'finished' }),
          item('nba', 'nba', 10),
          item('nba-2', 'nba', 20),
        ])
      )
    ).toEqual(['nba-2'])
    expect(
      ids(selectSpotlight([item('nba', 'nba', 10), item('nhl', 'nhl', 20)]))
    ).toEqual(['nhl', 'nba'])
  })

  it('breaks volume ties live first, then by the earlier start', () => {
    const items = [
      item('later', 'nba', 100, { startTime: T0 + HOUR }),
      item('earlier', 'nba', 100),
      item('live', 'nba', 100, { status: 'live', startTime: T0 + 2 * HOUR }),
    ]
    expect(ids(selectSpotlight(items))).toEqual(['live'])
    expect(ids(selectSpotlight(items.slice(0, 2)))).toEqual(['earlier'])
    // Sports rank by their item the same way.
    expect(
      ids(
        selectSpotlight([
          item('soccer', 'soccer', 100, { startTime: T0 + HOUR }),
          item('nhl', 'nhl', 100),
          item('mma', 'mma', 100, { status: 'live', startTime: T0 + HOUR }),
          item('nfl', 'nfl', 100, { startTime: T0 + 2 * HOUR }),
        ])
      )
    ).toEqual(['mma', 'nhl', 'soccer'])
  })

  it('treats a missing or broken volume as none', () => {
    expect(
      ids(
        selectSpotlight([
          item('nan', 'nba', NaN),
          item('neg', 'nhl', -5),
          item('one', 'mma', 1),
        ])
      )
    ).toEqual(['one', 'nan', 'neg'])
  })

  describe('stability', () => {
    const base = [
      item('nba', 'nba', 900),
      item('mma', 'mma', 700),
      item('soccer', 'soccer', 500),
      item('nhl', 'nhl', 400),
    ]
    const current = ['nba', 'mma', 'soccer']

    it('keeps the pick and its order across refreshes', () => {
      // Volumes move but the ranking within the three changes.
      const refreshed = [
        item('nba', 'nba', 900),
        item('mma', 'mma', 1700),
        item('soccer', 'soccer', 2500),
        item('nhl', 'nhl', 400),
      ]
      expect(ids(selectSpotlight(refreshed, current))).toEqual(current)
    })

    it('keeps an item when a busier one in its sport turns up', () => {
      const refreshed = [...base, item('nba-busier', 'nba', 5000)]
      expect(ids(selectSpotlight(refreshed, current))).toEqual(current)
    })

    it('keeps a sport another only just overtakes', () => {
      const close = 500 * (1 + SPOTLIGHT_SWAP_MARGIN)
      const refreshed = [...base.slice(0, 3), item('nhl', 'nhl', close)]
      expect(ids(selectSpotlight(refreshed, current))).toEqual(current)
    })

    it("swaps in a sport that clearly outranks the weakest, in that sport's place", () => {
      const refreshed = [
        item('nba', 'nba', 900),
        item('mma', 'mma', 700),
        item('soccer', 'soccer', 500),
        item('nhl', 'nhl', 800),
      ]
      expect(ids(selectSpotlight(refreshed, current))).toEqual([
        'nba',
        'mma',
        'nhl',
      ])
      // The weakest by its sport's best item: soccer's busier game keeps
      // soccer in, so MMA goes.
      expect(
        ids(
          selectSpotlight(
            [...refreshed, item('soccer-2', 'soccer', 750)],
            current
          )
        )
      ).toEqual(['nba', 'nhl', 'soccer'])
    })

    it('replaces an item that ended with the best sport not shown, in its place', () => {
      const refreshed = [
        item('nba', 'nba', 900),
        item('mma', 'mma', 700, { status: 'finished' }),
        item('soccer', 'soccer', 500),
        item('nhl', 'nhl', 400),
      ]
      expect(ids(selectSpotlight(refreshed, current))).toEqual([
        'nba',
        'nhl',
        'soccer',
      ])
      // Its sport's next item, when that sport still ranks.
      expect(
        ids(selectSpotlight([...refreshed, item('mma-2', 'mma', 450)], current))
      ).toEqual(['nba', 'mma-2', 'soccer'])
    })

    it('fills up when a sport comes on, and drops ids it no longer has', () => {
      expect(
        ids(selectSpotlight(base, ['nba', 'gone', 'soccer', 'mma']))
      ).toEqual(['nba', 'mma', 'soccer'])
      // Hockey stays: soccer is ahead of it, but not clearly.
      const more = [
        item('nhl', 'nhl', 400),
        item('nba', 'nba', 900),
        item('mma', 'mma', 700),
        item('soccer', 'soccer', 420),
      ]
      expect(ids(selectSpotlight(more, ['nhl']))).toEqual(['nhl', 'nba', 'mma'])
      // Clearly ahead, it takes hockey's place.
      expect(ids(selectSpotlight(base, ['nhl']))).toEqual([
        'soccer',
        'nba',
        'mma',
      ])
    })

    it('keeps one item per sport even if the last pick had two', () => {
      expect(
        ids(
          selectSpotlight(
            [...base, item('nba-2', 'nba', 100)],
            ['nba', 'nba-2', 'mma']
          )
        )
      ).toEqual(['nba', 'soccer', 'mma'])
    })
  })
})

describe('spotlightLabel', () => {
  const team = (name: string, shortName = name): ScheduleTeam => ({
    answerId: name,
    name,
    shortName,
    flag: '',
    imageUrl: null,
    color: null,
    prob: 0.5,
  })
  const game = (extra: Partial<ScheduleGame>): ScheduleGame => ({
    id: 'g',
    slug: 'g',
    creatorUsername: 'ManifoldSports',
    question: '',
    sport: 'nba',
    league: 'NBA',
    sportsEventId: 'e',
    startTime: T0,
    kickoffKnown: true,
    closeTime: T0,
    status: 'upcoming',
    isResolved: false,
    winnerAnswerId: null,
    resolutionTime: null,
    home: team('Indiana Pacers', 'IND'),
    away: team('Cleveland Cavaliers', 'CLE'),
    draw: null,
    volume: 0,
    uniqueBettorCount: 0,
    liveScore: null,
    finalScore: null,
    related: [],
    relatedCount: 0,
    ...extra,
  })

  it('names a game by league and team codes, in display order', () => {
    expect(spotlightLabel(game({}))).toEqual({
      family: 'basketball',
      league: 'NBA',
      title: 'CLE v IND',
      live: false,
    })
    // Soccer lists home first.
    expect(
      spotlightLabel(
        game({
          sport: 'soccer',
          league: 'EPL',
          status: 'live',
          home: team('Arsenal', 'ARS'),
          away: team('Chelsea', 'CHE'),
          draw: { answerId: 'd', prob: 0.2 },
        })
      )
    ).toMatchObject({ family: 'soccer', title: 'ARS v CHE', live: true })
  })

  it('names fighters by surname and teams without a code by short name', () => {
    expect(
      spotlightLabel(
        game({
          sport: 'mma',
          league: 'MMA',
          home: team('Charles Oliveira'),
          away: team('Diego Lopes'),
        })
      ).title
    ).toBe('Lopes v Oliveira')
    expect(
      spotlightLabel(
        game({
          sport: 'nfl',
          league: '',
          home: team('Kansas City Chiefs'),
          away: team('Denver Broncos'),
        })
      )
    ).toMatchObject({ league: 'NFL', title: 'Denver Broncos v Chiefs' })
  })

  it('names an F1 session by its Grand Prix and session', () => {
    const weekend: RaceWeekend = {
      id: 'bdl-f1:374',
      sport: 'f1',
      name: '2026 Abu Dhabi Grand Prix',
      startTime: T0,
      status: 'live',
      sessions: [
        {
          sessionId: 1,
          label: 'Qualifying',
          startTime: T0,
          closeTime: T0 + HOUR,
          status: 'live',
          markets: [],
        },
      ],
    }
    expect(spotlightLabel(raceSessionEvents([weekend])[0])).toEqual({
      family: 'racing',
      league: 'F1',
      title: 'Abu Dhabi qualifying',
      live: true,
    })
  })
})
