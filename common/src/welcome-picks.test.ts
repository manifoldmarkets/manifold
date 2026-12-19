import { BinaryContract, CPMMMultiContract, Contract } from './contract'
import { HOUR_MS } from './util/time'
import { welcomePick, welcomeSlate, welcomeTipRank } from './welcome-picks'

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
const ai = Array.from({ length: 7 }, (_, i) => binary('model' + i))
const popular = [binary('world'), binary('science'), binary('news')]
const pools = { sports: choices, election: contenders, ai, popular }
const ids = (p: Parameters<typeof welcomeSlate>[0], seed = 'one') =>
  welcomeSlate(p, now, 10, seed).map((x) => x.contract.id)

it('preserves the spotlight order and favors the deeper configured election', () => {
  const election = [
    binary('alternative', { uniqueBettorCount: 14 }),
    ...contenders,
  ]
  expect(ids({ ...pools, election }).slice(0, 2)).toEqual(['game', 'president'])
  expect(ids(pools).slice(3)).toEqual(['world', 'science', 'news'])
  expect(welcomePick(choices[0], now, 10)?.answer?.id).toBe('game0')
  expect(welcomePick(contenders[0], now, 10)?.answer?.id).toBe('president1')
})

it('rotates only among the top five eligible AI markets and keeps the draw stable for a user', () => {
  const order = {
    ...pools,
    ai: [binary('expired', { isResolved: true }), ...ai],
  }
  const picks = new Set(
    Array.from({ length: 150 }, (_, i) => ids(order, 'person' + i)[2])
  )
  expect([...picks].sort()).toEqual(ai.slice(0, 5).map((c) => c.id))
  const result = ids(order, 'returning')
  expect(ids({ ...order, ai: [...order.ai] }, 'returning')).toEqual(result)
})
it('replaces a closed feature, then a missing category, without duplicate titles or IDs', () => {
  const sports = [{ ...choices[0], closeTime: now + HOUR_MS }, choices[1]]
  const election = [{ ...contenders[0], isResolved: true }]
  const first = binary('world')
  const alias = binary('other', { question: ' WILL world REACH THE TARGET! ' })
  const backups = [
    first,
    alias,
    binary('world', { question: 'Same ID, other text?' }),
    ...popular,
  ]
  expect(ids({ ...pools, sports, election, ai: [], popular: backups })).toEqual(
    ['cup', 'world', 'science', 'news']
  )
  expect(ids({ sports: [], election: [], ai: [], popular })).toEqual([
    'world',
    'science',
    'news',
  ])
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
  expect(ids({ sports: bad, election: bad, ai: bad, popular: bad })).toEqual([])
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
  expect(ranks).toEqual([0, 2, 4, 7, 9])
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
