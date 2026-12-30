import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  SPORT_CATEGORIES,
  sportForMarket,
  SportInfo,
  SportsSubtopic,
} from 'common/sports-schedule'
import { DAY_MS } from 'common/util/time'
import {
  closingPreview,
  futuresSections,
  marketFitsSport,
  marketInLeague,
  marketSport,
  sportsIndexBySlug,
} from './sports-market-filter'

test('closing links exclude unavailable, hidden or out-of-scope contracts and cap the earliest distinct three', () => {
  const open = (id: string, closeTime = 11) => ({
    id,
    closeTime,
    creatorId: 'creator',
    deleted: false,
    isResolved: false,
    visibility: 'public' as const,
    groupSlugs: ['soccer'],
  })
  const markets = [
    open('old-response'),
    { ...open('hidden'), groupSlugs: ['esports'] },
    { ...open('unlisted'), visibility: 'unlisted' as const },
    { ...open('deleted'), deleted: true },
    { ...open('settled'), isResolved: true },
    { ...open('void'), resolution: 'CANCEL' as const },
    open('closed', 10),
    open('bad', Infinity),
    open('nan', NaN),
    open('fourth', 15),
    open('third', 14),
    open('first', 12),
    open('first', 12),
    open('second', 13),
  ]
  const refs = markets.slice(1)
  const shown = closingPreview(
    markets,
    refs,
    undefined,
    (slugs) => !!slugs?.includes('esports'),
    10
  )
  assert.deepEqual(
    shown.map((m) => m.id),
    ['first', 'second', 'third']
  )
  for (const league of ['nba', null] as const)
    assert.deepEqual(
      closingPreview(markets, refs, league, () => false, 10),
      []
    )
})

test('closing links follow refreshed schedule deadlines with cached market IDs', () => {
  const market = {
    creatorId: 'creator',
    visibility: 'public' as const,
    isResolved: false,
    deleted: false,
    groupSlugs: ['nba'],
  }
  const cached = [
    { ...market, id: 'a', closeTime: 11 },
    { ...market, id: 'b', closeTime: 20 },
  ]
  const preview = (a: number, b: number) =>
    closingPreview(
      cached,
      [
        { id: 'a', closeTime: a },
        { id: 'b', closeTime: b },
      ],
      undefined,
      () => false,
      12
    ).map(({ id, closeTime }) => [id, closeTime])
  assert.deepEqual(preview(11, 20), [['b', 20]])
  assert.deepEqual(preview(25, 20), [
    ['b', 20],
    ['a', 25],
  ])
  assert.deepEqual(preview(25, 12), [['a', 25]])
  assert.equal(cached[0].closeTime, 11)
})

const sport = (
  key: string,
  slug: string | undefined,
  groupIds: string[]
): SportInfo => ({
  key,
  label: key,
  longLabel: key,
  emoji: '',
  groupIds,
  slug,
})
const topic = (
  id: string,
  slug: string,
  sportKey: SportsSubtopic['sport']
): SportsSubtopic => ({
  id,
  slug,
  label: slug,
  sport: sportKey,
  groupIds: [id],
  totalMembers: 1,
})

// The NBA owns the Basketball topic (as on prod), which also groups sports.
const index = sportsIndexBySlug({
  sports: [
    sport('nba', 'nba', ['nba-id', 'basketball-id']),
    sport('wnba', 'wnba', ['wnba-id']),
    sport('f1', 'formula-1', ['f1-id']),
    sport('mma', 'mma', ['mma-id']),
    sport('chess', 'chess', ['chess-id']),
  ],
  topics: [
    topic('basketball-id', 'basketball', 'all'),
    topic('lakers-id', 'lakers', 'nba'),
    topic('constructors-id', 'f1-constructors', 'f1'),
    topic('betting-id', 'sports-betting', 'all'),
  ],
})

test('a market shows on its own sport and its family, never a neighbour', () => {
  const nba = { groupSlugs: ['nba', 'sports-default'] }
  assert.ok(marketFitsSport(nba, 'nba', index))
  assert.ok(marketFitsSport(nba, 'basketball', index))
  assert.ok(!marketFitsSport(nba, 'wnba', index))
  // A WNBA market is Basketball's, not the NBA's.
  assert.ok(marketFitsSport({ groupSlugs: ['wnba'] }, 'basketball', index))
  assert.ok(!marketFitsSport({ groupSlugs: ['wnba'] }, 'nba', index))
  // An F1 market in a subtopic is F1's (Motorsport's), not Basketball's.
  const f1 = { groupSlugs: ['f1-constructors', 'sports-betting'] }
  assert.ok(!marketFitsSport(f1, 'basketball', index))
  assert.ok(marketFitsSport(f1, 'racing', index))
  // Chess is its own sport, whatever MMA's search returns.
  assert.ok(!marketFitsSport({ groupSlugs: ['chess'] }, 'mma', index))
})

test("a sport's own topics file markets the way the server's ids do", () => {
  // Only in the Basketball topic, which the NBA owns.
  assert.ok(marketFitsSport({ groupSlugs: ['basketball'] }, 'nba', index))
  assert.ok(marketFitsSport({ groupSlugs: ['lakers'] }, 'basketball', index))
  // Official markets go by their league first.
  assert.ok(
    marketFitsSport({ sportsLeague: 'NBA', groupSlugs: [] }, 'nba', index)
  )
})

test('a market in a narrow and a broad sport files under the narrow one, as on the server', () => {
  // Each curated sport's first topic id stands in for its slug.
  const curated = sportsIndexBySlug({
    sports: SPORT_CATEGORIES.filter((c) => c.groupIds.length > 0).map((c) =>
      sport(c.key, c.groupIds[0], [c.groupIds[0]])
    ),
    topics: [],
  })
  const firsts = SPORT_CATEGORIES.filter((c) => c.groupIds.length > 0)
  for (const a of firsts)
    for (const b of firsts) {
      const groupIds = [a.groupIds[0], b.groupIds[0]]
      assert.equal(
        marketSport({ groupSlugs: groupIds }, curated),
        sportForMarket({ groupIds }),
        `${a.key} + ${b.key}`
      )
    }
  // The NBA and WNBA together: the WNBA's, on either page.
  const both = { groupSlugs: ['nba', 'wnba'] }
  assert.equal(marketSport(both, index), 'wnba')
  assert.ok(!marketFitsSport(both, 'nba', index))
  assert.ok(marketFitsSport(both, 'basketball', index))
})

test("a league picked keeps community markets in its topic or its sport's only league", () => {
  assert.ok(marketInLeague({ groupSlugs: ['f1-constructors'] }, 'f1', index))
  assert.ok(marketInLeague({ groupSlugs: ['lakers'] }, 'nba', index))
  assert.ok(!marketInLeague({ groupSlugs: ['lakers'] }, 'wnba', index))
  assert.ok(marketInLeague({ groupSlugs: ['epl'] }, 'epl', index))
  // Soccer has many leagues: its sport alone doesn't say which.
  const soccer = sportsIndexBySlug({
    sports: [sport('soccer', 'soccer', ['soccer-id'])],
    topics: [],
  })
  assert.ok(!marketInLeague({ groupSlugs: ['soccer'] }, 'epl', soccer))
})

test('markets with no sport, or only grouping topics, show on no sport', () => {
  assert.ok(!marketFitsSport({ groupSlugs: [] }, 'nba', index))
  assert.ok(!marketFitsSport({}, 'basketball', index))
  assert.ok(
    !marketFitsSport(
      { groupSlugs: ['sports-default', 'sports-betting'] },
      'basketball',
      index
    )
  )
})

const NOW = Date.UTC(2026, 11, 2)
const market = (
  id: string,
  question: string,
  volume: number,
  closeInDays: number
) => ({ id, question, volume, closeTime: NOW + closeInDays * DAY_MS })

test('futures: headline ones first, then by volume; each market once', () => {
  const futures = [
    market('mvp', 'Who will win NBA MVP?', 500, 180),
    market('champ', 'NBA Champion 2027', 900, 200),
    market('trade', 'Will LeBron be traded?', 5000, 60),
    market('soon', 'Lakers win tonight?', 9000, 1),
    market('finals', 'Who makes the NBA Finals?', 100, 190),
    market('title', 'Will the Knicks win the title?', 50, 190),
    market('rookie', 'Rookie of the Year', 20, 190),
  ]
  const trending = [
    market('soon', 'Lakers win tonight?', 9000, 1),
    market('trade', 'Will LeBron be traded?', 5000, 60),
    market('dunk', 'Who wins the dunk contest?', 10, 40),
    market('dunk', 'Who wins the dunk contest?', 10, 40),
    market('closing', 'Closes this week', 10, 3),
    market('week2', 'Lakers over .500 by Dec 12?', 30, 10),
  ]
  const { futures: shown, rest } = futuresSections(
    {
      futures: [...futures, market('week3', 'Knicks streak?', 40, 12)],
      trending,
      fits: (c) => c.id !== 'closing',
    },
    NOW
  )
  // Three headline futures pinned, most traded first; then every other
  // long-dated one by volume, whichever search found it.
  assert.deepEqual(
    shown.map((c) => c.id),
    ['champ', 'mvp', 'finals', 'trade', 'title', 'rookie', 'dunk']
  )
  // The rest: what's left, trending first, then the popular ones; no
  // repeats, nothing the page leaves out.
  assert.deepEqual(
    rest.map((c) => c.id),
    ['soon', 'week2', 'week3']
  )
  for (const c of rest) assert.ok(!shown.some((f) => f.id === c.id))
})

test('futures only take markets that fit the page', () => {
  const { futures, rest } = futuresSections(
    {
      futures: [market('a', 'NBA Champion', 10, 100)],
      trending: [market('b', 'NBA Champion', 10, 100)],
      fits: () => false,
    },
    NOW
  )
  assert.deepEqual([futures, rest], [[], []])
})
