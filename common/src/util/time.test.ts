import { isChristmasWindow } from './time'

it.each([
  ['2026-12-24T07:59:59.999Z', false],
  ['2026-12-24T08:00:00.000Z', true],
  ['2026-12-25T20:00:00.000Z', true],
  ['2026-12-27T07:59:59.999Z', true],
  ['2026-12-27T08:00:00.000Z', false],
  ['2027-12-25T08:00:00.000Z', true],
])('checks December 24–26 Pacific time at %s', (iso, expected) => {
  expect(isChristmasWindow(new Date(iso))).toBe(expected)
})
