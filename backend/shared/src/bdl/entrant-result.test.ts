import type { Contract, Sports } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { entrantResultFrom, type EntrantResultRead } from './entrant-result'

function fixture(league: 'atp' | 'mma' | 'pga' | 'cs') {
  const field = league === 'pga',
    neutral = league === 'mma'
  const entrants = [2, 5, ...(field || neutral ? [null] : [])]
  const names = [
    'Alpha',
    'Bravo',
    ...(neutral ? ['Draw or no contest'] : field ? ['Other'] : []),
  ]
  const id = 'market'
  const identity = {
    sportsProvider: 'bdl' as const,
    sportsLeagueKey: league,
    sportsEventId:
      'bdl:' + league + ':42' + (league === 'atp' || neutral ? ':2-5' : ''),
    sportsEntrantEvent: { parentId: field ? 42 : 6, season: 2026 },
    sportsCompetitionId: league + '-2026',
    sportsEntrantIds: entrants,
    sportsFundedAnswerIds: names.map((_n, i) => 'id' + i),
    sportsStartKnown: true,
    sportsStartTimestamp: '2026-05-06T10:00:00Z',
    sportsMarketType: field ? ('winner' as const) : ('moneyline' as const),
  }
  const c = {
    ...identity,
    id,
    creatorId: MANIFOLD_SPORTS_USER_IDS[0],
    token: 'MANA',
    visibility: 'public',
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    addAnswersMode: field ? 'ONLY_CREATOR' : 'DISABLED',
    sportsAwayTeamId: '2',
    sportsHomeTeamId: '5',
    sportsAwayTeam: names[0],
    sportsHomeTeam: names[1],
    answers: names.map((text, index) => ({
      id: 'id' + index,
      index,
      text,
      contractId: id,
      isOther: field && index === 2,
    })),
  } as unknown as Contract & Partial<Sports>
  const o: EntrantResultRead = {
    ...identity,
    sportsLiveUpdatedTime: Date.now() - 2,
    sportsLiveStatus: 'FINISHED',
    sportsOfficialWinner: { kind: 'winner', id: 2 },
  }
  return { c, o }
}

it.each(['atp', 'mma', 'pga', 'cs'] as const)(
  'pays the funded %s winner and corrects or refunds from the next official read',
  (league) => {
    const { c, o } = fixture(league)
    expect(entrantResultFrom(c, o)).toEqual({ outcome: 'id0', name: 'Alpha' })
    expect(
      entrantResultFrom(c, {
        ...o,
        sportsOfficialWinner: { kind: 'winner', id: 5, score: '2–0' },
      })
    ).toEqual({ outcome: 'id1', name: 'Bravo', score: '2–0' })
    expect(
      entrantResultFrom(c, {
        ...o,
        sportsLiveStatus: 'CANCELLED',
        sportsOfficialWinner: { kind: 'cancel' },
      })
    ).toEqual({ outcome: 'CANCEL', name: 'N/A' })
  }
)
it('binds all other field winners to native Other and only explicit UFC draws to their funded answer', () => {
  const p = fixture('pga'),
    m = fixture('mma')
  expect(
    entrantResultFrom(p.c, {
      ...p.o,
      sportsOfficialWinner: { kind: 'winner', id: 923 },
    })
  ).toEqual({ outcome: 'id2', name: 'Other' })
  expect(
    entrantResultFrom(m.c, {
      ...m.o,
      sportsOfficialWinner: { kind: 'winner', id: 'draw' },
    })
  ).toEqual({ outcome: 'id2', name: 'Draw or no contest' })
  expect(
    entrantResultFrom(p.c, {
      ...p.o,
      sportsOfficialWinner: { kind: 'winner', id: 'draw' },
    })
  ).toBeUndefined()
  expect(
    entrantResultFrom(m.c, {
      ...m.o,
      sportsOfficialWinner: { kind: 'winner', id: 923 },
    })
  ).toBeUndefined()
})
it('rejects crossed event, participant or native answer bindings, nonfinal reads, fixture markets, and incorrect event types', () => {
  const { c, o } = fixture('atp')
  for (const delta of [
    { sportsProvider: 'odds-api' },
    { sportsFundedAnswerIds: ['id1', 'id0'] },
    { sportsEntrantIds: [5, 2] },
    { sportsEntrantEvent: { parentId: 100, season: 2026 } },
    { sportsEventId: 'bdl:atp:8:2-5' },
    { sportsMarketType: 'winner' },
    { sportsLiveStatus: 'IN_PLAY' },
  ]) {
    expect(
      entrantResultFrom(c, { ...o, ...delta } as EntrantResultRead)
    ).toBeUndefined()
  }
  expect(entrantResultFrom({ ...c, sportsFixture: true }, o)).toBeUndefined()
})
