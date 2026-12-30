import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { getTimeUntilFromMs } from './clock'

// The installed Node types are older than its mock timers.
const timers = (mock as any).timers

afterEach(() => timers.reset())

const timeUntil = (now: string, event: string) => {
  timers.reset()
  timers.enable({ apis: ['Date'], now: Date.parse(now) })
  const { years, months, days, hours, minutes, seconds } = getTimeUntilFromMs(
    Date.parse(event)
  )
  return `${years}y ${months}mo ${days}d ${hours}:${minutes}:${seconds}`
}

test('whole years stay whole, however far away', () => {
  const now = '2026-12-25T12:00:00Z'
  for (const years of [1, 2, 5, 10, 50])
    assert.equal(
      timeUntil(now, `${2026 + years}-12-25T12:00:00Z`),
      `${years}y 0mo 0d 0:0:0`
    )
})

test('counts months by the calendar', () => {
  const now = '2026-12-25T12:00:00Z'
  assert.equal(timeUntil(now, '2027-02-25T12:00:00Z'), '0y 2mo 0d 0:0:0')
  assert.equal(timeUntil(now, '2027-01-24T12:00:00Z'), '0y 0mo 30d 0:0:0')
  assert.equal(timeUntil(now, '2028-03-01T13:02:03Z'), '1y 2mo 7d 1:2:3')
  // From the 31st, a month ends on the last day of a shorter month.
  assert.equal(
    timeUntil('2027-01-31T00:00:00Z', '2027-03-01T00:00:00Z'),
    '0y 1mo 1d 0:0:0'
  )
})

test('shows zeros once the date has passed', () => {
  assert.equal(
    timeUntil('2027-01-03T00:00:00Z', '2027-01-01T00:00:00Z'),
    '0y 0mo 0d 0:0:0'
  )
})

test('never goes up, whatever day the date falls on', () => {
  for (const event of [
    '2029-03-01T00:00:00Z',
    '2028-02-29T06:00:00Z',
    '2028-07-31T12:00:00Z',
  ]) {
    let last = Infinity
    for (let i = 0; i < 1900; i++) {
      const now = Date.parse('2026-12-25T00:00:00Z') + i * 34_567_891
      timers.enable({ apis: ['Date'], now })
      const left = getTimeUntilFromMs(Date.parse(event))
      timers.reset()
      assert.ok(Object.values(left).every((part) => part >= 0))
      assert.ok(left.months < 12 && left.days <= 31 && left.hours < 24)
      const months = left.years * 12 + left.months
      const hours = (months * 31 + left.days) * 24 + left.hours
      const total = (hours * 60 + left.minutes) * 60 + left.seconds
      assert.ok(total <= last)
      last = total
    }
  }
})
