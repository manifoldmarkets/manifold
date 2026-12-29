import assert from 'node:assert/strict'
import { test } from 'node:test'
import dayjs from 'dayjs'
import duration from 'dayjs/plugin/duration'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Contract } from 'common/contract'

// The app registers this plugin at startup, and webpack loads the SVG and CSS
// files that contract-details imports further down. Do both here so plain
// Node can render the component.
dayjs.extend(duration)
for (const ext of ['.svg', '.css']) {
  require.extensions[ext] = (module) => {
    module.exports = { __esModule: true, default: () => null }
  }
}
// Loaded after the hooks above, so it can't be a static import.
const { CloseOrResolveTime, formatCloseDay, formatPastDay } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./contract-details') as typeof import('./contract-details')

// Saturday Dec 5, 2026 at 7:57 PM ET is already Dec 6 in UTC, so a server
// that formats the date shows US readers the wrong day.
const CLOSE_TIME = Date.UTC(2026, 11, 6, 0, 57)
const DAY_TEXT = /\b(Dec|Nov) \d{1,2}\b|\b2026\b|\bin \d+ (hours|minutes)\b/
// Text a reader would see. Checking it exactly also catches same-day labels
// like "in 2 hours", whatever the clock says when the test runs.
const visibleText = (html: string) => html.replace(/<[^>]*>/g, '').trim()

const baseContract = {
  id: 'c1',
  slug: 'close-date-test',
  outcomeType: 'BINARY',
  mechanism: 'cpmm-1',
  createdTime: Date.UTC(2026, 11, 3, 15, 36),
  closeTime: CLOSE_TIME,
  isResolved: false,
} as unknown as Contract

test('server markup has no close date: the viewer timezone decides the day', () => {
  const html = renderToStaticMarkup(
    <CloseOrResolveTime contract={baseContract} />
  )
  assert.equal(visibleText(html), '')
  assert.doesNotMatch(html, DAY_TEXT)
})

test('server markup has no resolve date either', () => {
  const resolved = {
    ...baseContract,
    isResolved: true,
    resolution: 'YES',
    resolutionTime: CLOSE_TIME,
  } as unknown as Contract
  const html = renderToStaticMarkup(<CloseOrResolveTime contract={resolved} />)
  assert.equal(visibleText(html), 'resolved')
  assert.doesNotMatch(html, DAY_TEXT)
})

test('a market with no close time still says it never closes', () => {
  const never = { ...baseContract, closeTime: undefined } as unknown as Contract
  const html = renderToStaticMarkup(<CloseOrResolveTime contract={never} />)
  assert.match(html, /Never closes/)
})

// Local time, like the header, so the days hold in any timezone.
const day = (year: number, month: number, date: number) =>
  new Date(year, month - 1, date, 12).getTime()
const NOW = day(2026, 12, 25)

test('a market that resolved in an earlier year says which year', () => {
  assert.equal(formatPastDay(day(2026, 3, 5), NOW), 'Mar 5')
  assert.equal(formatPastDay(day(2023, 12, 5), NOW), 'Dec 5, 2023')
})

test('a market that closed in an earlier year says which year', () => {
  assert.equal(formatCloseDay(day(2026, 3, 5), NOW), 'Mar 5')
  assert.equal(formatCloseDay(day(2023, 12, 5), NOW), 'Dec 5, 2023')
  assert.equal(formatCloseDay(day(2025, 12, 31), NOW), 'Dec 31, 2025')
})

test('a market that has yet to close shows a day when it is soon, else a year', () => {
  assert.equal(formatCloseDay(day(2026, 12, 28), NOW), 'Dec 28')
  assert.equal(formatCloseDay(day(2027, 1, 5), NOW), 'Jan 5')
  assert.equal(formatCloseDay(day(2028, 1, 5), NOW), '2028')
})
