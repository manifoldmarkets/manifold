jest.mock('common/bdl/rollout', () => ({
  isSportsBdlEnabled: jest.fn(() => true),
}))
import { isSportsBdlEnabled } from 'common/bdl/rollout'
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  contractColumnsToSelect: 'data',
  log: Object.assign(jest.fn(), { warn: jest.fn() }),
}))

import { uniqBy } from 'lodash'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  SPORT_CATEGORIES,
  SPORTS_DEFAULT_GROUP_ID,
  WNBA_TOPIC_ID,
} from 'common/sports-schedule'
import { sportsSchedule } from './sports-schedule'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { f1Season } from 'common/race-weekends'
import { BDL_LEAGUES, BdlLeagueKey } from 'common/bdl/leagues'

const kickoff = Date.now() + 60 * 60 * 1000
const groupId = (sport: string) =>
  SPORT_CATEGORIES.find((s) => s.key === sport)!.groupIds[0]
// 🏀 Basketball: the NBA's topic, which WNBA games are tagged with too.
const basketball = 'NjkFkdkvRvBHoeMDQ5NB'
const official = ['nfl', 'soccer'].map((sport) => ({
  data: {
    id: sport,
    slug: sport,
    creatorUsername: 'ManifoldSports',
    question: `${sport} home wins?`,
    sportsEventId: `event-${sport}`,
    sportsHomeTeam: `${sport} Home`,
    sportsAwayTeam: `${sport} Away`,
    sportsLeague: sport === 'nfl' ? 'NFL' : 'Soccer',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    closeTime: kickoff + 10000,
    sportsStartTimestamp: new Date(kickoff).toISOString(),
  },
}))
const props = ['nfl', 'soccer'].map((sport) => ({
  id: `${sport}-prop`,
  creator_id: MANIFOLD_SPORTS_USER_IDS[0],
  question: 'Total points?',
  sports_event_id: `event-${sport}`,
  sports_market_type: 'total',
  close_time: new Date(kickoff + 10000).toISOString(),
  importance_score: 1,
  group_ids: [groupId(sport)],
}))

// Cycling sits under Sports with Tour de France inside it, La Liga under
// Soccer, and a Mexico GP topic under Formula 1. The endpoint keeps the tree
// for a few minutes, so every test sees the same one.
const tree = [
  [SPORTS_DEFAULT_GROUP_ID, 'cycling', 'road-bicycle-racing', '🚲  Cycling'],
  ['cycling', 'tdf', 'tour-de-france', 'Tour de France'],
  [SPORTS_DEFAULT_GROUP_ID, groupId('soccer'), 'soccer', '⚽ Soccer'],
  [groupId('soccer'), 'laliga', 'la-liga', 'La Liga'],
  [SPORTS_DEFAULT_GROUP_ID, groupId('f1'), 'formula-1', '🏎️ Formula 1'],
  [groupId('f1'), 'gp-mexico', 'mexico-gp', 'Mexico GP'],
].map(([parent_id, child_id, slug, name]) => ({
  parent_id,
  child_id,
  slug,
  name,
  total_members: 10,
}))
type MarketRow = (typeof props)[number] & { sports_league?: string | null }
let marketRows: MarketRow[] = props
let resumedRows: { data: Record<string, unknown> }[] = []
let officialPages: number[] = []
let officialRows: { data: Record<string, unknown> }[] = official
let answerRows: Record<string, unknown>[] = []
// The official games' topics, unless a test sets gameGroups.
const defaultGameGroups = ['nfl', 'soccer'].map((sport) => ({
  contract_id: sport,
  group_id: groupId(sport),
}))
let gameGroups = defaultGameGroups
let linkRows: { id: string; parent_id: string; relation: string }[] = []
let linkedElsewhere: { id: string }[] = []
let linksMissing = false
let failedLinkRead: 'children' | 'parents' | undefined
let championshipRows: Record<string, unknown>[] = []
// The week's results reads (getRecentResults): by close time, and by
// settlement time for games that closed before the week; what they were
// asked; and whether the first fails.
let recentRows: { data: Record<string, unknown> }[] = []
let lateRows: { data: Record<string, unknown> }[] = []
// Markets only the F1 session lookup reaches (closed before the week).
let olderRows: { data: Record<string, unknown> }[] = []
let recentReads: { sql: string; params: unknown[] }[] = []
let recentFails = false
// What F1_METADATA computes in SQL.
const f1Verified = (data: Record<string, unknown>) =>
  (data.sportsProvider ?? 'bdl') === 'bdl' &&
  (data.sportsLeagueKey ?? 'f1') === 'f1' &&
  String(data.sportsFixture ?? 'false') === 'false'
// What the week's reads keep, as their SQL does: newest first, at most $4
// per league as stored, then at most $5 in all. The stored league splits
// Odds API feeds out only where the SQL does (STORED_LEAGUE).
const boundedRead = (
  sql: string,
  rows: { data: Record<string, unknown> }[],
  params: unknown[],
  time: (data: Record<string, unknown>) => number
) => {
  const byFeed = sql.includes("split_part(data->>'sportsEventId', ':', 2)")
  const stored = (d: Record<string, unknown>) => {
    const id = String(d.sportsEventId ?? '')
    return String(
      d.sportsLeagueKey ??
        (byFeed && id.startsWith('odds:') ? id.split(':')[1] : undefined) ??
        d.sportsLeague ??
        ''
    )
  }
  const newest = [...rows].sort(
    (a, b) =>
      time(b.data) - time(a.data) ||
      String(b.data.id).localeCompare(String(a.data.id))
  )
  const seen = new Map<string, number>()
  return newest
    .filter(({ data }) => {
      const n = (seen.get(stored(data)) ?? 0) + 1
      seen.set(stored(data), n)
      return n <= Number(params[3])
    })
    .slice(0, Number(params[4]))
    .map(({ data }) => ({ data, f1_verified: f1Verified(data) }))
}

// Each game's two answers, home first, unless a test sets answerRows.
const gameAnswers = (data: Record<string, unknown>) =>
  (['sportsHomeTeam', 'sportsAwayTeam'] as const).map((team, index) => ({
    id: `${data.id}-${index === 0 ? 'home' : 'away'}`,
    index,
    contract_id: data.id,
    text: data[team],
    prob: 0.5,
    pool_yes: 1000,
    pool_no: 1000,
    p: 0.5,
  }))

beforeEach(() => {
  marketRows = props
  officialRows = official
  officialPages = []
  resumedRows = []
  answerRows = []
  gameGroups = defaultGameGroups
  linkRows = []
  linkedElsewhere = []
  linksMissing = false
  failedLinkRead = undefined
  championshipRows = []
  recentRows = []
  lateRows = []
  olderRows = []
  recentReads = []
  recentFails = false
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    tx: async (
      _opts: unknown,
      work: (
        tx: ReturnType<typeof createSupabaseDirectClient>
      ) => Promise<unknown>
    ) => work(createSupabaseDirectClient()),
    one: async (sql: string, params: [string[], ...unknown[]]) => {
      expect(sql).toContain('with eligible_links')
      expect(sql).toContain('as with_parents')
      if (linksMissing || failedLinkRead)
        throw new Error('Link snapshot unavailable')
      return {
        // Only children of the parents asked about, as the query reads them.
        linked: linkRows.filter((l) => params[0].includes(l.parent_id)),
        with_parents: linkedElsewhere.map((l) => l.id),
      }
    },
    manyOrNone: async (sql: string, params: unknown[]) => {
      if (sql.includes('session_markets')) {
        recentReads.push({ sql, params })
        const wanted = new Set(params[0] as string[])
        return uniqBy(
          [...recentRows, ...lateRows, ...olderRows, ...officialRows],
          ({ data }) => String(data.id)
        )
          .filter(({ data }) => wanted.has(String(data.sportsEventId)))
          .map(({ data }) => ({ data, f1_verified: f1Verified(data) }))
      }
      if (sql.includes('resolution_time > $1')) {
        recentReads.push({ sql, params })
        return boundedRead(sql, lateRows, params, (d) =>
          Number(d.resolutionTime)
        )
      }
      if (sql.includes('league_rank')) {
        recentReads.push({ sql, params })
        if (recentFails) throw new Error('statement timeout')
        return boundedRead(sql, recentRows, params, (d) =>
          Number(d.resolutionTime ?? d.closeTime)
        )
      }
      if (linksMissing && sql.includes('market_links'))
        throw new Error('relation "market_links" does not exist')
      if (sql.includes('from market_links l')) {
        if (failedLinkRead === 'children') throw new Error('Link read failed')
        return linkRows
      }
      if (sql.includes('select child_contract_id as id from market_links')) {
        if (failedLinkRead === 'parents') throw new Error('Link read failed')
        return linkedElsewhere
      }
      if (sql.includes("where data->>'sportsEventId' is not null")) {
        const resuming = sql.includes('jsonb_typeof')
        const rows = (resuming ? resumedRows : officialRows)
          .map(({ data }) => ({
            data,
            id: String(data.id),
            page_time: resuming
              ? String(data.sportsResumptionTime)
              : new Date(Number(data.closeTime)).toISOString(),
          }))
          .sort(
            (a, b) =>
              a.page_time.localeCompare(b.page_time) ||
              (a.id < b.id ? -1 : Number(a.id !== b.id))
          )
        const size = Number(sql.match(/limit\s+(\d+)/i)?.[1])
        const start = params[2]
          ? rows.findIndex(
              (r) => r.page_time === params[0] && r.id === params[2]
            ) + 1
          : 0
        if (params[2]) expect(start).toBeGreaterThan(0)
        const batch = rows.slice(start, start + size)
        if (!resuming) officialPages.push(batch.length)
        return batch
      }
      if (sql.includes("where data->>'sportsEventId'")) return officialRows
      if (sql.includes('as bettors')) return championshipRows
      if (sql.includes('from answers'))
        return answerRows.length > 0
          ? answerRows
          : // A game in both reads has one set of answers.
            uniqBy(
              [
                ...officialRows,
                ...resumedRows,
                ...recentRows,
                ...lateRows,
                ...olderRows,
              ],
              ({ data }) => String(data.id)
            ).flatMap(({ data }) => gameAnswers(data))
      if (sql.includes('select c.id, c.question')) return marketRows
      if (sql.includes('from group_groups')) return tree
      if (sql.includes('from group_contracts')) return gameGroups
      return []
    },
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
})

it('rail counts and the week feed stay stable across sports, limits and includeRelated', async () => {
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  for (const options of [
    { sport: 'all' as const },
    { sport: 'nfl' as const },
    { sport: 'soccer' as const },
    { sport: 'all' as const, limit: 1 },
    { sport: 'all' as const, includeRelated: false },
  ]) {
    const response = await getSchedule(options)
    const result = 'result' in response ? response.result : response
    expect(result.counts).toEqual({ nfl: 1, soccer: 1 })
    expect(result.upcoming).toEqual([])
    expect(result.snapshotTime).toBeGreaterThan(0)
    if (options.includeRelated === false)
      expect(result.games.every((g) => g.related.length === 0)).toBe(true)
  }
})

it('returns the provider observation time as well as the receipt time', async () => {
  const received = Date.now()
  officialRows = [
    {
      data: {
        ...official[0].data,
        sportsStartTimestamp: new Date(received - 60_000).toISOString(),
        sportsLiveStatus: 'IN_PLAY',
        sportsHomeScore: 7,
        sportsAwayScore: 3,
        sportsLiveUpdatedTime: received,
        sportsScoreUpdatedTime: received - 300_000,
      },
    },
  ]
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await getSchedule({ sport: 'nfl' })
  const result = 'result' in response ? response.result : response
  expect(result.games[0].liveUpdatedTime).toBe(received)
  expect(result.games[0].scoreUpdatedTime).toBe(received - 300_000)
})

it('gives every Sports subtopic a sport and files markets from deeper topics', async () => {
  marketRows = [
    ...props,
    {
      id: 'stage-9',
      creator_id: 'community',
      question: 'Who wins stage 9?',
      sports_event_id: null as unknown as string,
      sports_market_type: null as unknown as string,
      close_time: new Date(kickoff + 60 * 60 * 1000).toISOString(),
      importance_score: 1,
      group_ids: ['tdf'],
    },
  ]
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await getSchedule({ sport: 'road-bicycle-racing' })
  const result = 'result' in response ? response.result : response
  expect(result.sports.map((s) => s.key)).toEqual([
    ...SPORT_CATEGORIES.map((s) => s.key),
    'road-bicycle-racing',
  ])
  // Counts are games only; the stage market is in this week's other markets.
  expect(result.counts).toEqual({ nfl: 1, soccer: 1 })
  expect(result.games).toEqual([])
  expect(result.upcoming.map((m) => m.id)).toEqual(['stage-9'])
})

it("shows a topic's games and markets on its page", async () => {
  const market = (id: string, question: string, topic: string) => ({
    id,
    creator_id: 'community',
    question,
    sports_event_id: null as unknown as string,
    sports_market_type: null as unknown as string,
    close_time: new Date(kickoff + 60 * 60 * 1000).toISOString(),
    importance_score: 1,
    group_ids: [topic],
  })
  marketRows = [
    ...props,
    market('stage-9', 'Who wins stage 9?', 'tdf'),
    market('pichichi', 'Who scores most this round?', 'laliga'),
    market('crossover', 'Will a La Liga star be at the NFL game?', 'laliga'),
  ]
  // The soccer game is a La Liga game too. A La Liga market hangs under the
  // NFL game, which isn't in La Liga.
  gameGroups = [
    ...defaultGameGroups,
    { contract_id: 'soccer', group_id: 'laliga' },
  ]
  linkRows = [{ id: 'crossover', parent_id: 'nfl', relation: 'prop' }]
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const get = async (options: Parameters<typeof sportsSchedule>[0]) => {
    const response = await getSchedule(options)
    return 'result' in response ? response.result : response
  }

  const laLiga = await get({ sport: 'soccer', topic: 'laliga' })
  expect(laLiga.games.map((g) => g.id)).toEqual(['soccer'])
  // Only the market's ref, not the topics it was picked by. The market under
  // the NFL game stays listed: this page doesn't have that game.
  expect(laLiga.upcoming).toEqual([
    { id: 'pichichi', closeTime: kickoff + 60 * 60 * 1000, sport: 'soccer' },
    { id: 'crossover', closeTime: kickoff + 60 * 60 * 1000, sport: 'soccer' },
  ])
  // The rail stays the same on a topic's page.
  expect(laLiga.counts).toEqual({ nfl: 1, soccer: 1 })

  const tour = await get({ sport: 'road-bicycle-racing', topic: 'tdf' })
  expect(tour.games).toEqual([])
  expect(tour.upcoming.map((m) => m.id)).toEqual(['stage-9'])

  // The sport's own page still has everything filed under it, and as before
  // leaves out a market that hangs under a game.
  const soccer = await get({ sport: 'soccer' })
  expect(soccer.games.map((g) => g.id)).toEqual(['soccer'])
  expect(soccer.upcoming.map((m) => m.id)).toEqual(['pichichi'])
  const nfl = await get({ sport: 'nfl' })
  expect(nfl.games[0].related.map((r) => r.id)).toContain('crossover')

  // A topic the index doesn't have shows nothing, rather than every sport.
  const unknown = await get({ sport: 'all', topic: 'not-a-topic' })
  expect(unknown.games).toEqual([])
  expect(unknown.upcoming).toEqual([])
})

it('shows a cpmm-multi-2 game at its answer prices', async () => {
  // Every multiple choice market opens as cpmm-multi-2 since #4102.
  officialRows = [
    {
      data: {
        ...official[0].data,
        mechanism: 'cpmm-multi-2',
        outcomeType: 'MULTIPLE_CHOICE',
        shouldAnswersSumToOne: true,
      },
    },
  ]
  answerRows = [
    ['home', 0, 'nfl Home', 0.7],
    ['away', 1, 'nfl Away', 0.3],
  ].map(([id, index, text, prob]) => ({
    id,
    index,
    contract_id: 'nfl',
    text,
    prob,
    pool_yes: 1000,
    pool_no: 1000,
    p: prob,
  }))
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await getSchedule({ sport: 'nfl' })
  const result = 'result' in response ? response.result : response
  expect(result.games).toHaveLength(1)
  expect(result.games[0]).toMatchObject({
    home: { answerId: 'home', prob: 0.7 },
    away: { answerId: 'away', prob: 0.3 },
  })
})

it('badges a team made without a code with its league code', async () => {
  // Only NFL games carried codes before every league had them.
  officialRows = [
    {
      data: {
        ...official[0].data,
        sportsLeague: 'MLB',
        sportsHomeTeam: 'New York Yankees',
        sportsAwayTeam: 'Tampa Bay Rays',
      },
    },
  ]
  answerRows = [
    ['home', 0, 'New York Yankees', null],
    ['away', 1, 'Tampa Bay Rays', 'RAYS'],
  ].map(([id, index, text, short_text]) => ({
    id,
    index,
    contract_id: 'nfl',
    text,
    short_text,
    prob: 0.5,
    pool_yes: 1000,
    pool_no: 1000,
    p: 0.5,
  }))
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await getSchedule({ sport: 'all' })
  const result = 'result' in response ? response.result : response
  expect(result.games).toHaveLength(1)
  // A stored code still wins.
  expect(result.games[0]).toMatchObject({
    home: { name: 'New York Yankees', shortName: 'NYY' },
    away: { name: 'Tampa Bay Rays', shortName: 'RAYS' },
  })
})

// A market in the week's list, with no event of its own.
const weekMarket = (id: string, extra: Partial<MarketRow>): MarketRow => ({
  id,
  creator_id: 'community',
  question: `Who takes ${id}?`,
  sports_event_id: null as unknown as string,
  sports_market_type: null as unknown as string,
  close_time: new Date(kickoff + 3 * 60 * 60 * 1000).toISOString(),
  importance_score: 1,
  group_ids: [],
  ...extra,
})

it("takes a market's league only from the pipelines", async () => {
  // Anyone can stamp a sportsLeague through the API, so a community market
  // goes by its topics; a pipeline's own market goes by its league.
  marketRows = [
    weekMarket('stamped', {
      sports_league: 'NBA',
      group_ids: [groupId('soccer')],
    }),
    weekMarket('guessed', {
      sports_league: 'basketball_euroleague',
      group_ids: ['tdf'],
    }),
    weekMarket('pipeline', {
      sports_league: 'WNBA',
      creator_id: MANIFOLD_SPORTS_USER_IDS[0],
      sports_event_id: 'event-wnba-prop',
      group_ids: [basketball],
    }),
  ]
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await getSchedule({ sport: 'all' })
  const result = 'result' in response ? response.result : response
  expect(
    Object.fromEntries(result.upcoming.map((m) => [m.id, m.sport]))
  ).toEqual({
    stamped: 'soccer',
    guessed: 'road-bicycle-racing',
    pipeline: 'wnba',
  })
})

it('hangs a WNBA-topic bet on a WNBA game, but not a Basketball or NBA one', async () => {
  // Basketball is the NBA's topic. A bet in it alone stays an NBA bet: NBA and
  // WNBA teams share codes (ATL), and WNBA nicknames are everyday words.
  officialRows = [
    {
      data: {
        ...official[0].data,
        id: 'game',
        slug: 'game',
        sportsEventId: 'event-wnba',
        sportsLeague: 'WNBA',
        sportsHomeTeam: 'Golden State Valkyries',
        sportsAwayTeam: 'Atlanta Dream',
      },
    },
  ]
  gameGroups = [SPORTS_DEFAULT_GROUP_ID, basketball].map((group_id) => ({
    contract_id: 'game',
    group_id,
  }))
  const question = 'Valkyries vs Dream: who scores first?'
  marketRows = [
    weekMarket('wnba', { question, group_ids: [WNBA_TOPIC_ID, basketball] }),
    weekMarket('basketball', { question, group_ids: [basketball] }),
    weekMarket('nba', { question, group_ids: [groupId('nba'), basketball] }),
  ]
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await getSchedule({ sport: 'wnba' })
  const result = 'result' in response ? response.result : response
  expect(result.games.map((g) => g.sport)).toEqual(['wnba'])
  expect(result.games[0].related.map((r) => r.id)).toEqual(['wnba'])
})

const nflGame = (
  id: string,
  startTime: number,
  extra: Record<string, unknown> = {}
) => ({
  data: {
    ...official[0].data,
    id,
    slug: id,
    sportsEventId: `event-${id}`,
    sportsStartTimestamp: new Date(startTime).toISOString(),
    closeTime: startTime + 3 * 60 * 60 * 1000,
    ...extra,
  },
})

describe('paging', () => {
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const page = async (props: Parameters<typeof sportsSchedule>[0]) => {
    const response = await getSchedule(props)
    return 'result' in response ? response.result : response
  }
  const hour = 60 * 60 * 1000

  beforeEach(() => {
    officialRows = [
      // Two games share a kickoff, so the id has to break the tie.
      nflGame('b', kickoff),
      nflGame('a', kickoff),
      nflGame('c', kickoff + hour),
      nflGame('d', kickoff + 2 * hour),
      nflGame('e', kickoff + 3 * hour),
      nflGame('live', Date.now() - hour),
      nflGame('done', Date.now() - 2 * hour, { resolution: 'YES' }),
    ]
  })

  it('walks the upcoming games in kickoff order, live games first', async () => {
    const first = await page({ sport: 'nfl', limit: 2 })
    expect(first.games.map((g) => g.id)).toEqual(['live', 'a', 'b'])
    expect(first.nextCursor).toBeTruthy()

    const second = await page({
      sport: 'nfl',
      limit: 2,
      cursor: first.nextCursor!,
    })
    expect(second.games.map((g) => g.id)).toEqual(['c', 'd'])
    expect(second.upcoming).toEqual([])

    const third = await page({
      sport: 'nfl',
      limit: 2,
      cursor: second.nextCursor!,
    })
    expect(third.games.map((g) => g.id)).toEqual(['e'])
    expect(third.nextCursor).toBeNull()
  })

  it('never returns finished games, and counts what the feed shows', async () => {
    const all = await page({ sport: 'all' })
    expect(all.games.map((g) => g.id)).not.toContain('done')
    expect(all.counts.nfl).toBe(6)
    expect(all.liveCount).toBe(1)
  })
})

describe('linked markets', () => {
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>

  it('keeps official lines before explicit links, preserving each relation', async () => {
    linkRows = [{ id: 'nfl-line', parent_id: 'nfl', relation: 'line' }]
    const response = await getSchedule({ sport: 'nfl' })
    const result = 'result' in response ? response.result : response
    expect(result.games[0].related).toEqual([
      { id: 'nfl-prop', kind: 'official', group: 'game-lines' },
      { id: 'nfl-line', kind: 'linked', group: 'game-lines' },
    ])
    expect(result.games[0].relatedCount).toBe(2)
  })

  it('reserves official slots even when explicit line links fill the per-game cap', async () => {
    linkRows = Array.from({ length: 25 }, (_, i) => ({
      id: `user-line-${i}`,
      parent_id: 'nfl',
      relation: 'line',
    }))
    const response = await getSchedule({ sport: 'nfl' })
    const result = 'result' in response ? response.result : response
    expect(result.games[0].related).toHaveLength(25)
    expect(result.games[0].related[0]).toEqual({
      id: 'nfl-prop',
      kind: 'official',
      group: 'game-lines',
    })
    expect(
      result.games[0].related.filter((m) => m.kind === 'linked')
    ).toHaveLength(24)
  })

  it.each(MANIFOLD_SPORTS_USER_IDS)(
    'reserves official priority for %s, not forged event metadata',
    async (trustedCreator) => {
      marketRows = [
        ...props.map((row) => ({ ...row, creator_id: trustedCreator })),
        {
          ...props[0],
          id: 'forged',
          creator_id: 'untrusted',
          question: 'Will nfl Home beat nfl Away?',
          importance_score: 1000000,
        },
      ]
      linkRows = Array.from({ length: 24 }, (_, i) => ({
        id: `linked-${i}`,
        parent_id: 'nfl',
        relation: 'prop',
      }))
      const response = await getSchedule({ sport: 'nfl' })
      const result = 'result' in response ? response.result : response
      expect(result.games[0].related).toHaveLength(25)
      expect(result.games[0].related[0]).toEqual({
        id: 'nfl-prop',
        kind: 'official',
        group: 'game-lines',
      })
      expect(
        result.games[0].related.filter((m) => m.kind === 'linked')
      ).toHaveLength(24)
      linkRows = []
      const uncapped = await getSchedule({ sport: 'nfl' })
      const available = 'result' in uncapped ? uncapped.result : uncapped
      expect(
        available.games[0].related.find((m) => m.id === 'forged')?.kind
      ).toBe('both-teams')
    }
  )

  it('keeps a market linked elsewhere off a game it would otherwise match', async () => {
    // nfl-prop carries the game's event id, but its creator linked it to
    // another market.
    linkedElsewhere = [{ id: 'nfl-prop' }]
    const response = await getSchedule({ sport: 'nfl' })
    const result = 'result' in response ? response.result : response
    expect(result.games[0].related).toEqual([])
  })

  it('still serves the page, matching by team, before the links table exists', async () => {
    linksMissing = true
    const response = await getSchedule({ sport: 'nfl' })
    const result = 'result' in response ? response.result : response
    expect(result.games[0].related.map((r) => r.id)).toEqual(['nfl-prop'])
  })

  it.each(['children', 'parents'] as const)(
    'uses the complete heuristic fallback when the %s read fails',
    async (failedRead) => {
      failedLinkRead = failedRead
      linkRows = [{ id: 'nfl-prop', parent_id: 'soccer', relation: 'prop' }]
      linkedElsewhere = [{ id: 'nfl-prop' }]
      const response = await getSchedule({ sport: 'all' })
      const result = 'result' in response ? response.result : response
      const appearances = result.games.flatMap((game) =>
        game.related
          .filter((market) => market.id === 'nfl-prop')
          .map((market) => ({ gameId: game.id, kind: market.kind }))
      )
      expect(appearances).toEqual([{ gameId: 'nfl', kind: 'official' }])
    }
  )
})

describe('F1 race weekends', () => {
  const qualifying = Date.now() + 2 * 60 * 60 * 1000
  const race = qualifying + 23 * 60 * 60 * 1000
  const f1 = (
    id: string,
    session: number,
    tail: string,
    marketType: 'winner' | 'podium',
    start: number
  ) => ({
    data: {
      id,
      slug: id,
      creatorUsername: 'ManifoldSports',
      question: `2026 Mexico City Grand Prix: ${tail}`,
      sportsEventId: `bdl-f1:374:${session}`,
      sportsMarketType: marketType,
      sportsLeague: 'Formula 1',
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: marketType === 'winner',
      closeTime: start + 3 * 60 * 60 * 1000,
      sportsStartTimestamp: new Date(start).toISOString(),
      groupSlugs: ['sports-default', 'formula-1'],
    },
  })
  const f1Rows = [
    f1('pole', 1869, 'pole position', 'winner', qualifying),
    f1('race', 1870, 'race winner', 'winner', race),
    f1('podium', 1870, 'podium', 'podium', race),
  ]
  const driverAnswers = (contractId: string) =>
    [
      'Kimi Antonelli',
      'George Russell',
      'Lewis Hamilton',
      'Max Verstappen',
    ].map((text, index) => ({
      id: `${contractId}-${index}`,
      index,
      contract_id: contractId,
      text,
      prob: 0.4 - index * 0.1,
      pool_yes: 1000,
      pool_no: 1000,
      p: 0.5,
    }))
  const getSchedule = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>

  beforeEach(() => {
    officialRows = [...official, ...f1Rows]
    answerRows = [
      ...official.flatMap(({ data }) => gameAnswers(data)),
      ...f1Rows.flatMap(({ data }) => driverAnswers(data.id)),
    ]
    // The race winner also shows up among the week's markets in its topic.
    marketRows = [
      ...props,
      {
        id: 'race',
        creator_id: MANIFOLD_SPORTS_USER_IDS[0],
        question: '2026 Mexico City Grand Prix: race winner',
        sports_event_id: 'bdl-f1:374:1870',
        sports_market_type: 'winner',
        sports_league: 'Formula 1',
        close_time: new Date(race + 3 * 60 * 60 * 1000).toISOString(),
        importance_score: 1,
        group_ids: [groupId('f1')],
      },
    ]
  })

  it('shows a weekend on the page of a topic one of its markets is in', async () => {
    gameGroups = [
      ...defaultGameGroups,
      { contract_id: 'race', group_id: 'gp-mexico' },
    ]
    const response = await getSchedule({ sport: 'f1', topic: 'gp-mexico' })
    const result = 'result' in response ? response.result : response
    expect(result.games).toEqual([])
    expect((result.raceWeekends ?? []).map((w) => w.name)).toEqual([
      '2026 Mexico City Grand Prix',
    ])
    expect(result.raceChampionships).toEqual([])
    // No other topic's page has it.
    const tour = await getSchedule({
      sport: 'road-bicycle-racing',
      topic: 'tdf',
    })
    const tourResult = 'result' in tour ? tour.result : tour
    expect(tourResult.raceWeekends).toEqual([])
  })

  it('puts a weekend on a card for all sports and F1, counted by session', async () => {
    for (const sport of ['all', 'f1', 'nfl'] as const) {
      const response = await getSchedule({ sport })
      const result = 'result' in response ? response.result : response
      // Two sessions to come; the games are unchanged.
      expect(result.counts).toEqual({ nfl: 1, soccer: 1, f1: 2 })
      expect(result.games.map((g) => g.id)).not.toContain('race')
      // Still among the week's markets, for a page that doesn't show the
      // card; the page drops the ones it does show (withoutRaceMarkets).
      if (sport !== 'nfl')
        expect(result.upcoming.map((m) => m.id)).toContain('race')
      const weekends = result.raceWeekends ?? []
      if (sport === 'nfl') {
        expect(weekends).toEqual([])
        continue
      }
      expect(weekends).toHaveLength(1)
      const [w] = weekends
      expect(w.name).toBe('2026 Mexico City Grand Prix')
      // Its markets' topics, for pages to leave out what the visitor blocked.
      expect(w.groupSlugs).toEqual(['sports-default', 'formula-1'])
      expect(w.sessions.map((s) => [s.label, s.status])).toEqual([
        ['Qualifying', 'upcoming'],
        ['Race', 'upcoming'],
      ])
      expect(w.sessions[1].markets.map((m) => m.id)).toEqual(['race', 'podium'])
      expect(w.sessions[1].markets[0].leaders[0].name).toBe('Kimi Antonelli')
    }
  })

  const community = (
    id: string,
    question: string,
    close: number,
    importance = 0.1
  ): MarketRow => ({
    id,
    creator_id: 'a-fan',
    question,
    sports_event_id: '',
    sports_market_type: '',
    close_time: new Date(close).toISOString(),
    importance_score: importance,
    group_ids: [groupId('f1')],
  })
  const HOUR = 60 * 60 * 1000

  it('hangs the markets about the Grand Prix under its sessions, and takes them off the week list', async () => {
    marketRows = [
      ...marketRows,
      community(
        'mx-winner',
        'F1: Who will win the 2026 Mexico City Grand Prix?',
        race + HOUR,
        0.5
      ),
      community(
        'mx-pole',
        'F1 Mexican GP: Who will take pole?',
        qualifying - 0.1 * HOUR
      ),
      community(
        'japan',
        'Who will win the 2026 Japanese Grand Prix?',
        race + HOUR
      ),
    ]
    // Someone linked a prop to the podium market.
    linkRows = [{ id: 'linked-prop', parent_id: 'podium', relation: 'prop' }]
    const response = await getSchedule({ sport: 'f1' })
    const result = 'result' in response ? response.result : response
    const [w] = result.raceWeekends ?? []
    const [quali, raceSession] = w.sessions
    expect(quali.related).toEqual([
      { id: 'mx-pole', kind: 'event', group: 'game-lines' },
    ])
    expect(raceSession.related).toEqual([
      { id: 'linked-prop', kind: 'linked', group: 'props' },
      { id: 'mx-winner', kind: 'event', group: 'game-lines' },
    ])
    expect(raceSession.relatedCount).toBe(2)
    const week = result.upcoming.map((m) => m.id)
    expect(week).not.toContain('mx-winner')
    expect(week).not.toContain('mx-pole')
    // Another weekend's market stays, as do the official ones.
    expect(week).toEqual(expect.arrayContaining(['japan', 'race']))
  })

  it('limits an explicit F1 league to verified session and current title identities', async () => {
    officialRows = f1Rows.map(({ data }, i) => ({
      data: {
        ...data,
        creatorId: MANIFOLD_SPORTS_USER_IDS[0],
        ...(i === 1
          ? { sportsFixture: true }
          : i === 2
          ? { sportsProvider: 'odds' }
          : {}),
      },
    }))
    const season = f1Season(Date.now())
    championshipRows = [
      {
        id: 'drivers',
        question: 'F1 Drivers Championship',
        official_event_id: 'bdl-f1-title:' + season + ':drivers',
        verified: true,
      },
      {
        id: 'constructors',
        question: 'F1 Constructors Championship',
        official_event_id: 'bdl-f1-title:' + season + ':constructors',
        verified: false,
      },
    ]
    const read = async (props: Parameters<typeof getSchedule>[0]) => {
      const res = await getSchedule(props)
      return 'result' in res ? res.result : res
    }
    const official = await read({ sport: 'racing', league: 'f1' })
    expect(
      official.raceWeekends?.flatMap((w) =>
        w.sessions.flatMap((s) => s.markets.map((m) => m.id))
      )
    ).toEqual(['pole'])
    expect(official.raceChampionships?.map((m) => m.id)).toEqual(['drivers'])
    const legacy = await read({ sport: 'f1' })
    expect(legacy.raceWeekends?.[0].sessions).toHaveLength(2)
    expect(legacy.raceChampionships).toHaveLength(2)
    expect(
      (await read({ sport: 'football', league: 'f1' })).availableLeagues
    ).not.toContain('f1')
  })
  it("sends the season's title markets to the F1 page only", async () => {
    const season = f1Season(Date.now())
    championshipRows = [
      {
        id: 'wcc',
        question: `Who will win the ${season} Formula 1 Constructors Championship?`,
        bettors: 31,
        volume: 12000,
      },
      {
        id: 'wdc',
        question: `Who will win the ${season} Formula 1 Drivers Championship?`,
        bettors: 112,
        volume: 49000,
      },
    ]
    const f1 = await getSchedule({ sport: 'f1' })
    expect(('result' in f1 ? f1.result : f1).raceChampionships).toEqual([
      { kind: 'drivers', id: 'wdc' },
      { kind: 'constructors', id: 'wcc' },
    ])
    for (const sport of ['all', 'nfl'] as const) {
      const other = await getSchedule({ sport })
      expect(
        ('result' in other ? other.result : other).raceChampionships
      ).toEqual([])
    }
  })

  it("leaves a finished session's markets on the week list (F4213-05)", async () => {
    // Qualifying closed two hours ago; the race is still to come.
    const done = Date.now() - 5 * HOUR
    officialRows = [
      ...official,
      f1('pole', 1869, 'pole position', 'winner', done),
      ...f1Rows.slice(1),
    ]
    marketRows = [
      ...marketRows,
      // Open past qualifying, and about it.
      community('mx-pole', 'F1 Mexican GP: who gets pole?', race + HOUR),
      community('pole-linked', 'Pole lap under 1:15?', race),
    ]
    linkRows = [{ id: 'pole-linked', parent_id: 'pole', relation: 'prop' }]
    linkedElsewhere = [{ id: 'pole-linked' }]
    const response = await getSchedule({ sport: 'f1' })
    const result = 'result' in response ? response.result : response
    const [quali] = result.raceWeekends?.[0]?.sessions ?? []
    expect(quali.status).toBe('finished')
    expect(quali.related).toEqual([])
    expect(result.upcoming.map((m) => m.id)).toEqual(
      expect.arrayContaining(['mx-pole', 'pole-linked'])
    )
  })

  it('looks five weeks ahead on the F1 page, and two on all sports', async () => {
    const vegas = f1(
      'vegas',
      1900,
      'race winner',
      'winner',
      Date.now() + 21 * 24 * HOUR
    )
    vegas.data.sportsEventId = 'bdl-f1:380:1900'
    vegas.data.question = '2026 Las Vegas Grand Prix: race winner'
    officialRows = [...official, ...f1Rows, vegas]
    answerRows = [...answerRows, ...driverAnswers('vegas')]
    const ids = async (sport: 'all' | 'f1') => {
      const response = await getSchedule({ sport })
      const result = 'result' in response ? response.result : response
      // The rail counts the F1 page's sessions, whichever page asks.
      expect(result.counts.f1).toBe(3)
      return (result.raceWeekends ?? []).map((w) => w.id)
    }
    expect(await ids('f1')).toEqual(['bdl-f1:374', 'bdl-f1:380'])
    expect(await ids('all')).toEqual(['bdl-f1:374'])
  })

  it('looks five weeks ahead on all sports too once the F1 league is picked', async () => {
    const vegas = f1(
      'vegas',
      1900,
      'race winner',
      'winner',
      Date.now() + 21 * 24 * HOUR
    )
    vegas.data.sportsEventId = 'bdl-f1:380:1900'
    vegas.data.question = '2026 Las Vegas Grand Prix: race winner'
    // Verified: the sports account's own sessions.
    officialRows = [...f1Rows, vegas].map(({ data }) => ({
      data: { ...data, creatorId: MANIFOLD_SPORTS_USER_IDS[0] },
    }))
    answerRows = [...answerRows, ...driverAnswers('vegas')]
    const ids = async (props: Parameters<typeof getSchedule>[0]) => {
      const response = await getSchedule(props)
      const result = 'result' in response ? response.result : response
      return (result.raceWeekends ?? []).map((w) => w.id)
    }
    expect(await ids({ sport: 'all', league: 'f1' })).toEqual([
      'bdl-f1:374',
      'bdl-f1:380',
    ])
    expect(await ids({ sport: 'f1', league: 'f1' })).toEqual([
      'bdl-f1:374',
      'bdl-f1:380',
    ])
    expect(await ids({ sport: 'all' })).toEqual(['bdl-f1:374'])
    // Still verified sessions only.
    officialRows[3].data.sportsFixture = true
    expect(await ids({ sport: 'all', league: 'f1' })).toEqual(['bdl-f1:374'])

    // With only the race three weeks out, All sports shows no weekend but
    // still offers F1 to pick, which then shows it.
    officialRows = [
      { data: { ...vegas.data, creatorId: MANIFOLD_SPORTS_USER_IDS[0] } },
    ]
    const response = await getSchedule({ sport: 'all' })
    const all = 'result' in response ? response.result : response
    expect(all.raceWeekends).toEqual([])
    expect(all.availableLeagues).toContain('f1')
    expect(await ids({ sport: 'all', league: 'f1' })).toEqual(['bdl-f1:380'])
  })

  it("keeps a market under a weekend /sports doesn't show on its week list (F4213-11)", async () => {
    const vegas = f1(
      'vegas',
      1900,
      'race winner',
      'winner',
      Date.now() + 21 * 24 * HOUR
    )
    vegas.data.sportsEventId = 'bdl-f1:380:1900'
    vegas.data.question = '2026 Las Vegas Grand Prix: race winner'
    officialRows = [...official, ...f1Rows, vegas]
    answerRows = [...answerRows, ...driverAnswers('vegas')]
    // Closes this week, linked to the race three weeks out.
    marketRows = [
      ...marketRows,
      community(
        'vegas-prop',
        'Will the Strip be dry on race night?',
        Date.now() + 3 * 24 * HOUR
      ),
    ]
    linkRows = [{ id: 'vegas-prop', parent_id: 'vegas', relation: 'prop' }]
    linkedElsewhere = [{ id: 'vegas-prop' }]
    const get = async (sport: 'all' | 'f1') => {
      const response = await getSchedule({ sport })
      return 'result' in response ? response.result : response
    }
    const all = await get('all')
    expect(all.upcoming.map((m) => m.id)).toContain('vegas-prop')
    const f1Page = await get('f1')
    expect(f1Page.upcoming.map((m) => m.id)).not.toContain('vegas-prop')
    const lasVegas = f1Page.raceWeekends?.find((w) => w.id === 'bdl-f1:380')
    expect(lasVegas?.sessions[0].related).toEqual([
      { id: 'vegas-prop', kind: 'linked', group: 'props' },
    ])
  })

  it('sends no weekends with a later page', async () => {
    const first = await getSchedule({ sport: 'f1', limit: 1 })
    const page = 'result' in first ? first.result : first
    expect(page.raceWeekends).toHaveLength(1)
    if (!page.nextCursor) return
    const next = await getSchedule({ sport: 'f1', cursor: page.nextCursor })
    const later = 'result' in next ? next.result : next
    expect(later.raceWeekends).toEqual([])
  })
})

it('paginates the full market-backed slate across identical close times', async () => {
  const base = official[0].data
  officialRows = Array.from({ length: 425 }, (_, i) => {
    const id = 'g' + String(i).padStart(4, '0')
    return {
      data: {
        ...base,
        id,
        creatorId: MANIFOLD_SPORTS_USER_IDS[0],
        sportsEventId: 'bdl:nfl:' + (i + 1),
        sportsLeagueKey: 'nfl',
        sportsMarketType: 'moneyline',
        sportsHomeTeamId: '17',
        sportsAwayTeamId: '9',
      },
    }
  }).reverse()
  const get = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await get({
    sport: 'nfl',
    limit: 400,
    includeRelated: false,
  })
  const page = 'result' in response ? response.result : response
  expect(page.counts.nfl).toBe(425)
  expect(page.games[0]).toMatchObject({
    id: 'g0000',
    sportsEventId: 'bdl:nfl:1',
    sportsLeagueKey: 'nfl',
    home: { answerId: 'g0000-home', entrantId: '17' },
    away: { answerId: 'g0000-away', entrantId: '9' },
  })
  expect(officialPages).toEqual([200, 200, 25])
  expect(page.games).toHaveLength(400)
  const next = await get({ sport: 'nfl', limit: 400, cursor: page.nextCursor! })
  const tail = 'result' in next ? next.result : next
  expect(tail.counts.nfl).toBe(425)
  expect(tail.nextCursor).toBeNull()
  expect([...page.games, ...tail.games].map((game) => game.id)).toEqual(
    Array.from({ length: 425 }, (_, i) => 'g' + String(i).padStart(4, '0'))
  )
})

it('uses the resumption time to order and page an old suspended market', async () => {
  const resumption = kickoff + 60000
  const base = official[0].data
  officialRows = [
    { data: { ...base, id: 'soon' } },
    {
      data: {
        ...base,
        id: 'later',
        sportsStartTimestamp: new Date(resumption + 60000).toISOString(),
      },
    },
  ]
  resumedRows = [
    {
      data: {
        ...base,
        id: 'resumed',
        creatorId: MANIFOLD_SPORTS_USER_IDS[0],
        sportsProvider: 'bdl',
        sportsLeagueKey: 'nfl',
        sportsEventId: 'bdl:nfl:43',
        sportsMarketType: 'moneyline',
        sportsLiveStatus: 'SUSPENDED',
        sportsStartTimestamp: '2020-01-01T00:00:00Z',
        closeTime: Date.parse('2020-01-02T00:00:00Z'),
        sportsResumptionTime: resumption,
      },
    },
  ]
  officialRows.push({
    data: {
      ...resumedRows[0].data,
      id: 'expired',
      sportsEventId: 'bdl:nfl:44',
      closeTime: Date.now() - 60000,
      sportsResumptionTime: Date.now() - 1000,
    },
  })
  const get = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const query = async (cursor?: string) => {
    const response = await get({ sport: 'nfl', limit: 1, cursor })
    return 'result' in response ? response.result : response
  }
  const first = await query(),
    second = await query(first.nextCursor!),
    third = await query(second.nextCursor!)
  expect(first.counts.nfl).toBe(3)
  expect(first.games.map((g) => g.id)).toEqual(['soon'])
  expect(second.games[0]).toMatchObject({
    id: 'resumed',
    gameState: 'suspended',
    resumptionTime: resumption,
  })
  expect(second.nextCursor).toBe(String(resumption) + '_resumed')
  expect(third.games.map((g) => g.id)).toEqual(['later'])
  expect(third.nextCursor).toBeNull()
})

it('uses the legacy single capped close-time scan and original scores when rollout is off', async () => {
  jest.mocked(isSportsBdlEnabled).mockReturnValue(false)
  try {
    const now = Date.now()
    const odds = {
      ...official[0].data,
      creatorId: MANIFOLD_SPORTS_USER_IDS[0],
      sportsEventId: 'odds:americanfootball_nfl:game',
      sportsStartTimestamp: new Date(now - 60000).toISOString(),
      sportsStartKnown: false,
      sportsLiveStatus: 'IN_PLAY',
      sportsLiveMinute: '45',
      sportsHomeScore: 7,
      sportsAwayScore: 3,
      sportsLiveUpdatedTime: now,
      sportsLivePeriod: 1,
    }
    officialRows = [{ data: odds }]
    const pg = createSupabaseDirectClient()
    const read = jest.spyOn(pg, 'manyOrNone')
    const transaction = jest.spyOn(pg, 'tx')
    const getSchedule = sportsSchedule as (
      props: Parameters<typeof sportsSchedule>[0]
    ) => ReturnType<typeof sportsSchedule>
    const response = await getSchedule({ sport: 'all', includeRelated: false })
    const result = 'result' in response ? response.result : response
    const queries = read.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => sql.includes("where data->>'sportsEventId' is not null"))
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain('order by close_time asc')
    expect(queries[0]).toContain('limit 400')
    expect(transaction).not.toHaveBeenCalled()
    expect(result.games[0]).toMatchObject({
      sportsEventId: odds.sportsEventId,
      kickoffKnown: true,
      status: 'live',
      liveScore: { home: 7, away: 3, minute: '45', status: 'IN_PLAY' },
    })
    expect(result.games[0]).not.toHaveProperty('gameState')
    expect(result.games[0].liveScore).not.toHaveProperty('period')
  } finally {
    jest.mocked(isSportsBdlEnabled).mockReturnValue(true)
  }
})

it('serves an official esports moneyline with native answer IDs on the ordinary sport schedule without an esports topic', async () => {
  officialRows = [
    {
      data: {
        ...official[0].data,
        id: 'esports-series',
        creatorId: MANIFOLD_SPORTS_USER_IDS[0],
        sportsEventId: 'bdl:cs:11074817',
        sportsProvider: 'bdl',
        sportsLeagueKey: 'cs',
        sportsMarketType: 'moneyline',
        sportsLeague: 'CS2',
        sportsHomeTeam: 'Spirit',
        sportsAwayTeam: 'Aurora',
      },
    },
  ]
  const endpoint = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const response = await endpoint({ sport: 'esports' })
  const schedule = 'result' in response ? response.result : response
  expect(schedule.sports.filter((s) => s.key === 'esports')).toHaveLength(1)
  expect(schedule.games).toHaveLength(1)
  expect(schedule.games[0]).toMatchObject({
    sport: 'esports',
    sportsLeagueKey: 'cs',
    sportsEventId: 'bdl:cs:11074817',
    home: { name: 'Spirit' },
    away: { name: 'Aurora' },
  })
  expect(schedule.games[0].home.answerId).toBeTruthy()
  expect(schedule.games[0].away.answerId).not.toBe(
    schedule.games[0].home.answerId
  )
})

it('finds verified open fields beyond the first 300 general markets before applying a league limit', async () => {
  const day = 24 * 60 * 60 * 1000
  const field = (id: string, overrides: Record<string, unknown> = {}) => ({
    data: {
      ...official[0].data,
      id,
      creatorId: MANIFOLD_SPORTS_USER_IDS[0],
      sportsEventId: 'bdl:pga:101',
      sportsProvider: 'bdl',
      sportsLeagueKey: 'pga',
      sportsMarketType: 'winner',
      closeTime: kickoff + 2 * day,
      ...overrides,
    },
  })
  officialRows = [
    field('later', { closeTime: kickoff + 4 * day }),
    field('first'),
    field('unfiled'),
    field('fixture', { sportsFixture: true }),
    field('other-provider', { sportsProvider: 'odds' }),
    field('settled', { resolution: 'MKT' }),
    field('closed', { closeTime: kickoff - day }),
    field('too-far', { closeTime: kickoff + 8 * day }),
  ]
  gameGroups = officialRows
    .filter((r) => r.data.id !== 'unfiled')
    .map((r) => ({ contract_id: String(r.data.id), group_id: groupId('golf') }))
  marketRows = Array.from({ length: 300 }, (_, i) => ({
    ...props[0],
    id: 'community-' + i,
    creator_id: 'member',
    question: 'Season prop',
    sports_event_id: '',
    group_ids: [groupId('golf')],
    close_time: new Date(kickoff + i * 1000).toISOString(),
  }))
  const get = sportsSchedule as (
    props: Parameters<typeof sportsSchedule>[0]
  ) => ReturnType<typeof sportsSchedule>
  const read = async (props: Parameters<typeof get>[0]) => {
    const res = await get(props)
    return 'result' in res ? res.result : res
  }
  const all = await read({ sport: 'all', daysAhead: 1 })
  expect(all.upcoming).toHaveLength(100)
  expect(all.availableLeagues).toContain('pga')
  expect(
    (await read({ sport: 'golf', league: 'pga', daysAhead: 1 })).upcoming.map(
      (m) => m.id
    )
  ).toEqual(['first', 'later'])
  expect((await read({ sport: 'tennis', league: 'pga' })).upcoming).toEqual([])
  marketRows.push({ ...marketRows[0], id: 'first' })
  expect(
    (await read({ sport: 'golf', league: 'pga' })).upcoming.map(
      (m) => m.closeTime
    )
  ).toEqual([kickoff + 2 * day, kickoff + 4 * day])
})

describe('results', () => {
  const HOUR = 60 * 60 * 1000
  const DAY = 24 * HOUR
  const now = Date.now()
  const get = async (props: Parameters<typeof sportsSchedule>[0]) => {
    const endpoint = sportsSchedule as (
      props: Parameters<typeof sportsSchedule>[0]
    ) => ReturnType<typeof sportsSchedule>
    const response = await endpoint(props)
    return 'result' in response ? response.result : response
  }
  // A game whose market closed `ago` ago and settled an hour later.
  const finished = (
    id: string,
    sport: 'nfl' | 'soccer',
    ago: number,
    extra: Record<string, unknown> = {}
  ) => ({
    data: {
      ...official[sport === 'nfl' ? 0 : 1].data,
      id,
      slug: id,
      sportsEventId: `event-${id}`,
      sportsStartTimestamp: new Date(now - ago - 3 * HOUR).toISOString(),
      closeTime: now - ago,
      resolution: `${id}-home`,
      resolutionTime: now - ago + HOUR,
      ...extra,
    } as Record<string, unknown>,
  })

  it('reaches back a week, newest settlement first, with kickoff and settlement times', async () => {
    officialRows = [...official, finished('last-night', 'nfl', 5 * HOUR)]
    recentRows = [
      // The schedule read has this one too.
      finished('last-night', 'nfl', 5 * HOUR),
      finished('sunday', 'nfl', 3 * DAY),
      finished('saturday', 'soccer', 4 * DAY),
      // Its final is in; it hasn't settled.
      finished('awaiting', 'soccer', 2 * DAY, {
        resolution: undefined,
        resolutionTime: undefined,
        sportsLiveStatus: 'FINISHED',
      }),
    ]
    const all = await get({ sport: 'all' })
    expect(all.results?.map((g) => g.id)).toEqual([
      'last-night',
      'awaiting',
      'sunday',
      'saturday',
    ])
    const sunday = all.results?.find((g) => g.id === 'sunday')
    expect(sunday).toMatchObject({
      startTime: now - 3 * DAY - 3 * HOUR,
      kickoffKnown: true,
      resolutionTime: now - 3 * DAY + HOUR,
      isResolved: true,
    })
    expect(all.results?.find((g) => g.id === 'awaiting')).toMatchObject({
      resolutionTime: null,
      reportedFinal: true,
    })
    // The finished games stay out of the feed and the rail.
    expect(all.games.map((g) => g.id)).toEqual(['nfl', 'soccer'])
    expect(all.counts).toEqual({ nfl: 1, soccer: 1 })
    const nfl = await get({ sport: 'nfl' })
    expect(nfl.results?.map((g) => g.id)).toEqual(['last-night', 'sunday'])

    // One read per first page, on contracts_sports_schedule_idx's predicate,
    // a week back, capped per league.
    const read = recentReads[0]
    for (const part of [
      "data->>'sportsEventId' is not null",
      "visibility = 'public'",
      "token = 'MANA'",
      'coalesce(deleted, false) = false',
      "resolution is distinct from 'CANCEL'",
      'close_time > $1 and close_time <= $2',
      'league_rank <= $4',
      // Each league's latest by when they settled, as the page orders them.
      'order by coalesce(resolution_time, close_time) desc, id desc',
    ])
      expect(read.sql).toContain(part)
    const [from, to, , perStoredLeague, rows] = read.params as [
      Date,
      Date,
      string[],
      number,
      number
    ]
    expect(to.getTime() - from.getTime()).toBe(7 * DAY)
    expect(Math.abs(to.getTime() - now)).toBeLessThan(60_000)
    // Bounds on the read only, well above the 60 a page shows per league.
    expect(perStoredLeague).toBe(300)
    expect(rows).toBe(2000)
    // An Odds API feed is its own league there, though its soccer markets
    // all say 'Soccer'.
    expect(read.sql).toContain("split_part(data->>'sportsEventId', ':', 2)")
    // Both pages used the same read (and the late read beside it).
    expect(recentReads).toHaveLength(2)
    const later = await get({ sport: 'all', cursor: '1_abc' })
    expect(later.results).toBeUndefined()
    expect(recentReads).toHaveLength(2)
  })

  it('adds a game that closed before the week and settled in it', async () => {
    // Suspended past its close, finished yesterday.
    lateRows = [
      finished('resumed', 'nfl', 9 * DAY, { resolutionTime: now - DAY }),
    ]
    recentRows = [finished('sunday', 'nfl', 3 * DAY)]
    const nfl = await get({ sport: 'nfl' })
    expect(nfl.results?.map((g) => g.id)).toEqual(['resumed', 'sunday'])
    const late = recentReads.find((r) => r.sql.includes('resolution_time > $1'))
    // Game markets only, so props can't fill its rows; F1 sessions come
    // whole from the close-time read.
    for (const part of [
      'close_time <= $1',
      "coalesce(data->>'sportsMarketType', 'moneyline') = 'moneyline'",
      "data->>'sportsEventId' not like 'bdl-f1:%'",
    ])
      expect(late?.sql).toContain(part)
  })

  it('keeps 60 results per league, counting the ones the schedule read has', async () => {
    officialRows = [...official, finished('last-night', 'nfl', 5 * HOUR)]
    recentRows = [
      ...Array.from({ length: 62 }, (_, i) =>
        finished(`nfl-${String(i).padStart(2, '0')}`, 'nfl', DAY + i * HOUR)
      ),
      // Older than every NFL game, and another league's.
      finished('derby', 'soccer', 6 * DAY),
    ]
    const all = await get({ sport: 'all' })
    const results = all.results ?? []
    expect(results).toHaveLength(61)
    expect(results[0].id).toBe('last-night')
    expect(results[59].id).toBe('nfl-58')
    expect(results[60].id).toBe('derby')
  })

  // An Odds API soccer final: stored as 'Soccer', its league in the event id.
  const oddsFinal = (id: string, sportKey: string, ago: number) =>
    finished(id, 'soccer', ago, {
      creatorId: MANIFOLD_SPORTS_USER_IDS[0],
      sportsEventId: `odds:${sportKey}:${id}`,
      sportsLeague: 'Soccer',
    })

  it("keeps a league's or a topic's only result behind newer ones in its stored league", async () => {
    recentRows = [
      ...Array.from({ length: 70 }, (_, i) =>
        oddsFinal(
          `mls-${String(i).padStart(2, '0')}`,
          'soccer_usa_mls',
          DAY + i * HOUR
        )
      ),
      oddsFinal('epl-final', 'soccer_epl', 5 * DAY),
    ]
    gameGroups = [{ contract_id: 'epl-final', group_id: 'laliga' }]
    const epl = await get({ sport: 'soccer', league: 'epl' })
    expect(epl.results?.map((g) => g.id)).toEqual(['epl-final'])
    // The soccer page: MLS's 60 newest, and EPL's one.
    const soccer = await get({ sport: 'soccer' })
    const ids = soccer.results?.map((g) => g.id) ?? []
    expect(ids).toHaveLength(61)
    expect(ids).toContain('epl-final')
    // A topic's only game, behind 70 newer ones of the same sport.
    const topic = await get({ sport: 'soccer', topic: 'laliga' })
    expect(topic.results?.map((g) => g.id)).toEqual(['epl-final'])
  })

  it('caps each Odds API soccer feed on its own, not every feed as Soccer', async () => {
    recentRows = [
      ...Array.from({ length: 62 }, (_, i) =>
        oddsFinal(
          `uel-${String(i).padStart(2, '0')}`,
          'soccer_uefa_europa_league',
          DAY + i * HOUR
        )
      ),
      oddsFinal('uecl-final', 'soccer_uefa_europa_conference_league', 6 * DAY),
    ]
    const soccer = await get({ sport: 'soccer' })
    const ids = soccer.results?.map((g) => g.id) ?? []
    expect(ids).toHaveLength(61)
    expect(ids).toContain('uecl-final')
  })

  it('keeps a late settlement behind a backlog from another league', async () => {
    // 120 college games settled this week, long after they closed, and one
    // NFL game settled before them.
    lateRows = [
      ...Array.from({ length: 120 }, (_, i) =>
        finished(`cbk-${String(i).padStart(3, '0')}`, 'nfl', 10 * DAY, {
          sportsLeague: 'NCAAB',
          resolutionTime: now - DAY + i * 60_000,
        })
      ),
      finished('nfl-late', 'nfl', 9 * DAY, { resolutionTime: now - 2 * DAY }),
    ]
    const nfl = await get({ sport: 'nfl' })
    expect(nfl.results?.map((g) => g.id)).toEqual(['nfl-late'])
    const late = recentReads.find((r) => r.sql.includes('resolution_time > $1'))
    expect(late?.sql).toContain('league_rank <= $4')
    expect(late?.params.slice(3)).toEqual([300, 1000])
  })

  it('serves the page without the week when its read fails', async () => {
    officialRows = [...official, finished('last-night', 'nfl', 5 * HOUR)]
    recentRows = [finished('sunday', 'nfl', 3 * DAY)]
    recentFails = true
    const all = await get({ sport: 'all' })
    expect(all.results?.map((g) => g.id)).toEqual(['last-night'])
    expect(all.games.map((g) => g.id)).toEqual(['nfl', 'soccer'])
    // The next request reads again.
    recentFails = false
    const again = await get({ sport: 'all' })
    expect(again.results?.map((g) => g.id)).toEqual(['last-night', 'sunday'])
  })

  const drivers = (contractId: string) =>
    ['Max Verstappen', 'Lando Norris', 'Oscar Piastri'].map((text, index) => ({
      id: `${contractId}-${index}`,
      index,
      contract_id: contractId,
      text,
      prob: 0.5 - index * 0.1,
      pool_yes: 1000,
      pool_no: 1000,
      p: 0.5,
    }))
  const session = (
    id: string,
    sessionId: number,
    tail: string,
    marketType: 'winner' | 'podium',
    ago: number,
    extra: Record<string, unknown> = {}
  ) => ({
    data: {
      id,
      slug: id,
      creatorUsername: 'ManifoldSports',
      creatorId: MANIFOLD_SPORTS_USER_IDS[0],
      question: `2026 Qatar Grand Prix: ${tail}`,
      sportsEventId: `bdl-f1:377:${sessionId}`,
      sportsMarketType: marketType,
      sportsLeague: 'Formula 1',
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: marketType === 'winner',
      closeTime: now - ago,
      sportsStartTimestamp: new Date(now - ago - 2 * HOUR).toISOString(),
      groupSlugs: ['sports-default', 'formula-1'],
      ...extra,
    } as Record<string, unknown>,
  })

  it("lists the week's finished F1 sessions where the page shows F1", async () => {
    recentRows = [
      session('pole', 1884, 'pole position', 'winner', 4 * DAY, {
        resolution: 'pole-0',
        resolutionTime: now - 4 * DAY + 2 * HOUR,
      }),
      // Unverified: another provider's metadata.
      session('race', 1885, 'race winner', 'winner', 3 * DAY, {
        resolution: 'race-0',
        resolutionTime: now - 3 * DAY + 3 * HOUR,
        sportsProvider: 'odds',
      }),
      // Still to settle, and a fixture.
      session('podium', 1885, 'podium', 'podium', 3 * DAY, {
        sportsFixture: true,
      }),
      // Seen cancelled, its N/A still to come.
      session('sprint', 1883, 'sprint winner', 'winner', 5 * DAY, {
        sportsCanceledSince: now - 5 * DAY,
      }),
    ]
    answerRows = ['pole', 'race', 'podium', 'sprint'].flatMap(drivers)
    const all = await get({ sport: 'all' })
    expect(all.results).toEqual([])
    expect(all.raceResults).toHaveLength(1)
    const [w] = all.raceResults ?? []
    expect(w.id).toBe('bdl-f1:377')
    expect(w.groupSlugs).toEqual(['sports-default', 'formula-1'])
    expect(
      w.sessions.map((s) => [s.label, s.status, s.resolutionTime])
    ).toEqual([
      ['Qualifying', 'finished', now - 4 * DAY + 2 * HOUR],
      // The podium hasn't settled.
      ['Race', 'finished', null],
    ])
    expect(w.sessions[1].markets.map((m) => m.id)).toEqual(['race', 'podium'])
    // The verified session makes F1 a league to pick.
    expect(all.availableLeagues).toContain('f1')

    for (const sport of ['f1', 'racing'])
      expect((await get({ sport })).raceResults).toHaveLength(1)
    expect((await get({ sport: 'nfl' })).raceResults).toEqual([])
    expect((await get({ sport: 'all', league: 'nba' })).raceResults).toEqual([])
    // The F1 league: verified markets only.
    const verified = await get({ sport: 'all', league: 'f1' })
    expect(
      verified.raceResults?.flatMap((r) => r.sessions.map((s) => s.label))
    ).toEqual(['Qualifying'])
  })

  it("reads all of a session's markets, also those that closed before the week", async () => {
    // The podium closed in the week and settled; the race winner closed just
    // before it and hasn't.
    recentRows = [
      session('podium', 1885, 'podium', 'podium', 6 * DAY, {
        resolution: 'MKT',
        resolutionTime: now - 6 * DAY + HOUR,
      }),
    ]
    olderRows = [session('race', 1885, 'race winner', 'winner', 7 * DAY + HOUR)]
    answerRows = ['race', 'podium'].flatMap(drivers)
    const all = await get({ sport: 'all' })
    const [w] = all.raceResults ?? []
    expect(w.sessions.map((s) => [s.label, s.resolutionTime])).toEqual([
      ['Race', null],
    ])
    expect(w.sessions[0].markets.map((m) => m.id)).toEqual(['race', 'podium'])
    const lookup = recentReads.find((r) => r.sql.includes('session_markets'))
    expect(lookup?.sql).toContain('as materialized')
    expect(lookup?.params[0]).toEqual(['bdl-f1:377:1885'])
  })

  it('ranks games and sessions together for the 150 it sends', async () => {
    recentRows = [
      ...(['NFL', 'NBA', 'MLB'] as const).flatMap((label) =>
        Array.from({ length: 55 }, (_, i) =>
          finished(
            `${label}-${String(i).padStart(2, '0')}`,
            'nfl',
            DAY + i * HOUR,
            {
              sportsLeague: label,
            }
          )
        )
      ),
      // Settled after every game.
      session('pole', 1884, 'pole position', 'winner', 3 * HOUR, {
        resolution: 'pole-0',
        resolutionTime: now - 2 * HOUR,
      }),
    ]
    answerRows = [
      ...recentRows.slice(0, -1).flatMap(({ data }) => gameAnswers(data)),
      ...drivers('pole'),
    ]
    const all = await get({ sport: 'all' })
    const sessions = (all.raceResults ?? []).flatMap((w) => w.sessions)
    expect(sessions.map((s) => s.label)).toEqual(['Qualifying'])
    expect((all.results ?? []).length + sessions.length).toBe(150)
  })

  it("keeps a topic's page to the finished sessions in it", async () => {
    recentRows = [
      session('pole', 1884, 'pole position', 'winner', 4 * DAY, {
        resolution: 'pole-0',
        resolutionTime: now - 4 * DAY + 2 * HOUR,
      }),
      session('race', 1885, 'race winner', 'winner', 3 * DAY, {
        resolution: 'race-0',
        resolutionTime: now - 3 * DAY + 3 * HOUR,
      }),
    ]
    answerRows = ['pole', 'race', 'podium'].flatMap(drivers)
    // Only the race is in the topic.
    gameGroups = [{ contract_id: 'race', group_id: 'gp-mexico' }]
    const labels = async () =>
      (await get({ sport: 'f1', topic: 'gp-mexico' })).raceResults?.flatMap(
        (r) => r.sessions.map((s) => s.label)
      )
    expect(await labels()).toEqual(['Qualifying', 'Race'])
  })

  it("doesn't put a weekend on a topic's page by a session still on", async () => {
    recentRows = [
      session('pole', 1884, 'pole position', 'winner', 4 * DAY, {
        resolution: 'pole-0',
        resolutionTime: now - 4 * DAY + 2 * HOUR,
      }),
      session('race', 1885, 'race winner', 'winner', 3 * DAY, {
        resolution: 'race-0',
        resolutionTime: now - 3 * DAY + 3 * HOUR,
      }),
    ]
    // The race's podium closes later, and only the race is in the topic.
    officialRows = [session('podium', 1885, 'podium', 'podium', -2 * HOUR)]
    answerRows = ['pole', 'race', 'podium'].flatMap(drivers)
    gameGroups = [{ contract_id: 'race', group_id: 'gp-mexico' }]
    const topic = await get({ sport: 'f1', topic: 'gp-mexico' })
    expect(topic.raceResults).toEqual([])
  })

  it('leaves out a session the schedule read still has on', async () => {
    recentRows = [
      session('pole', 1884, 'pole position', 'winner', 4 * DAY, {
        resolution: 'pole-0',
        resolutionTime: now - 4 * DAY + 2 * HOUR,
      }),
      session('race', 1885, 'race winner', 'winner', 3 * DAY, {
        resolution: 'race-0',
        resolutionTime: now - 3 * DAY + 3 * HOUR,
      }),
    ]
    // The same race's podium closes later, so the race is still on.
    officialRows = [session('podium', 1885, 'podium', 'podium', -2 * HOUR)]
    answerRows = ['pole', 'race', 'podium'].flatMap(drivers)
    const all = await get({ sport: 'all' })
    expect(
      all.raceResults?.flatMap((r) => r.sessions.map((s) => s.label))
    ).toEqual(['Qualifying'])
  })
})

describe('sport families', () => {
  const get = async (props: Parameters<typeof sportsSchedule>[0]) => {
    const endpoint = sportsSchedule as (
      props: Parameters<typeof sportsSchedule>[0]
    ) => ReturnType<typeof sportsSchedule>
    const response = await endpoint(props)
    return 'result' in response ? response.result : response
  }
  let eventId = 1000
  const bdlGame = (
    id: string,
    league: BdlLeagueKey,
    extra: Record<string, unknown> = {}
  ) => ({
    data: {
      ...official[0].data,
      id,
      slug: id,
      creatorId: MANIFOLD_SPORTS_USER_IDS[0],
      sportsEventId: `bdl:${league}:${++eventId}`,
      sportsProvider: 'bdl',
      sportsLeagueKey: league,
      sportsMarketType: 'moneyline',
      sportsLeague: BDL_LEAGUES[league].shortLabel,
      ...extra,
    } as Record<string, unknown>,
  })
  const leagues = (result: { availableLeagues?: string[] }) =>
    [...(result.availableLeagues ?? [])].sort()

  beforeEach(() => {
    officialRows = [
      bdlGame('nba-game', 'nba'),
      bdlGame('wnba-game', 'wnba'),
      bdlGame('ncaab-game', 'ncaab'),
      bdlGame('nfl-game', 'nfl'),
      bdlGame('cbb-game', 'cbb'),
    ]
    gameGroups = []
  })

  it("lists the family's leagues on one sport's page, and serves each there", async () => {
    const nba = await get({ sport: 'nba' })
    expect(nba.games.map((g) => g.id)).toEqual(['nba-game'])
    expect(leagues(nba)).toEqual(['nba', 'ncaab', 'wnba'])
    const family = await get({ sport: 'basketball' })
    expect(leagues(family)).toEqual(['nba', 'ncaab', 'wnba'])
    expect(family.games.map((g) => g.id).sort()).toEqual([
      'nba-game',
      'ncaab-game',
      'wnba-game',
    ])
    // A sibling league picked on /sports/nba.
    const wnba = await get({ sport: 'nba', league: 'wnba' })
    expect(wnba.games.map((g) => g.id)).toEqual(['wnba-game'])
    // Another family's league still shows nothing there.
    expect((await get({ sport: 'nba', league: 'nfl' })).games).toEqual([])
    expect(leagues(await get({ sport: 'nfl' }))).toEqual(['nfl'])
    expect(leagues(await get({ sport: 'all' }))).toEqual([
      'cbb',
      'nba',
      'ncaab',
      'nfl',
      'wnba',
    ])
  })

  it("lists every sport's leagues with games on in every response, for the rail", async () => {
    const every = ['cbb', 'nba', 'ncaab', 'nfl', 'wnba']
    for (const props of [
      { sport: 'nfl' },
      { sport: 'basketball' },
      { sport: 'nba', league: 'wnba' },
      { sport: 'all' },
    ] as const)
      expect([...((await get(props)).railLeagues ?? [])].sort()).toEqual(every)
  })

  it('counts College Baseball under Baseball, not Other', async () => {
    const all = await get({ sport: 'all' })
    expect(all.counts).toEqual({
      nba: 1,
      wnba: 1,
      ncaab: 1,
      nfl: 1,
      baseball: 1,
    })
    const baseball = await get({ sport: 'baseball' })
    expect(baseball.games.map((g) => g.id)).toEqual(['cbb-game'])
    expect(leagues(baseball)).toEqual(['cbb'])
  })

  it("serves a sibling league's results, and lists a league with only results", async () => {
    const hour = 60 * 60 * 1000
    const final = (id: string, league: BdlLeagueKey) =>
      bdlGame(id, league, {
        closeTime: Date.now() - 48 * hour,
        sportsStartTimestamp: new Date(Date.now() - 51 * hour).toISOString(),
        resolution: `${id}-home`,
        resolutionTime: Date.now() - 47 * hour,
      })
    recentRows = [
      final('nba-final', 'nba'),
      final('wnba-final', 'wnba'),
      final('mlb-final', 'mlb'),
    ]
    expect((await get({ sport: 'nba' })).results?.map((g) => g.id)).toEqual([
      'nba-final',
    ])
    expect(
      (await get({ sport: 'nba', league: 'wnba' })).results?.map((g) => g.id)
    ).toEqual(['wnba-final'])
    expect(leagues(await get({ sport: 'baseball' }))).toEqual(['cbb', 'mlb'])
  })
})
