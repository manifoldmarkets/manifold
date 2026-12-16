import {
  chooseGuide,
  remainingTips,
  answerFormat,
  WELCOME_TIPS,
} from './onboarding'

it('defaults to A and only opts in to B explicitly', () => {
  expect([undefined, 'a', 'b', 'B', ['b']].map(chooseGuide)).toEqual([
    'a',
    'a',
    'b',
    'a',
    'a',
  ])
})

it('requires enrolment and keeps Skip tips final', () => {
  expect(remainingTips()).toEqual([])
  expect(remainingTips(['start', 'skip', 'start'])).toEqual([])
  expect(remainingTips(['start', ...WELCOME_TIPS])).toEqual([])
})
it('introduces the question before the shortcut and the odds before the buttons', () => {
  const all = remainingTips(['start'])
  expect(all.indexOf('market')).toBeLessThan(all.indexOf('discover'))
  expect(all.indexOf('chance')).toBeLessThan(all.indexOf('sides'))
  expect(remainingTips(['start', 'market'])).toContain('discover')
  expect(remainingTips(['start', 'discover'])).not.toContain('market')
})
it('shares a single amount tip across entry points and remembers independent lessons', () => {
  const afterOrder = remainingTips(['start', 'bet', 'balance', 'quests'])
  expect(afterOrder).toEqual(['linked', 'independent', 'chance', 'sides'])
  expect(remainingTips(['start', 'chance', 'sides'])).toEqual([
    'bet',
    'linked',
    'independent',
    'balance',
    'quests',
  ])
})
it('teaches each format once in either order', () => {
  for (const first of ['linked', 'independent'] as const) {
    const second = first === 'linked' ? 'independent' : 'linked'
    const next = remainingTips(['start', first])
    expect(next).not.toContain(first)
    expect(next).toContain(second)
    expect(next).toContain('chance')
    expect(next).not.toContain('market')
    const done = remainingTips(['start', first, second])
    expect(done).not.toContain(first)
    expect(done).not.toContain(second)
  }
})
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
