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
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CloseOrResolveTime } = require('./contract-details') as {
  CloseOrResolveTime: typeof import('./contract-details').CloseOrResolveTime
}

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
