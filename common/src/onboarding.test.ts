import { chooseGuide, remainingTips } from './onboarding'

it('defaults to A and only opts in to B explicitly', () => {
  expect([undefined, 'a', 'b', 'B', ['b']].map(chooseGuide)).toEqual([
    'a',
    'a',
    'b',
    'a',
    'a',
  ])
})

it('keeps old accounts out and never replays a seen or skipped tip', () => {
  expect(remainingTips()).toEqual([])
  expect(remainingTips(['start', 'balance'])).toEqual(['bet', 'quests'])
  expect(remainingTips(['start', 'balance', 'skip', 'start'])).toEqual([])
  expect(remainingTips(['start', 'bet', 'balance', 'quests'])).toEqual([])
})
