import {
  EmailVersionResult,
  findEmailTestHarm,
  getRateDifferenceZ,
  judgeEmailTest,
  normalTail,
} from './email-test-results'

const result = (
  version: string,
  visitors: number,
  unsubscribed = 100,
  picked = 70000
): EmailVersionResult => ({
  version,
  picked,
  sent: picked,
  skipped: 0,
  failed: 0,
  visitors,
  unsubscribed,
  traded: 0,
})

it('matches the usual normal and two-proportion values', () => {
  expect(normalTail(0)).toBeCloseTo(0.5, 6)
  expect(normalTail(1.959964)).toBeCloseTo(0.025, 6)
  expect(normalTail(-1.644854)).toBeCloseTo(0.95, 6)
  const z = getRateDifferenceZ(
    { count: 120, people: 1000 },
    { count: 100, people: 1000 }
  )
  expect(z).toBeCloseTo(1.4293, 3)
})

it('picks a version that clearly brings more people', () => {
  expect(judgeEmailTest([result('current', 200), result('new', 280)])).toEqual({
    winner: 'new',
    verdicts: [
      {
        version: 'new',
        verdict: 'better',
        reason: 'more people came to Manifold',
      },
    ],
  })
})

it('keeps the current email when the difference could be chance', () => {
  const judged = judgeEmailTest([result('current', 200), result('new', 215)])
  expect(judged?.winner).toBe('current')
  expect(judged?.verdicts[0].verdict).toBe('no clear difference')
})

it('rejects a version that more people unsubscribe from, even if it brings more', () => {
  const judged = judgeEmailTest([
    result('current', 200),
    result('new', 300, 140),
  ])
  expect(judged?.winner).toBe('current')
  expect(judged?.verdicts[0]).toMatchObject({
    verdict: 'worse',
    reason: 'more people unsubscribed',
  })
})

it('asks for more proof when comparing several versions', () => {
  const current = result('current', 200)
  const close = result('close', 244)
  expect(judgeEmailTest([current, close])?.winner).toBe('close')
  expect(judgeEmailTest([current, close, result('c', 200)])?.winner).toBe(
    'current'
  )
})

it('chooses the best of several better versions', () => {
  const judged = judgeEmailTest([
    result('good', 300),
    result('current', 200),
    result('best', 350),
  ])
  expect(judged?.winner).toBe('best')
})

it('has no answer without people on the current email', () => {
  expect(judgeEmailTest([result('new', 10)])).toBeUndefined()
})

// 200 runs of a test between two identical emails.
it('rarely calls a winner between identical emails', () => {
  let seed = 1
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const visitors = () => {
    let sum = 0
    for (let i = 0; i < 12; i++) sum += random()
    return Math.round(200 + (sum - 6) * Math.sqrt(200))
  }
  let wins = 0
  for (let i = 0; i < 200; i++)
    if (
      judgeEmailTest([result('current', visitors()), result('new', visitors())])
        ?.winner === 'new'
    )
      wins++
  expect(wins).toBeLessThanOrEqual(12)
})

describe('stopping early', () => {
  const harm = (
    counts: Partial<EmailVersionResult>,
    current: Partial<EmailVersionResult> = {}
  ) =>
    findEmailTestHarm([
      {
        version: 'current',
        picked: 500,
        failed: 0,
        unsubscribed: 1,
        ...current,
      },
      { version: 'new', picked: 500, failed: 0, unsubscribed: 1, ...counts },
    ])

  it('stops a version that fails, or that many unsubscribe from', () => {
    expect(harm({ failed: 500 })).toBe(
      '"new" failed to send to 500 of 500 people, against 0 of 500 for the current email'
    )
    expect(harm({ unsubscribed: 25 })).toContain('was unsubscribed from by 25')
  })

  it('goes on when both do as badly, or when there is too little to tell', () => {
    expect(harm({ failed: 400 }, { failed: 400 })).toBeUndefined()
    expect(harm({ unsubscribed: 19 })).toBeUndefined()
    expect(harm({}, { failed: 500, unsubscribed: 50 })).toBeUndefined()
  })

  // 500 Mondays with 145 batches of 500 each, and an unsubscribe rate of 0.2%.
  it('rarely stops a harmless version, however often it looks', () => {
    let seed = 7
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    // Poisson with mean 1: unsubscribes in a batch of 500.
    const unsubscribes = () => {
      let n = 0
      for (let p = random(); p > Math.exp(-1); p *= random()) n++
      return n
    }
    let stopped = 0
    for (let monday = 0; monday < 500; monday++) {
      let current = 0
      let next = 0
      for (let batch = 1; batch <= 145; batch++) {
        current += unsubscribes()
        next += unsubscribes()
        const picked = batch * 500
        if (
          harm(
            { picked, unsubscribed: next },
            { picked, unsubscribed: current }
          )
        ) {
          stopped++
          break
        }
      }
    }
    expect(stopped).toBeLessThanOrEqual(10)
  })
})
