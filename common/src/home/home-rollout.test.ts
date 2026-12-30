import { getDeterministicABTestVariant } from '../ab-test'
import {
  getHomeExperimentStart,
  getHomeLandingAssignment,
} from './home-rollout'

const launch = '2026-12-01T00:00:00Z'
const start = Date.parse(launch)
const history = { browserId: 'new-browser', firstSeenTime: start }
const assign = (
  options: Partial<Parameters<typeof getHomeLandingAssignment>[0]> = {}
) =>
  getHomeLandingAssignment({
    preview: false,
    signedIn: false,
    experimentStart: getHomeExperimentStart(launch),
    history,
    now: start + 1000,
    ...options,
  })

const off = { showHome: false }

describe('home landing', () => {
  it.each([undefined, '', 'invalid', '2026-12-01', '2026-02-30T00:00:00Z'])(
    'stays off without a valid launch timestamp (%s)',
    (value) => {
      const experimentStart = getHomeExperimentStart(value)
      expect(experimentStart).toBeUndefined()
      expect(assign({ experimentStart })).toEqual(off)
    }
  )

  it('uses the configured instant, including the offset', () => {
    expect(getHomeExperimentStart(launch)).toBe(start)
    expect(getHomeExperimentStart('2026-12-01T10:30:00+10:30')).toBe(start)
  })

  it.each([launch, 'invalid'])(
    'stays off while Browse is set (%s)',
    (browse) => {
      expect(getHomeExperimentStart(launch, browse)).toBeUndefined()
    }
  )

  it('excludes returning visitors, even one millisecond before launch', () => {
    expect(
      assign({ history: { ...history, firstSeenTime: start - 1 } })
    ).toEqual(off)
  })

  it('stays off for blocked storage, incomplete history or a future first visit', () => {
    expect(assign({ history: undefined })).toEqual(off)
    expect(assign({ history: { ...history, browserId: '' } })).toEqual(off)
    expect(assign({ history: { ...history, firstSeenTime: null } })).toEqual(
      off
    )
    expect(assign({ now: start - 1 })).toEqual(off)
  })

  it('never enrolls signed-in visitors', () => {
    expect(assign({ signedIn: true })).toEqual(off)
  })

  it.each([false, true])(
    'previews without enrollment (signed in %s)',
    (signedIn) => {
      const preview = { signedIn, preview: true }
      expect(assign(preview)).toEqual({ showHome: true })
      expect(
        assign({ ...preview, experimentStart: undefined, history: undefined })
      ).toEqual({ showHome: true })
    }
  )

  it('enrolls first visits at and after launch, using the browser as the unit', () => {
    const variant = getDeterministicABTestVariant(
      'home-landing-v1',
      'browser:new-browser',
      ['control', 'treatment'] as const
    )
    const expected = {
      showHome: variant === 'treatment',
      enrollment: {
        experiment: 'home-landing-v1',
        variant,
        browserId: history.browserId,
      },
    }
    expect(assign({ now: start })).toEqual(expected)
    expect(
      assign({ history: { ...history, firstSeenTime: start + 1 } })
    ).toEqual(expected)
  })

  it('splits browsers evenly and keeps each on the same page across visits', () => {
    let treatment = 0
    for (let i = 0; i < 5000; i++) {
      const browser = { ...history, browserId: `browser-${i}` }
      const visit = assign({ history: browser })
      expect(assign({ history: browser, now: start + 86400000 })).toEqual(visit)
      expect(visit.enrollment?.variant).toBe(
        visit.showHome ? 'treatment' : 'control'
      )
      if (visit.showHome) treatment++
    }
    expect(treatment).toBeGreaterThan(2350)
    expect(treatment).toBeLessThan(2650)
  })
})
