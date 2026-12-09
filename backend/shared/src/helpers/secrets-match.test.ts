import * as crypto from 'node:crypto'
import { secretsMatch } from './secrets-match'

it('is true only for the exact configured secret', () => {
  expect(secretsMatch('s3cret', 's3cret')).toBe(true)
  expect(secretsMatch('s3creT', 's3cret')).toBe(false)
  expect(secretsMatch('s3cre', 's3cret')).toBe(false)
  expect(secretsMatch('s3crett', 's3cret')).toBe(false)
  expect(secretsMatch(' s3cret', 's3cret')).toBe(false)
  // Different lengths must not throw (timingSafeEqual alone would).
  expect(secretsMatch('x', 'a-much-longer-configured-secret')).toBe(false)
  expect(secretsMatch('é'.repeat(3), 'e'.repeat(3))).toBe(false)
})

it('compares equal-length buffers for unequal-length secrets', () => {
  const compare = jest.spyOn(crypto, 'timingSafeEqual')
  try {
    expect(secretsMatch('short', 'a longer secret')).toBe(false)
    expect(compare).toHaveBeenCalledTimes(1)
    const [left, right] = compare.mock.calls[0]
    expect(Buffer.isBuffer(left) && Buffer.isBuffer(right)).toBe(true)
    expect(left.byteLength).toBe(right.byteLength)
  } finally {
    compare.mockRestore()
  }
})

it('is false when nothing is configured, whatever is sent', () => {
  for (const expected of [undefined, '']) {
    expect(secretsMatch('', expected)).toBe(false)
    expect(secretsMatch(undefined, expected)).toBe(false)
    expect(secretsMatch('undefined', expected)).toBe(false)
  }
})

it('is false for anything that is not a non-empty string', () => {
  for (const provided of [undefined, null, '', 0, ['s3cret'], { a: 's3cret' }])
    expect(secretsMatch(provided, 's3cret')).toBe(false)
})
