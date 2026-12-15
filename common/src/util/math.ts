import { sortBy, sum } from 'lodash'

export const logInterpolation = (min: number, max: number, value: number) => {
  if (value <= min) return 0
  if (value >= max) return 1

  return Math.log(value - min + 1) / Math.log(max - min + 1)
}

export const logit = (x: number) => Math.log(x / (1 - x))

// log(1 / (1 + e^-x)): the log of the probability whose log-odds are x,
// without rounding the probability to 0 or 1 on the way.
export const logSigmoid = (x: number) =>
  x >= 0 ? -Math.log1p(Math.exp(-x)) : x - Math.log1p(Math.exp(x))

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
// ±Infinity). The partial sums can't overflow while the largest value
// times how many there are stays below 2^1020; past that, it gives NaN in
// any order (sumExactlyIfPossible adds those up plainly).
export function exactSum(values: number[]) {
  if (!values.every(Number.isFinite)) return sum(values)
  let largest = 0
  for (const x of values) largest = Math.max(largest, Math.abs(x))
  if (!(largest * values.length < 2 ** 1020)) return NaN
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

// The sum of the values as the decimals they are kept as, exactly, then
// rounded to the nearest double. JSON, and so a jsonb column, holds a double
// as the shortest decimal that reads back as it (String(x)), and Postgres
// adds those decimals exactly: this is what `sum((data->>'amount')::numeric)`
// gives, read back as a double. So rows that come to nothing as decimals
// (ten 0.1s and a -1) come to exactly 0, rows that come to 1e-13 come to
// that, and the order they come in can't change it. Digit by digit in
// doubles (no BigInt, which backend/shared's tests can't compile): each
// position's sum stays an integer far below 2^53 for fewer than 2^40
// values. A value that isn't finite gives what adding them up one by one
// would; more values than that give NaN. A total that isn't 0 but is too
// small for a double gives the smallest double of its sign, so that it
// still counts as something.
export function exactDecimalSum(values: number[]) {
  if (!values.every(Number.isFinite)) return sum(values)
  if (!(values.length < 2 ** 40)) return NaN
  const parsed = values.map((x) => {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x))
    if (!match) throw new Error(`Unexpected number format: ${x}`)
    const [, sign, whole, fraction = '', exponent = '0'] = match
    return {
      negative: sign === '-',
      digits: (whole + fraction).replace(/^0+/, ''),
      // The value is digits × 10^power.
      power: Number(exponent) - fraction.length,
    }
  })
  const nonzero = parsed.filter(({ digits }) => digits.length > 0)
  if (nonzero.length === 0) return 0
  let lowest = Infinity
  for (const { power } of nonzero) lowest = Math.min(lowest, power)
  // Signed digit sums by position, 10^(lowest + i) at index i.
  const columns: number[] = []
  for (const { negative, digits, power } of nonzero) {
    const shift = power - lowest
    for (let k = 0; k < digits.length; k++) {
      const i = shift + digits.length - 1 - k
      columns[i] =
        (columns[i] ?? 0) + (negative ? -1 : 1) * (digits.charCodeAt(k) - 48)
    }
  }
  // Carry into digits 0-9. A negative carry out of the top means a negative
  // total: carry its negation instead.
  const carryOut = (signed: number[]) => {
    const out: number[] = []
    let carry = 0
    for (let i = 0; i < signed.length; i++) {
      const v = (signed[i] ?? 0) + carry
      const digit = ((v % 10) + 10) % 10
      out.push(digit)
      carry = (v - digit) / 10
    }
    while (carry > 0) {
      out.push(carry % 10)
      carry = Math.floor(carry / 10)
    }
    return { out, carry }
  }
  const first = carryOut(columns)
  const isNegative = first.carry < 0
  const { out } = isNegative ? carryOut(columns.map((v) => -(v ?? 0))) : first
  const total = out.reverse().join('').replace(/^0+/, '')
  if (total.length === 0) return 0
  const rounded = Number(`${isNegative ? '-' : ''}${total}e${lowest}`)
  if (rounded !== 0) return rounded
  return isNegative ? -Number.MIN_VALUE : Number.MIN_VALUE
}

// exactSum, or for values past what it adds up (2^1000 and up), the plain
// sum, so that a sum is never lost.
export function sumExactlyIfPossible(values: number[]) {
  const exact = exactSum(values)
  return Number.isNaN(exact) && values.every(Number.isFinite)
    ? sum(values)
    : exact
}
