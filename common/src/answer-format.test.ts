import { answerFormat } from './answer-format'

it('labels matchups but only gives tips for three or more answers', () => {
  for (const count of [0, 1, 2, -1, NaN, Infinity, 2.5])
    expect(answerFormat('MULTIPLE_CHOICE', count, true)?.tip).toBeUndefined()
  for (const type of ['BINARY', 'MULTI_NUMERIC', 'DATE', 'POLL'])
    expect(answerFormat(type, 4, true)).toBeUndefined()
  for (const linked of [true, false]) {
    const kind = linked ? 'linked' : 'independent'
    expect(answerFormat('MULTIPLE_CHOICE', 2, linked)?.kind).toBe(kind)
    expect(answerFormat('MULTIPLE_CHOICE', 3, linked)).toEqual({
      kind,
      tip: kind,
    })
  }
})
