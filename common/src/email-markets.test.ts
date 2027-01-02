import { Contract } from './contract'
import {
  getEmailMarketProblems,
  isPersonalQuestion,
  isSimilarQuestion,
  pickEmailMarkets,
} from './email-markets'
import { DAY_MS } from './util/time'

const NOW = 1_800_000_000_000

const market = (question: string, props: object = {}, prob = 0.4) =>
  ({
    id: question,
    question,
    creatorId: question,
    outcomeType: 'BINARY',
    mechanism: 'cpmm-1',
    pool: { YES: 100 * (1 - prob), NO: 100 * prob },
    p: 0.5,
    closeTime: NOW + 30 * DAY_MS,
    uniqueBettorCount: 50,
    ...props,
  } as unknown as Contract)

const multi = (question: string, probs: number[], props: object = {}) =>
  market(question, {
    outcomeType: 'MULTIPLE_CHOICE',
    mechanism: 'cpmm-multi-1',
    answers: probs.map((prob, i) => ({
      id: `${i}`,
      prob,
      poolYes: 100 * (1 - prob),
      poolNo: 100 * prob,
    })),
    ...props,
  })

describe('getEmailMarketProblems', () => {
  it.each([
    ['an open question', market('Will it rain?'), []],
    ['a settled yes', market('Q', {}, 0.97), ['decided']],
    ['a settled no', market('Q', {}, 0.02), ['decided']],
    ['a long shot', market('Q', {}, 0.08), []],
    ['a settled choice', multi('Q', [0.98, 0.01, 0.01]), ['decided']],
    ['an open choice', multi('Q', [0.6, 0.38, 0.02]), []],
    [
      'one closing tomorrow',
      market('Q', { closeTime: NOW + DAY_MS }),
      ['closes-soon'],
    ],
    ['one that never closes', market('Q', { closeTime: undefined }), []],
    ['one few traded', market('Q', { uniqueBettorCount: 3 }), ['few-traders']],
    ['an unranked one', market('Q', { isRanked: false }), ['unranked']],
    ['a perp', market('Bitcoin', { outcomeType: 'PERP' }), ['type']],
    ['a poll', market('Best pet?', { outcomeType: 'POLL' }), ['type']],
    ['a personal one', market('Will I find a wife?'), ['personal']],
  ])('judges %s', (_name, contract, problems) => {
    expect(getEmailMarketProblems(contract, NOW)).toEqual(problems)
  })
})

it.each([
  ['Will I hit 1000 YouTube subscribers?', true],
  ['Will my startup become a unicorn?', true],
  ["Will @someone's net worth drop?", true],
  ['Can I get some free mana?', true],
  ['Will a World War I film win an Oscar?', false],
  ['Will Samuel I. Newhouse be on a stamp?', false],
  ['Will MY 2027 Teslas get a new battery?', false],
  ['Will Mike Tyson fight Logan Paul?', false],
])('isPersonalQuestion(%s) is %s', (question, expected) => {
  expect(isPersonalQuestion(question)).toBe(expected)
})

it.each([
  [
    'Will the S&P 500 close above 7,500 at the end of 2026?',
    'Will the S&P 500 close up or down by more than 5% in a day?',
    true,
  ],
  [
    'Will the US invade Iran before the end of 2026?',
    'Will Stripe acquire PayPal before the end of 2026?',
    false,
  ],
])('isSimilarQuestion(%s, %s) is %s', (a, b, expected) => {
  expect(isSimilarQuestion(a, b)).toBe(expected)
})

describe('pickEmailMarkets', () => {
  const names = (list: Contract[]) => list.map((c) => c.question)

  it('keeps the order given, without repeats of a topic or creator', () => {
    const picked = pickEmailMarkets(
      [
        market('Bitcoin above $60k?'),
        market('Bitcoin above $70k?'),
        market('Knicks win?', { creatorId: 'x' }),
        market('Lakers trade?', { creatorId: 'x' }),
        market('Celtics sweep?', { creatorId: 'x' }),
        market('Waymo launches Tokyo?'),
      ],
      4,
      NOW
    )
    expect(names(picked)).toEqual([
      'Bitcoin above $60k?',
      'Knicks win?',
      'Lakers trade?',
      'Waymo launches Tokyo?',
    ])
  })

  it('fills the email with weaker markets when good ones run out', () => {
    const candidates = [
      market('Settled volcano?', {}, 0.99),
      market('Quiet glacier?', { uniqueBettorCount: 2 }),
      market('Bitcoin above $60k?'),
      market('Bitcoin above $70k?'),
    ]
    expect(names(pickEmailMarkets(candidates, 4, NOW))).toEqual([
      'Bitcoin above $60k?',
      'Quiet glacier?',
      'Bitcoin above $70k?',
      'Settled volcano?',
    ])
    expect(pickEmailMarkets(candidates, 6, NOW)).toHaveLength(4)
  })
})
