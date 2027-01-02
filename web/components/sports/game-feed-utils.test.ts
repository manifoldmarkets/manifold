import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { ScheduleGame, ScheduleTeam } from 'common/sports-schedule'
import {
  compareGameStartTime,
  compareGameVolume,
  gameScore,
  observedGameLabel,
  previewGameState,
  groupScheduleDays,
  scheduleDayKey,
  getGameDisplayTeams,
  selectFeaturedGame,
} from './game-feed-utils'

const home: ScheduleTeam = {
  answerId: 'home-answer',
  name: 'Home',
  shortName: 'HOM',
  flag: '',
  imageUrl: null,
  color: null,
  prob: 0.6,
}
const away: ScheduleTeam = {
  ...home,
  answerId: 'away-answer',
  name: 'Away',
  shortName: 'AWY',
  prob: 0.4,
}

test('scoreboards and previews wait for both scores and prefer a reported final', () => {
  const liveScore = { home: 0, away: 1, minute: '45+2', status: 'IN_PLAY' }
  const finalScore = { home: 2, away: 1 }
  assert.equal(gameScore({ liveScore: null, finalScore: null }), null)
  for (const side of ['home', 'away']) {
    assert.equal(
      gameScore({
        liveScore: { ...liveScore, [side]: null },
        finalScore: null,
      }),
      null
    )
  }
  assert.deepEqual(gameScore({ liveScore, finalScore: null }), {
    home: 0,
    away: 1,
  })
  assert.deepEqual(gameScore({ liveScore, finalScore }), finalScore)
})

test('live previews share the observed clock, including stoppage time, without inventing a clock', () => {
  const live = {
    status: 'live',
    sport: 'nba',
    liveScore: null,
  } as ScheduleGame
  assert.equal(observedGameLabel(live), null)
  // The schedule shortens only this generic fallback to "Live". A clock
  // or a more specific provider status must keep its original wording.
  assert.equal(
    observedGameLabel({ ...live, gameState: 'live' }),
    isSportsBdlEnabled() ? 'In progress' : null
  )
  assert.equal(
    observedGameLabel({
      ...live,
      gameState: 'live',
      period: 3,
      clock: '04:12',
    }),
    isSportsBdlEnabled() ? 'Q3 04:12' : null
  )
  assert.equal(
    observedGameLabel({
      ...live,
      sport: 'soccer',
      liveScore: { home: 0, away: 1, minute: '45+2', status: 'IN_PLAY' },
    }),
    isSportsBdlEnabled() ? '45+2′' : null
  )
})

test('live previews keep terminal flags distinct from kickoff and interrupted play', () => {
  const live = { gameState: 'live', isResolved: false } as const
  assert.equal(previewGameState(live), 'live')
  assert.equal(previewGameState({ ...live, reportedFinal: true }), 'settling')
  assert.equal(
    previewGameState({ isResolved: false, reportedFinal: true }),
    'settling'
  )
  assert.equal(previewGameState({ ...live, isResolved: true }), 'final')
  assert.equal(
    previewGameState({ ...live, isResolved: true, isCanceled: true }),
    'canceled'
  )
  assert.equal(
    previewGameState({ ...live, gameState: 'suspended' }),
    'suspended'
  )
  assert.equal(previewGameState({ isResolved: false }), undefined)
})

test('versus ordering keeps scores, probabilities and bet targets with each team', () => {
  const scores = gameScore({
    liveScore: { home: 21, away: 17, minute: null, status: 'IN_PROGRESS' },
    finalScore: null,
  })
  assert.ok(scores)
  const teams = getGameDisplayTeams({ home, away, draw: null })
  assert.deepEqual(
    teams.map(({ team, side, outcome }) => ({
      answerId: team.answerId,
      probability: team.prob,
      score: scores[side],
      outcome,
    })),
    [
      {
        answerId: 'away-answer',
        probability: 0.4,
        score: 17,
        outcome: 'teamB',
      },
      {
        answerId: 'home-answer',
        probability: 0.6,
        score: 21,
        outcome: 'teamA',
      },
    ]
  )
})

test('soccer keeps the home team first and leaves the draw separate', () => {
  const scores = { home: 0, away: 1 }
  const teams = getGameDisplayTeams({
    home,
    away,
    draw: { answerId: 'draw-answer', prob: 0.2 },
  })
  assert.deepEqual(
    teams.map(({ team, outcome, side }) => [
      team.answerId,
      outcome,
      scores[side],
    ]),
    [
      ['home-answer', 'teamA', 0],
      ['away-answer', 'teamB', 1],
    ]
  )
})

test('local day filters, headings and date chips use the resumption without moving an F1 session or the original kickoff', () => {
  const at = (day: number, hour: number) =>
    new Date(2026, 6, day, hour).getTime()
  const original = at(1, 19)
  const moved = {
    id: 'moved',
    startTime: original,
    gameState: 'suspended' as const,
    resumptionTime: at(5, 19),
  }
  const event = { id: 'race', startTime: at(5, 17) }
  const next = { id: 'next', startTime: at(6, 10) }
  const all = [next, event, moved]
  const key = scheduleDayKey(moved)
  assert.equal(key, '2026-07-05')
  assert.deepEqual(
    all.filter((item) => scheduleDayKey(item) === key).map((item) => item.id),
    ['race', 'moved']
  )
  assert.deepEqual(
    groupScheduleDays(all, at(5, 9)).map(({ key, label, items }) => [
      key,
      label,
      items.map((i) => i.id),
    ]),
    [
      ['2026-07-05', 'Today', ['race', 'moved']],
      ['2026-07-06', 'Tomorrow', ['next']],
    ]
  )
  assert.equal(moved.startTime, original)
})

type FeedGame = Pick<ScheduleGame, 'id' | 'status' | 'startTime' | 'volume'>

test('featured selection prefers live games and does not reorder its input', () => {
  const games: FeedGame[] = [
    { id: 'finished', status: 'finished', startTime: 1, volume: 10000 },
    { id: 'upcoming', status: 'upcoming', startTime: 4, volume: 1000 },
    { id: 'live-low', status: 'live', startTime: 2, volume: 10 },
    { id: 'live-high', status: 'live', startTime: 3, volume: 20 },
  ]
  const originalOrder = games.map((game) => game.id)
  assert.equal(selectFeaturedGame(games)?.id, 'live-high')
  assert.deepEqual(
    games.map((game) => game.id),
    originalOrder
  )
  assert.equal(selectFeaturedGame([games[0]]), undefined)
  assert.equal(selectFeaturedGame([]), undefined)
})

test('volume sorting handles invalid numbers and breaks ties by start time', () => {
  const game = (id: string, volume: number, startTime: number): FeedGame => ({
    id,
    volume,
    startTime,
    status: 'upcoming',
  })
  const games = [
    game('invalid', NaN, 5),
    game('later', 100, 3),
    game('first', 100, 2),
    game('negative', -1, 4),
    game('infinite', Infinity, 6),
  ]
  assert.deepEqual(
    games.sort(compareGameVolume).map((g) => g.id),
    ['first', 'later', 'negative', 'invalid', 'infinite']
  )
  assert.deepEqual(
    [game('high-volume', 1000, 2), game('earlier', 1, 1)]
      .sort(compareGameStartTime)
      .map((g) => g.id),
    ['earlier', 'high-volume']
  )
})

test('featured game stays put across pagination and volume changes, but yields to live games', () => {
  const first: FeedGame = {
    id: 'first',
    status: 'upcoming',
    startTime: 1,
    volume: 10,
  }
  const later: FeedGame = {
    id: 'later',
    status: 'upcoming',
    startTime: 2,
    volume: 100,
  }
  assert.equal(selectFeaturedGame([first, later], first.id)?.id, first.id)
  const live = { ...later, status: 'live' as const }
  assert.equal(selectFeaturedGame([first, live], first.id)?.id, live.id)
  const biggerLive = { ...first, status: 'live' as const, volume: 1000 }
  assert.equal(selectFeaturedGame([biggerLive, live], live.id)?.id, live.id)
  assert.equal(
    selectFeaturedGame([{ ...live, status: 'finished' }, first], live.id)?.id,
    first.id
  )
  assert.equal(selectFeaturedGame([later], first.id)?.id, later.id)
})
