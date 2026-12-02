import assert from 'node:assert/strict'
import { test } from 'node:test'
import { groupResultDays } from './results-days'
import { countNoun, itemsNoun, sportNoun } from './sports-nouns'

// Local times, as the page shows them.
const at = (y: number, m: number, d: number, h: number, min = 0) =>
  new Date(y, m - 1, d, h, min).getTime()
const NOW = at(2026, 12, 2, 9, 30)

test('results group by day, newest first, with named recent days', () => {
  const games = [
    { id: 'sun', time: at(2026, 11, 29, 13) },
    { id: 'today-early', time: at(2026, 12, 2, 1) },
    { id: 'last-night-late', time: at(2026, 12, 1, 22) },
    { id: 'last-night', time: at(2026, 12, 1, 19, 30) },
    { id: 'sat', time: at(2026, 11, 28, 20) },
  ]
  const days = groupResultDays(games, (g) => g.time, NOW)
  assert.deepEqual(
    days.map((d) => [d.label, d.sublabel, d.items.map((g) => g.id)]),
    [
      ['Today', 'Dec 2', ['today-early']],
      ['Last night', 'Dec 1', ['last-night-late', 'last-night']],
      ['Sun, Nov 29', undefined, ['sun']],
      ['Sat, Nov 28', undefined, ['sat']],
    ]
  )
})

test('yesterday with a daytime game is Yesterday, not Last night', () => {
  const days = groupResultDays(
    [at(2026, 12, 1, 12), at(2026, 12, 1, 20)],
    (t) => t,
    NOW
  )
  assert.equal(days.length, 1)
  assert.equal(days[0].label, 'Yesterday')
  assert.equal(days[0].key, '2026-12-01')
})

test('day boundaries follow the local calendar, across a DST change', () => {
  // Keys are local dates, so a 23- or 25-hour day (DST) changes nothing.
  const now = at(2026, 11, 2, 8)
  const days = groupResultDays(
    [at(2026, 11, 1, 23, 30), at(2026, 11, 2, 0, 15), at(2026, 10, 31, 23)],
    (t) => t,
    now
  )
  assert.deepEqual(
    days.map((d) => d.label),
    ['Today', 'Last night', 'Sat, Oct 31']
  )
  assert.deepEqual(
    groupResultDays([], (t: number) => t, now),
    []
  )
})

test('fights and races are not called games', () => {
  assert.equal(sportNoun('nba'), 'game')
  assert.equal(sportNoun('mma'), 'fight')
  assert.equal(sportNoun('f1'), 'race')
  assert.equal(sportNoun('racing'), 'race')
  assert.equal(sportNoun('tennis'), 'match')
  assert.equal(sportNoun('all'), 'event')
  assert.equal(itemsNoun([{ sport: 'mma' }, { sport: 'mma' }]), 'fight')
  assert.equal(itemsNoun([{ sport: 'nba' }, { sport: 'nhl' }]), 'game')
  assert.equal(itemsNoun([{ sport: 'nba' }, { sport: 'f1' }]), 'event')
  assert.equal(itemsNoun([], 'race'), 'race')
  assert.equal(countNoun(1, 'game'), '1 game')
  assert.equal(countNoun(3, 'fight'), '3 fights')
  assert.equal(countNoun(2, 'match'), '2 matches')
  assert.equal(countNoun(0, 'event'), '0 events')
})
