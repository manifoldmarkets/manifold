import { MultiDateContract } from './contract'
import { formatExpectedDate } from './multi-date'

describe('formatExpectedDate', () => {
  const july8 = new Date('2027-07-08').valueOf()
  const market = (answerDates: string[]) =>
    ({
      answers: answerDates.map((date) => ({
        midpoint: new Date(date).valueOf(),
      })),
    } as unknown as MultiDateContract)
  const days = market(['2027-07-07', '2027-07-08', '2027-07-09'])
  const decades = market(['2025-01-01', '2050-01-01'])

  // Run with TZ=America/Los_Angeles and TZ=Asia/Tokyo too: it can't be changed
  // from inside a test.
  it('reads the same in every timezone', () => {
    expect(formatExpectedDate(july8, days)).toBe('July 8, 2027')
    expect(formatExpectedDate(july8, days, false)).toBe('7/8/27')
    expect(
      formatExpectedDate(new Date('2030-01-01').valueOf(), decades, false)
    ).toBe('2030')
  })
})
