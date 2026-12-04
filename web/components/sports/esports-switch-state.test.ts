import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { blockedTopicFilter, unblockedSchedule } from './blocked-topics-state'
import {
  alsoHidesEsports,
  ESPORTS_TOPIC_SLUGS,
  esportsTopicSlugs,
  isEsports,
  isEsportsLeague,
  listsEsports,
  withoutEsports,
} from './esports-switch-state'

// Run: TS_NODE_TRANSPILE_ONLY=1 TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' node -r ts-node/register -r tsconfig-paths/register --test components/sports/esports-switch-state.test.ts (from web/)

// As the schedule sends them: a CS2 match, an NBA game, and a Premier League
// game from the older feed (no league key).
const cs2 = {
  id: 'cs2',
  sport: 'esports',
  sportsLeagueKey: 'cs' as const,
  navigationLeagueKey: 'cs' as const,
  groupSlugs: ['cs2', 'esports', 'sports-default'],
}
const nba = {
  id: 'nba',
  sport: 'nba',
  sportsLeagueKey: 'nba' as const,
  navigationLeagueKey: 'nba' as const,
  groupSlugs: ['nba', 'basketball', 'sports-default'],
}
const epl = { id: 'epl', sport: 'soccer', groupSlugs: ['premier-league'] }

describe('isEsportsLeague', () => {
  it('is the four esports leagues', () => {
    for (const league of ['cs', 'dota', 'lol', 'valorant'])
      assert.equal(isEsportsLeague(league), true, league)
  })

  it('is no other league, nor one this build does not know', () => {
    for (const league of ['nba', 'epl', 'mma', 'f1', 'rocket-league', ''])
      assert.equal(isEsportsLeague(league), false, league)
    assert.equal(isEsportsLeague(undefined), false)
    // A key that is an Object method must not read as a league.
    assert.equal(isEsportsLeague('constructor'), false)
  })
})

describe('isEsports', () => {
  it('goes by the sport', () => {
    assert.equal(isEsports({ sport: 'esports' }), true)
    assert.equal(isEsports({ sport: 'soccer' }), false)
  })

  it('goes by either league key when the sport says otherwise', () => {
    assert.equal(isEsports({ sport: 'other', sportsLeagueKey: 'dota' }), true)
    assert.equal(
      isEsports({ sport: 'other', navigationLeagueKey: 'valorant' }),
      true
    )
    assert.equal(isEsports({ sport: 'other', sportsLeagueKey: 'cbb' }), false)
  })
})

describe('withoutEsports', () => {
  it('keeps every other game, in order', () => {
    assert.deepEqual(withoutEsports([cs2, nba, epl, cs2]), [nba, epl])
  })

  it('keeps the week’s markets of other sports', () => {
    const refs = [
      { id: 'a', closeTime: 1, sport: 'esports' },
      { id: 'b', closeTime: 2, sport: 'nfl' },
      {
        id: 'c',
        closeTime: 3,
        sport: 'other',
        sportsLeagueKey: 'lol' as const,
      },
    ]
    assert.deepEqual(withoutEsports(refs), [refs[1]])
  })

  it('leaves a list with no esports as it was', () => {
    assert.deepEqual(withoutEsports([nba, epl]), [nba, epl])
    assert.deepEqual(withoutEsports([]), [])
  })
})

describe('esportsTopicSlugs', () => {
  it('is Esports and its games’ topics before the index loads', () => {
    assert.deepEqual(esportsTopicSlugs(undefined), [
      'esports',
      'cs2',
      'dota-2',
      'league-of-legends',
      'valorant',
    ])
  })

  it('is the same when the index files nothing under esports', () => {
    const index = {
      sports: [{ key: 'esports', slug: 'esports' }],
      topics: [{ slug: 'premier-league', sport: 'soccer' }],
    }
    assert.deepEqual(esportsTopicSlugs(index), [...ESPORTS_TOPIC_SLUGS])
  })

  it('adds the sport’s own topic and the topics filed under it', () => {
    const index = {
      sports: [
        { key: 'nba', slug: 'nba' },
        { key: 'esports', slug: 'e-sports' },
      ],
      topics: [
        { slug: 'counter-strike', sport: 'esports' },
        { slug: 'premier-league', sport: 'soccer' },
        { slug: 'football', sport: 'all' },
      ],
    }
    assert.deepEqual(esportsTopicSlugs(index), [
      ...ESPORTS_TOPIC_SLUGS,
      'e-sports',
      'counter-strike',
    ])
  })

  it('does not repeat a slug', () => {
    const index = {
      sports: [{ key: 'esports', slug: 'esports' }],
      topics: [
        { slug: 'esports', sport: 'esports' },
        { slug: 'cs2', sport: 'esports' },
      ],
    }
    assert.deepEqual(esportsTopicSlugs(index), [...ESPORTS_TOPIC_SLUGS])
  })
})

describe('alsoHidesEsports', () => {
  const none = blockedTopicFilter(undefined, [])

  it('hides a market in an esports topic', () => {
    const hides = alsoHidesEsports(none, ['esports'])
    assert.equal(hides(['cs2', 'esports', 'sports-default']), true)
    assert.equal(hides(['nba', 'sports-default']), false)
    assert.equal(hides([]), false)
    assert.equal(hides(undefined), false)
  })

  it('still hides what the visitor blocked', () => {
    const blocked = blockedTopicFilter(['nba'], ['sports-default'])
    const hides = alsoHidesEsports(blocked, ['esports'])
    assert.equal(hides(['nba']), true)
    assert.equal(hides(['esports']), true)
    assert.equal(hides(['nhl']), false)
  })

  it('takes esports games out of the schedule', () => {
    const hides = alsoHidesEsports(none, ['esports'])
    const { games } = unblockedSchedule([cs2, nba, epl], [], hides, {})
    assert.deepEqual(games, [nba, epl])
  })

  it('hides a market in a game’s topic alone, before the index loads', () => {
    const hides = alsoHidesEsports(none, esportsTopicSlugs(undefined))
    // A community market in CS2 and Sports, but not in Esports.
    assert.equal(hides(['sports-default', 'cs2']), true)
    assert.equal(hides(['dota-2']), true)
    assert.equal(hides(['league-of-legends', 'sports-default']), true)
    assert.equal(hides(['valorant']), true)
    assert.equal(hides(['sports-default', 'nba']), false)
  })
})

describe('listsEsports', () => {
  it('goes by the sports the rail lists, not by what is on', () => {
    assert.equal(listsEsports([{ key: 'nba' }, { key: 'esports' }]), true)
    assert.equal(listsEsports([{ key: 'nba' }, { key: 'soccer' }]), false)
    assert.equal(listsEsports([]), false)
  })
})
