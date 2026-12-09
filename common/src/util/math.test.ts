import {
  exactDecimalSum,
  exactPartials,
  exactSum,
  sumExactlyIfPossible,
} from './math'

// Every double is an integer multiple of 2^-1074: this is that integer.
const exact = (x: number) => {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  const bits = view.getBigUint64(0)
  const exponent = Number((bits >> 52n) & 0x7ffn)
  const fraction = bits & ((1n << 52n) - 1n)
  const mantissa = exponent === 0 ? fraction : fraction | (1n << 52n)
  const scaled = mantissa << BigInt(Math.max(exponent, 1) - 1)
  return bits >> 63n ? -scaled : scaled
}
// The next double up from a positive one.
const nextUp = (x: number) => {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  view.setBigUint64(0, view.getBigUint64(0) + 1n)
  return view.getFloat64(0)
}
const fromHex = (mantissa: string, exponent: number) =>
  (parseInt(mantissa, 16) / 2 ** 52) * 2 ** exponent

const rng = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}
const shuffle = <T>(xs: T[], random: () => number) => {
  const ys = [...xs]
  for (let i = ys.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const t = ys[i]
    ys[i] = ys[j]
    ys[j] = t
  }
  return ys
}

describe('exactSum', () => {
  it("gives Python's math.fsum results", () => {
    // From CPython's test_math.testFsum.
    const cases: [number[], number][] = [
      [[], 0],
      [[0], 0],
      [[1e100, 1, -1e100, 1e-100, 1e50, -1, -1e50], 1e-100],
      [[2 ** 53, -0.5, -(2 ** -54)], 2 ** 53 - 1],
      [[2 ** 53, 1, 2 ** -100], 2 ** 53 + 2],
      [[2 ** 53 + 10, 1, 2 ** -100], 2 ** 53 + 12],
      [[2 ** 53 - 4, 0.5, 2 ** -54], 2 ** 53 - 3],
      [
        Array.from({ length: 1000 }, (_, i) => 1 / (i + 1)),
        fromHex('1df11f45f4e61a', 2),
      ],
      [
        Array.from({ length: 1000 }, (_, i) => (-1) ** (i + 1) / (i + 1)),
        -fromHex('162a2af1bd3624', -1),
      ],
      [[1e16, 1, 1e-16], 10000000000000002],
      [[1e16 - 2, 1 - 2 ** -53, -(1e16 - 2), -(1 - 2 ** -53)], 0],
      [Array(10).fill(0.1), 1],
    ]
    for (const [values, expected] of cases)
      expect(exactSum(values)).toBe(expected)
  })

  it('is the double nearest the exact sum, whatever the order', () => {
    const random = rng(4275)
    for (let trial = 0; trial < 500; trial++) {
      const n = 1 + Math.floor(random() * 40)
      const values = Array.from(
        { length: n },
        () => (random() - 0.5) * 10 ** Math.floor(random() * 24 - 12)
      )
      // Rows that cancel, as a provider's adds and withdrawals do.
      if (random() < 0.5)
        values.push(-exactSum(values) * (1 + random() * 1e-12))
      const result = exactSum(values)
      for (let t = 0; t < 5; t++)
        expect(exactSum(shuffle(values, random))).toBe(result)
      const truth = values.reduce((total, x) => total + exact(x), 0n)
      const error = exact(result) - truth
      const half = exact(Math.abs(result)) - exact(nextUp(Math.abs(result)))
      // Within half an ulp of the result (the spacing above it bounds the
      // one below).
      expect(2n * (error < 0n ? -error : error) <= -half).toBe(true)
      // The partials are exact.
      expect(exactPartials(values).reduce((t, x) => t + exact(x), 0n)).toBe(
        truth
      )
    }
  })

  it('adds up rows that nearly cancel the same in any order', () => {
    // A provider's 1,000,000, a hundred 0.1s and a withdrawal: added one by
    // one in different orders these come to 0, or to 2.3e-9, or less.
    const rows = [1e6, ...Array(100).fill(0.1), -1000009.9999999977]
    const net = exactSum(rows)
    expect(net).toBeGreaterThan(2.3e-9)
    expect(net).toBeLessThan(2.4e-9)
    expect(exactSum([...rows].reverse())).toBe(net)
    expect(exactSum([rows[101], ...rows.slice(0, 101)])).toBe(net)
  })

  it('gives NaN or infinity as plain addition does for values that are not finite', () => {
    expect(exactSum([1, NaN])).toBeNaN()
    expect(exactSum([1, Infinity])).toBe(Infinity)
    expect(exactSum([Infinity, -Infinity])).toBeNaN()
    expect(exactSum([Number.MAX_VALUE, Number.MAX_VALUE])).toBeNaN()
  })

  it('gives NaN in any order for values too large to add up without overflow', () => {
    // [1e308, 1e308, -1e308] overflowed part way and gave NaN, while
    // [1e308, -1e308, 1e308] gave 1e308 (the first reviewer's).
    expect(exactSum([1e308, 1e308, -1e308])).toBeNaN()
    expect(exactSum([1e308, -1e308, 1e308])).toBeNaN()
    expect(exactSum([2 ** 999, 2 ** 999, -(2 ** 999)])).toBe(2 ** 999)
  })
})

// The exact sum of the values as their shortest decimals, by BigInt, read
// back as a double.
const decimalOracle = (values: number[]) => {
  const parsed = values.map((x) => {
    const [, sign, whole, fraction = '', exponent = '0'] =
      /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x))!
    const mantissa = BigInt(whole + fraction)
    return {
      mantissa: sign ? -mantissa : mantissa,
      power: Number(exponent) - fraction.length,
    }
  })
  if (parsed.length === 0) return 0
  const lowest = Math.min(...parsed.map(({ power }) => power))
  const total = parsed.reduce(
    (t, { mantissa, power }) => t + mantissa * 10n ** BigInt(power - lowest),
    0n
  )
  return total === 0n ? 0 : Number(`${total}e${lowest}`)
}

describe('exactDecimalSum', () => {
  it('adds the values up as the decimals they are kept as', () => {
    expect(exactDecimalSum([...Array(10).fill(0.1), -1])).toBe(0)
    expect(exactDecimalSum([0.1, 0.2, -0.3])).toBe(0)
    expect(exactDecimalSum([-0.1, -0.2])).toBe(-0.3)
    // A real remainder of 1e-13 (the first reviewer case), which as doubles
    // is 1.1368683772161603e-13.
    expect(exactDecimalSum([1000, -999.9999999999999])).toBe(1e-13)
    expect(
      exactDecimalSum([1e6, ...Array(100).fill(0.1), -1000009.9999999977])
    ).toBe(2.3e-9)
    expect(exactDecimalSum([1e300, -1e300, 1e-300])).toBe(1e-300)
    expect(exactDecimalSum([5e-324, 5e-324])).toBe(1e-323)
    expect(exactDecimalSum([1e21, 1])).toBe(1e21 + 1) // rounds to 1e21
    expect(exactDecimalSum([])).toBe(0)
    expect(exactDecimalSum([0, -0])).toBe(0)
  })

  it('matches exact BigInt arithmetic on the decimals, in any order', () => {
    const random = rng(4279)
    for (let trial = 0; trial < 1000; trial++) {
      const n = 1 + Math.floor(random() * 30)
      const values = Array.from({ length: n }, () => {
        const x = (random() - 0.5) * 10 ** Math.floor(random() * 30 - 15)
        // Some rounded to cents, as amounts typed in are.
        return random() < 0.3 ? Math.round(x * 100) / 100 : x
      })
      if (random() < 0.5) values.push(-decimalOracle(values))
      const expected = decimalOracle(values)
      expect(exactDecimalSum(values)).toBe(expected)
      expect(exactDecimalSum(shuffle(values, random))).toBe(expected)
    }
  })

  it('gives NaN or infinity as plain addition does for values that are not finite', () => {
    expect(exactDecimalSum([1, NaN])).toBeNaN()
    expect(exactDecimalSum([1, Infinity])).toBe(Infinity)
  })

  it('adds up long ledgers, and keeps a total too small for a double as something', () => {
    // 130,000 rows overflowed the call stack (the first reviewer case).
    expect(exactDecimalSum(Array(130000).fill(0.01))).toBe(1300)
    // 1e-324 as decimals, which as a double would be 0.
    expect(
      exactDecimalSum([
        2.225073858507201e-308, 5e-324, -2.2250738585072014e-308,
      ])
    ).toBe(Number.MIN_VALUE)
    expect(
      exactDecimalSum([
        -2.225073858507201e-308, -5e-324, 2.2250738585072014e-308,
      ])
    ).toBe(-Number.MIN_VALUE)
  })
})

describe('sumExactlyIfPossible', () => {
  it('adds up exactly where it can, and plainly past that', () => {
    expect(sumExactlyIfPossible([0.1, 0.2, -0.3])).toBe(
      exactSum([0.1, 0.2, -0.3])
    )
    expect(sumExactlyIfPossible([1e302, 1e302])).toBe(2e302)
    expect(sumExactlyIfPossible([1, NaN])).toBeNaN()
  })
})
