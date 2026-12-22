import { max, memoize } from 'lodash'

// Decimals without roundings, for amounts that have to come out exact. In
// numbers, 1.4 × 0.75 is 1.0499999999999998.

/** digits × 10^-places. */
export type Decimal = { digits: bigint; places: number }

const tenTo = (power: number) => BigInt('1' + '0'.repeat(power))

/**
 * A number as the decimal that JSON and the database keep it as: the shortest
 * one that reads back as it. Or a decimal the database gave as text, which can
 * have more digits than a number does. Throws if it isn't finite.
 */
export const toDecimal = (value: number | string): Decimal => {
  const match = /^(-?\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value))
  if (!match) throw new Error(`Not a decimal: ${value}`)
  const [, whole, fraction = '', exponent = '0'] = match
  const digits = BigInt(whole + fraction)
  const places = fraction.length - Number(exponent)
  return places >= 0
    ? { digits, places }
    : { digits: digits * tenTo(-places), places: 0 }
}

/** The digits of each one when they all have as many places as the longest. */
export const alignDecimals = (decimals: Decimal[]) => {
  const places = max(decimals.map((d) => d.places)) ?? 0
  // Most need the same few powers, and a long one is slow to work out.
  const scale = memoize(tenTo)
  return decimals.map((d) => d.digits * scale(places - d.places))
}

export const addDecimals = (a: Decimal, b: Decimal): Decimal => {
  const [x, y] = alignDecimals([a, b])
  return { digits: x + y, places: Math.max(a.places, b.places) }
}

export const subtractDecimals = (a: Decimal, b: Decimal): Decimal =>
  addDecimals(a, { ...b, digits: -b.digits })

export const multiplyDecimals = (a: Decimal, b: Decimal): Decimal => ({
  digits: a.digits * b.digits,
  places: a.places + b.places,
})
