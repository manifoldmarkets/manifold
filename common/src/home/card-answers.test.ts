import { Answer } from 'common/answer'
import { homeCardAnswers } from 'common/home/card-answers'

const answer = (id: string, prob: number, extra: Partial<Answer> = {}) =>
  ({ id, prob, ...extra } as Answer)

describe('homeCardAnswers', () => {
  it('shows the two likeliest named answers before Other', () => {
    const answers = [
      answer('other', 0.23, { isOther: true }),
      answer('a', 0.16),
      answer('b', 0.12),
      answer('c', 0.05),
    ]
    expect(homeCardAnswers(answers).map((a) => a.id)).toEqual(['a', 'b'])
  })

  it('uses Other only to fill a gap', () => {
    const answers = [answer('other', 0.7, { isOther: true }), answer('a', 0.3)]
    expect(homeCardAnswers(answers).map((a) => a.id)).toEqual(['a', 'other'])
  })

  it('skips resolved answers and missing prices', () => {
    const answers = [
      answer('done', 0.9, { resolution: 'YES' }),
      answer('nan', Number.NaN),
      answer('a', 0.2),
      answer('b', 0.4),
    ]
    expect(homeCardAnswers(answers).map((a) => a.id)).toEqual(['b', 'a'])
  })
})
