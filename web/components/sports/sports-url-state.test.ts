import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BOARD_DEFAULTS,
  boardHref,
  MAX_BOARD_QUERY,
  parseBoardQuery,
} from './sports-url-state'

test('an empty or unknown query is the default view', () => {
  assert.deepEqual(parseBoardQuery({}), BOARD_DEFAULTS)
  assert.deepEqual(
    parseBoardQuery({
      day: 'tomorrow',
      sort: 'random',
      show: 'everything',
      q: ['', 'x'],
    }),
    BOARD_DEFAULTS
  )
  assert.equal(parseBoardQuery({ day: '2026-13-01' }).day, 'all')
  assert.equal(parseBoardQuery({ day: '2026-12-32' }).day, 'all')
  assert.equal(parseBoardQuery({ day: '2026-02-31' }).day, 'all')
  assert.equal(parseBoardQuery({ day: '2027-02-29' }).day, 'all')
  assert.equal(parseBoardQuery({ day: '2028-02-29' }).day, '2028-02-29')
})

test('a shared link reads back the view it was made from', () => {
  assert.deepEqual(
    parseBoardQuery({
      day: '2026-12-03',
      sort: 'volume',
      show: 'liked',
      q: 'lakers',
    }),
    { day: '2026-12-03', sort: 'volume', show: 'liked', q: 'lakers' }
  )
  // Repeated parameters take the first.
  assert.equal(parseBoardQuery({ show: ['mine', 'live'] }).show, 'mine')
  assert.equal(
    parseBoardQuery({ q: 'x'.repeat(500) }).q.length,
    MAX_BOARD_QUERY
  )
})

test('every filter round-trips through the URL', () => {
  const href = boardHref('/sports/nba?tab=live', {
    day: '2026-12-03',
    sort: 'volume',
    show: 'mine',
    q: 'san antonio',
  })
  const url = new URL(href, 'http://localhost')
  assert.equal(url.pathname, '/sports/nba')
  assert.equal(url.searchParams.get('tab'), 'live')
  assert.deepEqual(parseBoardQuery(Object.fromEntries(url.searchParams)), {
    day: '2026-12-03',
    sort: 'volume',
    show: 'mine',
    q: 'san antonio',
  })
})

test('defaults stay out of the URL', () => {
  assert.equal(
    boardHref('/sports/nba?day=2026-12-03&sort=volume&show=liked&q=x', {
      day: 'all',
      sort: 'time',
      show: 'all',
      q: '',
    }),
    '/sports/nba'
  )
  assert.equal(boardHref('/sports', { q: '   ' }), '/sports')
  assert.equal(boardHref('/sports', {}), '/sports')
})

test('a filter change keeps the rest of the URL', () => {
  assert.equal(
    boardHref('/sports/soccer?league=epl&r=abc&q=old#game-1', {
      q: ' arsenal ',
    }),
    '/sports/soccer?league=epl&r=abc&q=arsenal#game-1'
  )
  // Only the keys in the patch change.
  assert.equal(
    boardHref('/sports?day=2026-12-03&q=x', { sort: 'volume' }),
    '/sports?day=2026-12-03&q=x&sort=volume'
  )
})
