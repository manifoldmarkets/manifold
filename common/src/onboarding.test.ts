import {
  chooseGuide,
  remainingTips,
  multipleChoiceTip,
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
  expect(afterOrder).toEqual(['multiple', 'chance', 'sides'])
  expect(remainingTips(['start', 'chance', 'sides'])).toEqual([
    'bet',
    'multiple',
    'balance',
    'quests',
  ])
  expect(remainingTips(['start', 'multiple'])).not.toContain('multiple')
  expect(remainingTips(['start', 'multiple'])).toContain('chance')
})
it('explains only actual multiple choice pages with over two answers', () => {
  for (const count of [0, 1, 2, -1, NaN, Infinity, 2.5])
    expect(multipleChoiceTip('MULTIPLE_CHOICE', count, true)).toBeUndefined()
  for (const type of ['BINARY', 'MULTI_NUMERIC', 'DATE', 'POLL'])
    expect(multipleChoiceTip(type, 4, true)).toBeUndefined()
  expect(multipleChoiceTip('MULTIPLE_CHOICE', 3, true)).toBe('exclusive')
  expect(multipleChoiceTip('MULTIPLE_CHOICE', 30, false)).toBe('independent')
})
