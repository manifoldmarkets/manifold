import { AB_TEST_ACCOUNT_OVERRIDES } from './ab-test'
import {
  EMAIL_TESTS,
  EmailTest,
  getEmailTestEndDay,
  getScheduledEmailTest,
  pickEmailVersion,
} from './email-tests'

const test: EmailTest = {
  name: 'example',
  email: 'trending_markets',
  versions: ['current', 'new'],
  firstDay: '2027-01-04',
  weeks: 2,
}

it('runs from its first Monday for the planned number of weeks', () => {
  const on = (day: string) =>
    getScheduledEmailTest('trending_markets', day, [test])?.name
  expect(on('2027-01-03')).toBeUndefined()
  expect(on('2027-01-04')).toBe('example')
  expect(on('2027-01-11')).toBe('example')
  expect(on('2027-01-18')).toBeUndefined()
})

it('splits people evenly, and the same way every time', () => {
  const ids = Array.from({ length: 10000 }, (_, i) => `user${i}`)
  const picks = ids.map((id) => pickEmailVersion(test, id))
  const share = picks.filter((p) => p.version === 'new').length / ids.length
  expect(share).toBeGreaterThan(0.48)
  expect(share).toBeLessThan(0.52)
  expect(ids.map((id) => pickEmailVersion(test, id))).toEqual(picks)
})

it('gives the QA accounts a fixed version, outside the results', () => {
  for (const [id, forced] of Object.entries(AB_TEST_ACCOUNT_OVERRIDES)) {
    expect(pickEmailVersion(test, id)).toEqual({
      version: forced === 'control' ? 'current' : 'new',
    })
  }
})

// Checks whatever tests are set up, so a mistake in one can't be merged.
it('has only valid tests set up', () => {
  const names = EMAIL_TESTS.map((t) => t.name)
  expect(new Set(names).size).toBe(names.length)
  for (const t of EMAIL_TESTS) {
    expect(t.name).toMatch(/^[a-z0-9-]+$/)
    expect(t.versions.length).toBeGreaterThan(1)
    expect(new Set(t.versions).size).toBe(t.versions.length)
    t.versions.forEach((v) => expect(v).toMatch(/^[a-z0-9-]+$/))
    expect(new Date(`${t.firstDay}T00:00:00Z`).getUTCDay()).toBe(1)
    expect(t.weeks).toBeGreaterThan(0)
    const overlapping = EMAIL_TESTS.filter(
      (o) =>
        o.email === t.email &&
        o.firstDay < getEmailTestEndDay(t) &&
        t.firstDay < getEmailTestEndDay(o)
    )
    expect(overlapping).toEqual([t])
  }
})
