import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SportInfo, SportsSubtopic } from 'common/sports-schedule'
import { DAY_MS } from 'common/util/time'
import {
  futuresSections,
  marketFitsSport,
  sportsIndexBySlug,
} from './sports-market-filter'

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
    market('other', 'Who wins the dunk contest?', 10, 40),
    market('other', 'Who wins the dunk contest?', 10, 40),
    market('closing', 'Closes this week', 10, 3),
  ]
  const { futures: shown, rest } = futuresSections(
    { futures, trending, fits: (c) => c.id !== 'closing' },
    NOW
  )
  // Three headline futures pinned, most traded first; then the rest by
  // volume, the other headline ones included.
  assert.deepEqual(
    shown.map((c) => c.id),
    ['champ', 'mvp', 'finals', 'trade', 'title', 'rookie']
  )
  // Trending leaves out the futures, the closing-this-week one, repeats.
  assert.deepEqual(
    rest.map((c) => c.id),
    ['soon', 'other']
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
