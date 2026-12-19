import { BinaryContract, CPMMMultiContract, Contract } from './contract'
import { HOUR_MS, DAY_MS } from './util/time'
import {
  welcomePick,
  welcomeSlate,
  welcomeTipRank,
  visibleWelcomePicks,
} from './welcome-picks'

const now = Date.UTC(2026, 11, 19)
const binary = (id: string, props: Partial<BinaryContract> = {}) =>
  ({
    id,
    question: 'Will ' + id + ' reach the target?',
    outcomeType: 'BINARY',
    mechanism: 'cpmm-1',
    token: 'MANA',
    visibility: 'public',
    isResolved: false,
    p: 0.5,
    pool: { YES: 50, NO: 50 },
    uniqueBettorCount: 20,
    ...props,
  } as BinaryContract)
const multi = (id: string, probs: number[]) =>
  ({
    id,
    question: 'Who wins the ' + id + ' tournament?',
    outcomeType: 'MULTIPLE_CHOICE',
    mechanism: 'cpmm-multi-2',
    token: 'MANA',
    visibility: 'public',
    isResolved: false,
    shouldAnswersSumToOne: true,
    addAnswersMode: 'DISABLED',
    uniqueBettorCount: 20,
    answers: probs.map((prob, i) => ({
      id: id + i,
      text: 'Team ' + i,
      contractId: id,
      prob,
    })),
  } as CPMMMultiContract)
const choices = [multi('game', [0.3, 0.7]), multi('cup', [0.5, 0.3, 0.2])]
const contenders = [multi('president', [0.09, 0.51, 0.4]), binary('nomination')]
const game = (name: string, hours: number, volume = 1500, traders = 10) => ({
  ...multi(name, [0.35, 0.65]),
  question: name + ' vs Boston Celtics',
  sportsStartTimestamp: new Date(now + hours * HOUR_MS).toISOString(),
  closeTime: now + (hours + 3) * HOUR_MS,
  volume,
  uniqueBettorCount: traders,
})
const moon = binary('moon', {
  question: 'Will a human walk on the Moon again before 2030?',
})
const mars = binary('mars', { question: 'Will Starship reach Mars by 2030?' })
const pools = {
  sports: [game('league', 8), game('cup', 24), game('late', 54)],
  election: contenders,
  politics: [
    binary('mayor', { question: 'Will New York elect a new mayor next year?' }),
  ],
  featured: [moon, mars],
  other: [
    binary('netflix', { question: 'Will Netflix win an Oscar next year?' }),
  ],
}
const ids = (
  p: Parameters<typeof welcomeSlate>[0],
  unavailable: string[] = []
) =>
  visibleWelcomePicks(welcomeSlate(p, now, 10), unavailable).map(
    (x) => x.contract.id
  )

it('prioritizes the next day, then the next three days, then a week, retaining spotlight order within a window', () => {
  const sports = [
    game('finals', 2000),
    game('week', 160),
    game('next', 30),
    game('first', 21),
    game('second', 7),
  ]
  expect(ids({ ...pools, sports })).toEqual(['first', 'president', 'moon'])
  expect(ids({ ...pools, sports }, ['first', 'second'])[0]).toBe('next')
  expect(ids({ ...pools, sports }, ['first', 'second', 'next'])[0]).toBe('week')
  expect(
    ids({ ...pools, sports }, ['first', 'second', 'next', 'week'])
  ).toEqual(['president', 'moon'])
})

it('each slot picks its own reserve even if the question closes on screen', () => {
  expect(ids(pools, ['league'])).toEqual(['cup', 'president', 'moon'])
  expect(ids(pools, ['president', 'moon'])).toEqual([
    'league',
    'nomination',
    'mars',
  ])
  expect(
    ids(pools, ['league', 'cup', 'president', 'nomination', 'moon', 'mars'])
  ).toEqual(['late', 'mayor', 'netflix'])
  expect(ids({ ...pools, sports: [], election: [], featured: [] })).toEqual([
    'mayor',
    'netflix',
  ])
  expect(
    ids({ sports: [], election: [], politics: [], featured: [], other: [] })
  ).toEqual([])
  expect(
    ids({ ...pools, featured: [{ ...moon, isResolved: true }, mars] })
  ).toEqual(['league', 'president', 'mars'])
})

it('checks real game times, activity and close times, including live revalidation', () => {
  const sports = [
    game('started', -1),
    game('future', 7 * 24 + 1),
    game('quiet', 10, 120, 6),
    game('thin', 10, 8000, 4),
    { ...game('closed', 12), isResolved: true },
    { ...game('invalid', 8), sportsStartTimestamp: '??' },
    {
      ...choices[0],
      question: 'Which team wins the NBA Finals?',
      closeTime: now + DAY_MS,
    },
    game('active', 6, 1000, 5),
  ]
  const candidates = welcomeSlate({ ...pools, sports }, now, 10)
  const active = candidates[0]
  expect(active.contract.id).toBe('active')
  expect(
    welcomePick(active.contract, now, 10, active.answer?.id, active.slot)
  ).toBeDefined()
  expect(
    welcomePick(
      active.contract,
      now + 6 * HOUR_MS,
      10,
      active.answer?.id,
      active.slot
    )
  ).toBeUndefined()
  expect(welcomePick(active.contract, now, 10)).toBeUndefined()
  const headToHead = {
    ...choices[0],
    question: 'Chicago Bears at Green Bay Packers',
    closeTime: now + 2 * DAY_MS,
  }
  expect(ids({ ...pools, sports: [headToHead] })[0]).toBe('game')
})

it('keeps the third example short, recognizable and distinct from politics or sports', () => {
  const other = [
    'Will the compiler pass the new suite?',
    'Will I win a music prize?',
    'Will the president win an Oscar?',
    'Will the Moon be visible if it rains?',
    'Will a new movie open ' + 'very '.repeat(16) + 'soon?',
    'Will Netflix release a new movie this summer?',
  ].map((question, i) => binary('entry' + i, { question }))
  expect(ids({ ...pools, featured: [], other })).toEqual([
    'league',
    'president',
    'entry5',
  ])
  expect(ids({ ...pools, featured: [], other: other.slice(0, -1) })).toEqual([
    'league',
    'president',
  ])
})

it('prefers the deeper configured election and deduplicates reserve IDs and titles', () => {
  const election = [
    binary('alternative', { uniqueBettorCount: 14 }),
    ...contenders,
  ]
  expect(ids({ ...pools, election })).toEqual(['league', 'president', 'moon'])
  const featured = [
    moon,
    binary('alias', {
      question: 'Will a human walk on the MOON again before 2030?',
    }),
    { ...mars, id: moon.id },
    mars,
  ]
  expect(ids({ ...pools, featured }, ['moon'])).toEqual([
    'league',
    'president',
    'mars',
  ])
  expect(welcomePick(choices[0], now, 10)?.answer?.id).toBe('game0')
  expect(welcomePick(contenders[0], now, 10)?.answer?.id).toBe('president1')
  expect(
    visibleWelcomePicks(
      [moon, mars].map((contract) => ({ contract })),
      []
    )
  ).toHaveLength(2)
})

it('does not switch the ticket to a different answer when prices move or a target resolves', () => {
  const updated = multi('cup', [0.15, 0.55, 0.3])
  expect(welcomePick(updated, now, 10, 'cup0')?.answer?.id).toBe('cup0')
  updated.answers[0].resolution = 'NO'
  expect(welcomePick(updated, now, 10, 'cup0')).toBeUndefined()
  expect(welcomePick(updated, now, 10)?.answer?.id).toBe('cup1')
  updated.answers[1].isOther = true
  expect(welcomePick(updated, now, 10)?.answer?.id).toBe('cup2')
})
it('drops invalid or unsuitable picks and never relaxes the trader floor to fill a slot', () => {
  const c = multi('event', [0.5, 0.5])
  const bad: Contract[] = [
    { ...c, shouldAnswersSumToOne: false },
    { ...c, visibility: 'unlisted' },
    { ...c, deleted: true },
    { ...c, uniqueBettorCount: 9 },
    { ...c, uniqueBettorCount: Infinity },
    { ...c, closeTime: NaN },
    multi('end', [0.99, 0.01]),
    multi('broken', [NaN, NaN]),
    binary('stale', { question: 'Who won in 2020?' }),
    binary('test market'),
    binary('blocked', { creatorBannedFromBetting: true }),
    binary('low', { uniqueBettorCount: 1 }),
  ]
  expect(
    ids({
      sports: bad,
      election: bad,
      politics: bad,
      featured: bad,
      other: bad,
    })
  ).toEqual([])
  expect(welcomePick(bad[3], now, 1)).toBeDefined()
})

it('prioritizes a useful visible example for tips without requiring a custom feed', () => {
  const demo = binary('demo')
  const thin = binary('thin', { uniqueBettorCount: 1 })
  const extreme = binary('longshot', { pool: { YES: 1, NO: 99 } })
  const noisy = binary('please please please')
  const ranks = [demo, thin, extreme, choices[0], noisy].map((c) =>
    welcomeTipRank(c, now)
  )
  expect(ranks).toEqual([2, 6, undefined, undefined, undefined])
  expect(welcomeTipRank(moon, now)).toBe(0)
  expect(welcomeTipRank(moon, now)).toBeLessThan(welcomeTipRank(demo, now)!)
})

it('never promotes a fixture, private, stale or conditional question as a tour fallback', () => {
  for (const c of [
    multi('hello99', [0.5, 0.5]),
    binary('a', { question: 'a' }),
    binary('demo', { question: 'Will the test conditional parent pay?' }),
    binary('QA', { question: 'Will my new account work?' }),
    binary('market', { question: 'If it rains, will the match go ahead?' }),
    binary('stale', { question: 'Will it snow in 2020?' }),
    binary('hidden', { visibility: 'unlisted' }),
    binary('closed', { closeTime: now }),
    binary('untraded', { uniqueBettorCount: 0 }),
  ])
    expect(welcomeTipRank(c, now)).toBeUndefined()
})

it('skips old sports fixtures with a future close and checks both named sides', () => {
  const game = { ...choices[0], closeTime: now + 3 * HOUR_MS }
  const stale = { ...game, sportsStartTimestamp: '2025-01-11T18:00:00' }
  const live = { ...game, sportsStartTimestamp: '2026-12-18T23:45:00' }
  expect(welcomePick(stale, now, 10)).toBeUndefined()
  expect(welcomePick(live, now, 10)?.answer?.id).toBe('game0')
  expect(welcomePick(live, now, 10, 'game1')).toBeUndefined()
  const broken = multi('injury', [0.35, 0.65])
  broken.answers[1].resolution = 'NO'
  expect(welcomePick(broken, now, 10)).toBeUndefined()
})
