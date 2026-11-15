import { sortBy, sum } from 'lodash'

export const logInterpolation = (min: number, max: number, value: number) => {
  if (value <= min) return 0
  if (value >= max) return 1

  return Math.log(value - min + 1) / Math.log(max - min + 1)
}

export const logit = (x: number) => Math.log(x / (1 - x))

export function median(xs: number[]) {
  if (xs.length === 0) return NaN

  const sorted = sortBy(xs, (x) => x)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2
  }
  return sorted[mid]
}

export function average(xs: number[]) {
  return xs.length === 0 ? 0 : sum(xs) / xs.length
}

export function sumOfSquaredError(xs: number[]) {
  const mean = average(xs)
  let total = 0
  for (const x of xs) {
    const error = x - mean
    total += error * error
  }
  return total
}

export const EPSILON = 0.00000001

export function floatingEqual(a: number, b: number, epsilon = EPSILON) {
  return Math.abs(a - b) < epsilon
}
export function floatingGreater(a: number, b: number, epsilon = EPSILON) {
  return a - epsilon > b
}

export function floatingGreaterEqual(a: number, b: number, epsilon = EPSILON) {
  return a + epsilon >= b
}

export function floatingLesserEqual(a: number, b: number, epsilon = EPSILON) {
  return a - epsilon <= b
}

// Shewchuk's exact summation, as Python's math.fsum keeps it: partial sums
// that don't overlap, smallest first, and add up to exactly the sum of the
// values, with no rounding at all. Finite values only (see exactSum).
export function exactPartials(values: number[]) {
  const partials: number[] = []
  for (const value of values) {
    let x = value
    let i = 0
    for (let j = 0; j < partials.length; j++) {
      let y = partials[j]
      if (Math.abs(x) < Math.abs(y)) {
        const t = x
        x = y
        y = t
      }
      const hi = x + y
      const lo = y - (hi - x)
      if (lo !== 0) partials[i++] = lo
      x = hi
    }
    partials.length = i
    if (x !== 0) partials.push(x)
  }
  return partials
}

// The sum of the values, correctly rounded (math.fsum): the double nearest
// their exact sum, so the same in whatever order they come. A value that
// isn't finite gives what adding them up one by one would (NaN or
// ±Infinity). The partial sums can't overflow for fewer than 2^20 values
// each below 2^1000; outside that, it gives NaN in any order.
export function exactSum(values: number[]) {
  if (!values.every(Number.isFinite)) return sum(values)
  if (
    !(values.length < 2 ** 20 && values.every((x) => Math.abs(x) < 2 ** 1000))
  )
    return NaN
  const partials = exactPartials(values)
  let n = partials.length
  if (n === 0) return 0
  let hi = partials[--n]
  let lo = 0
  while (n > 0) {
    const x = hi
    const y = partials[--n]
    hi = x + y
    lo = y - (hi - x)
    if (lo !== 0) break
  }
  // Round half to even across the partials still below, as math.fsum does,
  // so that the result doesn't depend on how they were split.
  if (
    n > 0 &&
    ((lo < 0 && partials[n - 1] < 0) || (lo > 0 && partials[n - 1] > 0))
  ) {
    const y = lo * 2
    const x = hi + y
    if (y === x - hi) hi = x
  }
  return hi
}
