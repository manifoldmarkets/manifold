import {
  assignWelcomeGuide,
  assignedGuide,
  welcomeRollout,
  welcomeReturnDay,
  chooseGuide,
  remainingTips,
  WELCOME_TIPS,
} from './onboarding'

it('only the dev replay takes an explicit guide', () => {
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

it('assigns once per new account, with equal probability across a large cohort', () => {
  const ids = Array.from({ length: 10000 }, (_, i) => 'account-' + i)
  const allocations = ids.map(assignWelcomeGuide)
  expect(ids.slice(0, 100).map(assignWelcomeGuide)).toEqual(
    allocations.slice(0, 100)
  )
  const a = allocations.filter((x) => x.variant === 'a').length
  expect(a).toBeGreaterThan(4800)
  expect(a).toBeLessThan(5200)
})

it('separates rollout, assignment and exposure, never assigning missing users to A', () => {
  const start = '2027-01-01T00:00:00Z'
  const at = Date.parse(start)
  const config = {
    intro: true,
    practice: true,
    tips: true,
    counters: true,
    start,
  }
  const on = welcomeRollout(config)
  const b = { experiment: 'welcome-guides-v1', variant: 'b' } as const
  expect(assignedGuide(on, at, b)).toBe('b')
  expect(
    assignedGuide(welcomeRollout({ ...config, tips: false }), at, b)
  ).toBeUndefined()
  expect(assignedGuide(on, at - 1, b)).toBe('a')
  expect(assignedGuide(on, at)).toBeUndefined()
  for (const patch of [
    { start: '2027-02-30T00:00:00Z' },
    { start: undefined },
    { start: 'badZ' },
    { start: '2027-01-01' },
  ]) {
    const stage = welcomeRollout({ ...config, ...patch })
    expect(stage.start).toBeUndefined()
    expect(assignedGuide(stage, at, b)).toBe('a')
  }
  expect(welcomeRollout({ ...config, intro: false })).toEqual({
    intro: false,
    practice: false,
    tips: false,
    counters: false,
    start: undefined,
  })
  expect(
    assignedGuide(welcomeRollout({ ...config, practice: false }), at, b)
  ).toBeUndefined()
})

it('measures returns in full 24h windows from signup', () => {
  expect(
    [23, 24, 47, 48, 167, 168, 191, 192].map((h) =>
      welcomeReturnDay(1, 1 + h * 3600000)
    )
  ).toEqual([undefined, 1, 1, undefined, undefined, 7, 7, undefined])
})
