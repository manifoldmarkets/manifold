import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { WeeklyChange } from './user-contracts-list'

const shown = (before: number | undefined, now: number) =>
  renderToStaticMarkup(<WeeklyChange before={before} now={now} />).replace(
    /<[^>]*>/g,
    ''
  )

test('the change in traders compares now with a week ago', () => {
  // Nobody new, however many of the 100 traded again this week.
  assert.equal(shown(100, 100), '0%')
  assert.equal(shown(100, 150), '+50%')
  assert.equal(shown(50, 100), '+100%')
})

test('no change is shown without traders a week ago', () => {
  assert.equal(shown(undefined, 12), '')
  assert.equal(shown(0, 12), '')
})
