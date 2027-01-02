import { Contract } from 'common/contract'
import { getTrendingEmail, getTrendingEmailSections } from './trending-email'

const UNSUBSCRIBE = 'https://example.com/unsubscribe?id=1&type=trending'

const market = (question: string, prob: number, week = 0, props: object = {}) =>
  ({
    id: question,
    slug: 'slug',
    question,
    creatorUsername: 'creator',
    outcomeType: 'BINARY',
    mechanism: 'cpmm-1',
    pool: { YES: 100 * (1 - prob), NO: 100 * prob },
    p: 0.5,
    prob,
    probChanges: { day: 0, week, month: 0 },
    volume: 1,
    uniqueBettorCount: 1234,
    closeTime: Date.UTC(2027, 5, 15, 12),
    ...props,
  } as unknown as Contract)

const multi = (question: string, answers: [string, number, number][]) =>
  market(question, 0, 0, {
    outcomeType: 'MULTIPLE_CHOICE',
    mechanism: 'cpmm-multi-1',
    answers: answers.map(([text, prob, week], index) => ({
      id: text,
      text,
      index,
      prob,
      poolYes: 100 * (1 - prob),
      poolNo: 100 * prob,
      probChanges: { day: 0, week, month: 0 },
    })),
  })

const long = market(`Will ${'very '.repeat(20)}long?`, 0.5, 0.3)
const steady = market('Will it snow?', 0.4)
const moved = market('Will the bill pass?', 0.51, 0.13)
const election = multi('Who wins?', [
  ['Ada', 0.6, 0.25],
  ['Grace', 0.3, -0.05],
])

it('leads with a market that moved and fits the subject line', () => {
  const {
    lead,
    moved: movers,
    more,
  } = getTrendingEmailSections([long, steady, moved, election])
  expect(lead).toBe(moved)
  expect(movers).toEqual([long, election])
  expect(more).toEqual([steady])
  const { subject, text } = getTrendingEmail(
    [long, steady, moved, election],
    UNSUBSCRIBE
  )
  expect(subject).toBe('Will the bill pass? 51% chance')
  expect(text).toContain('Up from 38% to 51% this week')
  expect(text).toContain('Ada: Up from 35% to 60% this week')
})

it('uses the question alone when nothing fits with its odds', () => {
  expect(getTrendingEmail([long], UNSUBSCRIBE).subject).toBe(long.question)
})

it('names the leading answer of a multiple choice market', () => {
  const { subject, html } = getTrendingEmail([election, steady], UNSUBSCRIBE)
  expect(subject).toBe('Who wins? Ada, 60%')
  expect(html).toContain('Grace')
})

it('leaves out odds and headings it has nothing for', () => {
  const perp = market('Bitcoin', 0, 0, { outcomeType: 'POLL', options: [] })
  const { subject, html } = getTrendingEmail([perp], UNSUBSCRIBE)
  expect(subject).toBe('Bitcoin')
  expect(html).not.toMatch(/undefined|NaN|What changed|Where would/)
})

it('escapes what people wrote, and always has an unsubscribe link', () => {
  const nasty = market('<script>alert("1")</script> & co?', 0.4)
  const { html, text } = getTrendingEmail([steady, nasty], UNSUBSCRIBE)
  expect(html).not.toContain('<script>')
  expect(html).toContain('&lt;script&gt;')
  expect(html).toContain('href="https://example.com/unsubscribe?id=1&amp;type=')
  expect(text).toContain(UNSUBSCRIBE)
  expect(html).toContain('1,234 traders · closes Jun 15, 2027')
})

it('uses the market link it is given for every link to a market', () => {
  const { html, text } = getTrendingEmail(
    [moved, election, steady],
    UNSUBSCRIBE,
    (c) => `https://example.com/m/${c.id.length}?c=a&cr=b`
  )
  for (const { id } of [moved, election, steady]) {
    expect(html).toContain(`https://example.com/m/${id.length}?c=a&amp;cr=b`)
    expect(text).toContain(`https://example.com/m/${id.length}?c=a&cr=b`)
  }
  expect(html + text).not.toContain('/creator/slug')
})
