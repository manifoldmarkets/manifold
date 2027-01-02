import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BDL_LEAGUE_KEYS } from 'common/bdl/leagues'
import { Contract, CPMMMultiContract } from 'common/contract'
import { ScheduleGame } from 'common/sports-schedule'
import { winnerMarkets, openWinners, nextFixture } from './season-winner'

const pickWinnerMarket = (...args: Parameters<typeof openWinners>) =>
  openWinners(...args)[0]
const nba = winnerMarkets('nba')
const now = 100
const show = () => false
const winner = (id = nba[0].id, extra: Partial<CPMMMultiContract> = {}) =>
  ({
    id,
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    visibility: 'public',
    isResolved: false,
    closeTime: now + 10,
    groupSlugs: ['nba'],
    shouldAnswersSumToOne: true,
    answers: [0.1, 0.2, 0.3, 0.4].map((prob, i) => ({
      id: String(i),
      contractId: id,
      poolYes: 100 * (1 - prob),
      poolNo: 100 * prob,
      p: 0.5,
      text: 'Team ' + i,
      prob,
    })),
    ...extra,
  } as CPMMMultiContract)

test('family, league, direct and incompatible routes keep their scope', () => {
  assert.ok(nba.length)
  assert.deepEqual(winnerMarkets('basketball').slice(0, nba.length), nba)
  assert.deepEqual(winnerMarkets('all', 'nba'), nba)
  assert.deepEqual(winnerMarkets('basketball', 'nba'), nba)
  assert.deepEqual(winnerMarkets('basketball', 'wnba'), [])
  assert.deepEqual(winnerMarkets('wnba'), [])
  assert.deepEqual(winnerMarkets('nba', 'epl'), [])
  assert.deepEqual(winnerMarkets('soccer', 'nba'), [])
  assert.deepEqual(winnerMarkets('constructor'), [])
  assert.deepEqual(winnerMarkets('all'), [])
  assert.ok(winnerMarkets('cricket').length)
  const ids = BDL_LEAGUE_KEYS.flatMap((key) =>
    winnerMarkets('all', key).map((m) => m.id)
  )
  assert.equal(new Set(ids).size, ids.length)
})

test('both tours advance in order regardless of API order, without crossing league filters', () => {
  const both = winnerMarkets('tennis')
  const men = winnerMarkets('tennis', 'atp')
  const women = winnerMarkets('tennis', 'wta')
  assert.deepEqual(both.slice(0, 3), [men[0], women[0], men[1]])
  const contracts = [
    winner(men[1].id),
    winner(women[0].id),
    winner(men[0].id, { isResolved: true }),
  ]
  assert.equal(
    pickWinnerMarket(both, contracts, show, now)?.market.id,
    women[0].id
  )
  assert.equal(
    pickWinnerMarket(men, contracts, show, now)?.market.id,
    men[1].id
  )
  assert.equal(pickWinnerMarket(women, contracts, show, now + 10), undefined)
})

test('a queued winner resolving before the leader is not promoted', () => {
  const markets = winnerMarkets('tennis')
  const contracts = markets.map((m) => winner(m.id))
  const queue = () =>
    openWinners(markets, contracts, show, now).map((w) => w.contract.id)
  assert.deepEqual(
    queue(),
    markets.map((m) => m.id)
  )
  contracts[1].isResolved = true
  assert.equal(queue()[0], contracts[0].id)
  contracts[0].resolution = 'MKT'
  assert.equal(queue()[0], contracts[2].id)
})

test('missing, closed, hidden, resolved and unsuitable markets drop out', () => {
  const pick = (contracts: Contract[]) =>
    pickWinnerMarket(nba, contracts, show, now)
  assert.equal(pick([]), undefined)
  assert.equal(pick([winner('another')]), undefined)
  assert.equal(
    pickWinnerMarket(nba, [winner()], (slugs) => !!slugs?.includes('nba'), now),
    undefined
  )
  for (const extra of [
    { deleted: true },
    { visibility: 'unlisted' },
    { visibility: 'private' },
    { closeTime: now },
    { closeTime: NaN },
    { closeTime: undefined },
    { resolution: 'CANCEL' },
    { resolutionTime: now - 1 },
    { isResolved: true },
    { resolutions: { a: 100 } },
    { sportsEventId: 'game' },
    { mechanism: 'cpmm-1' },
    { outcomeType: 'NUMBER' },
    { shouldAnswersSumToOne: false },
    { answers: [] },
  ])
    assert.equal(pick([{ ...winner(), ...extra } as Contract]), undefined)
  for (const prob of [NaN, Infinity, -0.01, 1.01]) {
    const bad = winner()
    bad.answers[0].prob = prob
    assert.equal(pick([bad]), undefined)
  }
})

test('only unambiguous answers with usable pools can open a winner ticket', () => {
  for (const patch of [
    { id: '' },
    { id: ' ' },
    { id: '1' },
    { contractId: 'other' },
    { poolYes: NaN },
    { poolNo: Infinity },
    { poolYes: 0 },
    { poolNo: -1 },
    { p: NaN },
    { p: '0.5' },
    { p: 0 },
    { p: 1 },
  ]) {
    const c = winner()
    Object.assign(c.answers[0], patch)
    assert.equal(pickWinnerMarket(nba, [c], show, now), undefined)
  }
})

test('linked winner prices wait for consistent snapshots across every pool', () => {
  const c = winner()
  c.mechanism = 'cpmm-multi-2'
  const a = c.answers[0]
  Object.assign(a, { poolYes: 60, poolNo: 40, prob: 2 / 3 })
  const pick = () => pickWinnerMarket(nba, [c], show, now)
  assert.equal(pick(), undefined)
  a.p = 0.75
  assert.equal(pick()?.leaders[0].id, a.id)
  a.prob += 1e-12
  assert.ok(pick())
  a.resolutionTime = now
  a.poolYes = NaN
  assert.equal(pick(), undefined)
})

test('the answer picker count and leaders exclude resolved answers even during partial updates', () => {
  const c = winner()
  c.answers[0].resolutionTime = now
  c.answers[3].resolution = 'NO'
  const selected = pickWinnerMarket(nba, [c], show, now)
  assert.equal(selected?.answerCount, 2)
  assert.deepEqual(
    selected?.leaders.map((a) => a.id),
    ['2', '1']
  )
  assert.equal(c.answers.length, 4)
})

test('leaders are live probabilities without normalizing or mutating the original field', () => {
  const c = winner()
  assert.deepEqual(
    pickWinnerMarket(nba, [c], show, now)?.leaders.map((a) => a.prob),
    [0.4, 0.3, 0.2]
  )
  assert.deepEqual(
    c.answers.map((a) => a.prob),
    [0.1, 0.2, 0.3, 0.4]
  )
  c.mechanism = 'cpmm-multi-2'
  c.answers[3].resolution = 'NO'
  assert.deepEqual(
    pickWinnerMarket(nba, [c], show, now)?.leaders.map((a) => a.prob),
    [0.3, 0.2, 0.1]
  )
})

test('the fixture shortcut selects the earliest other eligible game and expires at kickoff or close', () => {
  const game = (
    id: string,
    startTime: number,
    extra: Partial<ScheduleGame> = {}
  ) =>
    ({
      id,
      status: 'upcoming',
      gameState: 'scheduled',
      startTime,
      closeTime: startTime,
      ...extra,
    } as ScheduleGame)
  const games = [
    game('later', 170),
    game('featured', 102),
    game('next', 150, { closeTime: 145 }),
    game('prior', 101, { closeTime: now }),
    game('live', 105, { status: 'live' }),
    game('void', 107, { isCanceled: true }),
    game('final', 106, { reportedFinal: true }),
    game('settling', 104, { gameState: 'settling' }),
    game('resolved', 115, { isResolved: true }),
    game('paused', 110, { gameState: 'suspended' }),
    game('started', now, { closeTime: 200 }),
  ]
  assert.equal(nextFixture(games, 'featured', now)?.id, 'next')
  assert.equal(nextFixture(games, 'featured', 145)?.id, 'later')
  assert.equal(nextFixture(games, 'featured', 170), undefined)
  assert.equal(nextFixture([game('only', 110)], 'only', now), undefined)
})
