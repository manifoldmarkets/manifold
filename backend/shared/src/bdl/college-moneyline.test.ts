import { readFileSync } from 'fs'
import { join } from 'path'
import type { CollegeMoneylineLeague } from 'common/bdl/major-leagues'
import { createBdlClient } from '../balldontlie-client'
import {
  fetchCollegeMoneylineGames,
  fetchCollegeMoneylineOdds,
} from './college-moneyline'

jest.mock('common/sports-calendar', () => {
  const actual = jest.requireActual<typeof import('common/sports-calendar')>(
    'common/sports-calendar'
  )
  const basketball = ['ncaab', 'ncaaw'].flatMap((bdlLeagueKey) =>
    ['2026', '2027'].map((year) => ({
      provider: 'bdl',
      bdlLeagueKey,
      phase: 'March Madness (BDL)',
      startDate: year + '-03-16',
      endDate: year + '-04-06',
    }))
  )
  return {
    ...actual,
    SPORTS_CALENDAR: [
      ...basketball,
      {
        provider: 'bdl',
        bdlLeagueKey: 'ncaaf',
        phase: 'AP Top 25 Regular Season (BDL)',
        startDate: '2027-08-01',
        endDate: '2027-11-27',
      },
    ],
  }
})

type Row = Record<string, unknown>
const fixture = (league: CollegeMoneylineLeague, name: string): Row =>
  JSON.parse(
    readFileSync(
      join(__dirname, '../../test/fixtures/bdl', league, name + '.json'),
      'utf8'
    )
  ).data[0]
const fundedTeams = (game: Row) => ({
  homeId: Number((game.home_team as Row).id),
  awayId: Number((game.visitor_team as Row).id),
})
const fundedGame = (game: Row) =>
  new Map([[Number(game.id), fundedTeams(game)]])
function offline(pages: Record<string, Row[]>) {
  const requests: URL[] = []
  let clockMs = 0
  const client = createBdlClient({
    role: 'recorder',
    key: 'offline',
    clock: {
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms
      },
    },
    transport: async (input) => {
      const url = new URL(input)
      requests.push(url)
      const key = url.pathname.split('/').pop()!
      if (/^\d+$/.test(key) && url.pathname.includes('/games/')) {
        const found = pages.games?.find((row) => row.id === Number(key))
        return found
          ? new Response(JSON.stringify({ data: found }))
          : new Response(null, { status: 404 })
      }
      if (!(key in pages)) throw new Error('Unexpected test endpoint ' + key)
      return new Response(JSON.stringify({ data: pages[key] }))
    },
  })
  return { client, requests }
}
const flag = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
beforeEach(() => {
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
})
afterEach(() => {
  if (flag === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = flag
  jest.restoreAllMocks()
})

it.each(['ncaab', 'ncaaw'] as const)(
  'replays the original %s ordinary and bracket receipts with all IDs, times and scores intact',
  async (league) => {
    const ordinary = fixture(league, 'games__recorded-championship-game')
    const slot = fixture(league, 'bracket__recorded-championship-game')
    const day = String(ordinary.date).slice(0, 10)
    // The women's 01:00 UTC fixture belongs to the previous Eastern slate.
    const from = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10)
    const { client, requests } = offline({ games: [ordinary], bracket: [slot] })
    const [game] = await fetchCollegeMoneylineGames(
      client,
      league,
      from,
      day,
      fundedGame(ordinary)
    )
    expect(game).toMatchObject({
      id: ordinary.id,
      eligible: true,
      status: 'final',
      season: 2025,
      homeScore: ordinary.home_score,
      awayScore: ordinary.away_score,
    })
    expect(requests.map((url) => url.pathname)).toEqual([
      expect.stringMatching(new RegExp('/games/' + ordinary.id + '$')),
    ])
    const mismatched = { ...slot, home_team: { score: 999, winner: true } }
    const onlyGame = offline({ games: [ordinary], bracket: [mismatched] })
    expect(
      await fetchCollegeMoneylineGames(
        onlyGame.client,
        league,
        from,
        day,
        fundedGame(ordinary)
      )
    ).toMatchObject([
      {
        id: ordinary.id,
        eligible: true,
        homeScore: ordinary.home_score,
        awayScore: ordinary.away_score,
      },
    ])
    expect(onlyGame.requests).toHaveLength(1)
  }
)

it('admits a newly announced opening-round game by identity, including beyond the old four slots; rejects an NIT neighbor, reused berth or wrong winner', async () => {
  const original = fixture('ncaab', 'games__recorded-championship-game')
  const bracket = fixture('ncaab', 'bracket__recorded-championship-game')
  const date = '2027-03-16T21:00:00Z',
    day = date.slice(0, 10)
  const scheduled = {
    ...original,
    date,
    season: 2026,
    status: 'pre',
    status_state: 'scheduled',
    period: 0,
  }
  const slot = {
    ...bracket,
    date,
    season: 2026,
    status: 'pre',
    status_state: 'scheduled',
    bracket_location: 11,
    home_team: { ...(bracket.home_team as Row), winner: null },
    away_team: { ...(bracket.away_team as Row), winner: null },
  }
  const read = async (games: Row[], bracketRows: Row[]) =>
    fetchCollegeMoneylineGames(
      offline({ games, bracket: bracketRows }).client,
      'ncaab',
      day,
      day
    )
  const [qualified, other] = await read(
    [scheduled, { ...scheduled, id: 909 }],
    [slot]
  )
  expect(qualified.eligible).toBe(true)
  expect(other.eligible).toBe(false)
  expect(
    (await read([scheduled], [slot, { ...slot, game_id: 909 }]))[0].eligible
  ).toBe(false)
  expect(
    (await read([scheduled], [{ ...slot, date: '2027-03-16T21:01:00Z' }]))[0]
      .eligible
  ).toBe(false)
  const changedWinner = {
    ...bracket,
    date,
    season: 2026,
    home_team: { ...(bracket.home_team as Row), winner: false },
    away_team: { ...(bracket.away_team as Row), winner: true },
  }
  expect(
    (await read([{ ...original, date, season: 2026 }], [changedWinner]))[0]
      .eligible
  ).toBe(false)
  const { client, requests } = offline({
    odds: [
      {
        game_id: qualified.id,
        vendor: 'test-book',
        updated_at: '2027-03-16T18:00:00Z',
        moneyline_home_odds: -125,
        moneyline_away_odds: 105,
      },
    ],
  })
  const odds = await fetchCollegeMoneylineOdds(
    client,
    'ncaab',
    [qualified, other],
    () => Date.parse('2027-03-16T18:01:00Z')
  )
  expect(requests[0].searchParams.getAll('game_ids[]')).toEqual([
    String(qualified.id),
  ])
  expect(odds.get(qualified.id)?.[0].outcomes).toEqual([
    { outcome: { entrantId: String(qualified.away.id) }, americanOdds: 105 },
    { outcome: { entrantId: String(qualified.home.id) }, americanOdds: -125 },
  ])
})

it('checks a complete AP issue for the exact regular-season football game week, never requiring today’s poll to settle a funded game', async () => {
  const actual = fixture('ncaaf', 'games__recorded-regular-final')
  const date = '2027-11-20T18:00:00Z',
    day = date.slice(0, 10)
  const game = {
    ...actual,
    season: 2027,
    date,
    status: 'pre',
    status_state: 'scheduled',
  }
  const home = Number((actual.home_team as Row).id)
  const rankings = Array.from({ length: 25 }, (_, i) => ({
    team: { id: i ? i + 900 : home },
    rank: i + 1,
    season: 2027,
    week: actual.week,
  }))
  const read = async (rankings: Row[], override: Row = {}) => {
    const { client, requests } = offline({
      games: [{ ...game, ...override }],
      rankings,
    })
    const [scheduled] = await fetchCollegeMoneylineGames(
      client,
      'ncaaf',
      day,
      day
    )
    return { scheduled, requests }
  }
  const { scheduled, requests } = await read(rankings)
  expect(scheduled).toMatchObject({ eligible: true, postseason: false })
  expect(requests[1].searchParams.get('week')).toBe(String(actual.week))
  expect((await read(rankings.slice(1))).scheduled.eligible).toBe(false)
  expect(
    (await read([...rankings, { ...rankings[24], team: { id: 2000 } }]))
      .scheduled.eligible
  ).toBe(true)
  expect(
    (await read(rankings.map((r) => ({ ...r, poll: 'coaches' })))).scheduled
      .eligible
  ).toBe(false)
  expect((await read(rankings, { postseason: true })).scheduled.eligible).toBe(
    false
  )
  await expect(read(rankings.map((r) => ({ ...r, week: 99 })))).rejects.toThrow(
    /poll/
  )
  const paid = offline({
    games: [
      {
        ...actual,
        season: 2027,
        date,
        home_score_q1: 999,
        away_score_ot: null,
      },
    ],
  })
  const [final] = await fetchCollegeMoneylineGames(
    paid.client,
    'ncaaf',
    day,
    day,
    fundedGame(actual)
  )
  expect(final).toMatchObject({
    status: 'final',
    eligible: true,
    homeScore: actual.home_score,
    awayScore: actual.away_score,
  })
  expect(paid.requests).toHaveLength(1)
})

it('follows a funded event across a season boundary while a missing event stays unobserved', async () => {
  const ordinary = fixture('ncaab', 'games__recorded-championship-game')
  const offlineApi = offline({
    games: [{ ...ordinary, date: '2026-07-12T22:00:00Z' }],
  })
  const matched = await fetchCollegeMoneylineGames(
    offlineApi.client,
    'ncaab',
    '2026-07-12',
    '2026-07-12',
    new Map([
      [Number(ordinary.id), fundedTeams(ordinary)],
      [17, fundedTeams(ordinary)],
    ])
  )
  expect(matched).toMatchObject([{ id: ordinary.id, status: 'final' }])
  expect(offlineApi.requests).toHaveLength(2)
})
it('rejects an opponent substitution under the same funded game ID', async () => {
  const original = fixture('ncaab', 'games__recorded-championship-game')
  const replacement = {
    ...original,
    visitor_team: { ...(original.visitor_team as Row), id: 37777 },
  }
  const { client } = offline({ games: [replacement] })
  expect(
    await fetchCollegeMoneylineGames(
      client,
      'ncaab',
      '2026-04-06',
      '2026-04-06',
      fundedGame(original)
    )
  ).toEqual([])
})
it('does zero I/O for the 2026 football season, bowls, the unverified basketball regular season, and a disabled rollout', async () => {
  const { client, requests } = offline({})
  for (const [league, day] of [
    ['ncaaf', '2026-11-21'],
    ['ncaaf', '2027-12-20'],
    ['ncaab', '2026-11-28'],
    ['ncaaw', '2027-02-23'],
  ] as const)
    expect(await fetchCollegeMoneylineGames(client, league, day, day)).toEqual(
      []
    )
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  expect(
    await fetchCollegeMoneylineGames(
      client,
      'ncaab',
      '2027-03-17',
      '2027-03-17'
    )
  ).toEqual([])
  expect(requests).toHaveLength(0)
})

it('keeps scores attached to their provider IDs when a neutral game reverses sides, and recognizes a withdrawn final', async () => {
  const game = fixture('ncaab', 'games__recorded-championship-game')
  const swapped = {
    ...game,
    home_team: game.visitor_team,
    visitor_team: game.home_team,
    home_score: game.away_score,
    away_score: game.home_score,
  }
  for (const [raw, status] of [
    [swapped, 'final'],
    [{ ...swapped, status_state: 'withdrawn' }, 'canceled'],
  ] as const) {
    const { client } = offline({ games: [raw] })
    const result = await fetchCollegeMoneylineGames(
      client,
      'ncaab',
      '2026-04-06',
      '2026-04-06',
      fundedGame(game)
    )
    expect(result).toMatchObject([
      {
        status,
        home: { id: fundedTeams(game).awayId },
        away: { id: fundedTeams(game).homeId },
      },
    ])
    if (status === 'final') expect(result[0].homeScore).toBe(game.away_score)
  }
})
