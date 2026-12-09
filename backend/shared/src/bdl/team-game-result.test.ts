import type { CPMMMultiContract } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { SPORTS_CALENDAR } from 'common/sports-calendar'
import { sportsResultFrom } from './sports-result'

function sample(league: 'epl' | 'ncaab', paid = false) {
  const phase = SPORTS_CALENDAR.find(
    (p) => p.bdlLeagueKey === league && p.autoResolve && !p.locked
  )!
  const facts = {
    sportsLeagueKey: league,
    sportsProvider: 'bdl',
    sportsMarketType: 'moneyline',
    sportsStartKnown: true,
    sportsEventId: `bdl:${league}:1234`,
    sportsCompetitionId: phase.competitionId,
    sportsCompetitionPhase: phase.phase,
    sportsStartTimestamp: '2026-09-06T13:00:00Z',
    sportsHomeTeamId: '9',
    sportsAwayTeamId: '14',
    sportsHomeTeam: 'Everton',
    sportsAwayTeam: 'Manchester United',
    sportsLiveStatus: 'FINISHED',
    sportsHomeScore: 2,
    sportsAwayScore: 2,
    sportsLiveMinute: null,
    sportsLiveUpdatedTime: Date.parse('2026-09-06T15:00:00Z'),
  } as const
  const names =
    league === 'epl'
      ? ['Everton', 'Manchester United', 'Draw']
      : ['Manchester United', 'Everton']
  const answers = names.map((name, i) => ({
    id: 'share' + i,
    text: name,
    index: i,
    contractId: 'market',
    ...(paid
      ? {
          resolution: i === 0 ? 'YES' : 'NO',
          resolutionTime: facts.sportsLiveUpdatedTime,
        }
      : {}),
  }))
  const c = {
    ...facts,
    id: 'market',
    creatorId: MANIFOLD_SPORTS_USER_IDS[0],
    token: 'MANA',
    visibility: 'public',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    addAnswersMode: 'DISABLED',
    answers,
    sportsFundedAnswerIds: answers.map((a) => a.id),
    sportsEntrantIds: league === 'epl' ? [9, 14, null] : [14, 9],
    sportsAttentionReason: 'Bracket disagrees',
    isResolved: paid,
    ...(paid ? { resolution: 'share0' } : {}),
  } as unknown as CPMMMultiContract
  return { c, facts }
}
it.each([false, true])(
  'maps the official three-way score to the issued draw, including after payout (%s)',
  (paid) => {
    const { c, facts } = sample('epl', paid)
    expect(sportsResultFrom(c, facts)).toEqual({
      outcome: 'share2',
      name: 'Draw',
      score: '2–2',
    })
    expect(sportsResultFrom(c, { ...facts, sportsAwayScore: 3 })).toEqual({
      outcome: 'share1',
      name: 'Manchester United',
      score: '3–2',
    })
    expect(
      sportsResultFrom(c, {
        ...facts,
        sportsLiveStatus: 'CANCELLED',
        sportsHomeScore: null,
        sportsAwayScore: null,
      })
    ).toEqual({ outcome: 'CANCEL', name: 'N/A' })
  }
)
it('uses the college final over an attention item and requires a winner', () => {
  const { c, facts } = sample('ncaab', true)
  expect(
    sportsResultFrom(c, {
      ...facts,
      sportsHomeScore: 77,
      sportsAwayScore: 71,
    })
  ).toEqual({ outcome: 'share1', name: 'Everton', score: '77–71' })
  expect(sportsResultFrom(c, facts)).toBeUndefined()
})
it('rejects a different identity or stale binding, including on a previously paid market', () => {
  const { c, facts } = sample('epl', true)
  expect(
    sportsResultFrom(c, { ...facts, sportsEventId: 'bdl:epl:1235' })
  ).toBeUndefined()
  expect(
    sportsResultFrom(c, { ...facts, sportsAwayTeamId: '19' })
  ).toBeUndefined()
  expect(
    sportsResultFrom(c, { ...facts, sportsLiveStatus: 'IN_PLAY' })
  ).toBeUndefined()
  expect(
    sportsResultFrom(c, { ...facts, sportsAwayScore: NaN })
  ).toBeUndefined()
  expect(
    sportsResultFrom(
      {
        ...c,
        answers: c.answers.map((a, i) =>
          i === 2 ? { ...a, id: 'replacement' } : a
        ),
      },
      facts
    )
  ).toBeUndefined()
})
