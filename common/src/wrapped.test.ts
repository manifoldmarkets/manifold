import {
  wrappedCurrentYear,
  wrappedPeriod,
  wrappedYear,
  tradingCalendar,
} from './wrapped'

it('opens the new edition in December and keeps it available into the next year', () => {
  expect(wrappedYear(new Date('2026-11-30T23:59:59Z'))).toBe(2025)
  expect(wrappedYear(new Date('2026-12-01T07:59:59Z'))).toBe(2025)
  expect(wrappedYear(new Date('2026-12-01T08:00:00Z'))).toBe(2026)
  expect(wrappedCurrentYear(new Date('2027-01-01T07:59:59Z'))).toBe(2026)
  expect(wrappedCurrentYear(new Date('2027-01-01T08:00:00Z'))).toBe(2027)
  expect(wrappedYear(new Date('2027-01-01T00:00:00Z'))).toBe(2026)
})

it('compares partial years like for like, including leap day', () => {
  expect(wrappedPeriod(2024, Date.UTC(2024, 1, 29, 12)).previousEnd).toBe(
    '2023-03-01T08:00:00.000Z'
  )
  expect(wrappedPeriod(2026, Date.UTC(2026, 11, 19, 12)).previousEnd).toBe(
    '2025-12-19T12:00:00.000Z'
  )
  expect(wrappedPeriod(2025, Date.UTC(2026, 11))).toEqual({
    start: '2025-01-01T08:00:00.000Z',
    end: '2026-01-01T08:00:00.000Z',
    previousStart: '2024-01-01T08:00:00.000Z',
    previousEnd: '2025-01-01T08:00:00.000Z',
  })
})

it('keeps streaks across months, resets on gaps and breaks peak ties by earliest date', () => {
  const days = ['2024-02-28', '2024-02-29', '2024-03-01', '2024-03-04'].map(
    (day) => ({ day, trades: 2 })
  )
  expect(tradingCalendar(days)).toEqual({
    months: [0, 4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    days: 4,
    trades: 8,
    streak: 3,
    busiestDay: days[0],
  })
  expect(() =>
    tradingCalendar([{ day: '2024-02-29', trades: Infinity }])
  ).toThrow()
})

it('uses local calendar boundaries and never rewinds the comparison during a repeated hour', () => {
  const previous = (utc: string) =>
    wrappedPeriod(2026, Date.parse(utc)).previousEnd
  expect(previous('2026-07-01T07:00:00Z')).toBe('2025-07-01T07:00:00.000Z')
  expect(previous('2026-03-09T07:00:00Z')).toBe('2025-03-09T08:00:00.000Z')
  expect(
    previous('2026-11-01T08:59:59Z') < previous('2026-11-01T09:00:00Z')
  ).toBe(true)
  expect(previous('2026-11-02T08:00:00Z')).toBe('2025-11-02T07:00:00.000Z')
})
