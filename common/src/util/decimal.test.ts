import {
  addDecimals,
  alignDecimals,
  Decimal,
  multiplyDecimals,
  subtractDecimals,
  toDecimal,
} from './decimal'

// The decimal written out: '-0.05' for -5 × 10^-2.
const write = ({ digits, places }: Decimal) => {
  const [sign, all] = digits < 0 ? ['-', String(-digits)] : ['', String(digits)]
  const padded = all.padStart(places + 1, '0')
  const whole = padded.slice(0, padded.length - places)
  const fraction = padded.slice(padded.length - places)
  return sign + (fraction ? `${whole}.${fraction}` : whole)
}

describe('toDecimal', () => {
  it.each([
    [0, '0'],
    [-0, '0'],
    [12.5, '12.5'],
    [-0.05, '-0.05'],
    [0.1 + 0.2, '0.30000000000000004'],
    [1.5e-7, '0.00000015'],
    [1e-7, '0.0000001'],
    [123456789012345680000, '123456789012345680000'],
    [1e21, '1000000000000000000000'],
    [-1.25e22, '-12500000000000000000000'],
  ])('reads %s as the decimal it is written as', (value, written) => {
    expect(write(toDecimal(value))).toBe(written)
  })

  it('keeps every digit of a decimal given as text', () => {
    for (const text of ['0.98955613577023498695', '-7.10', '40000000000'])
      expect(write(toDecimal(text))).toBe(text)
  })

  it.each([NaN, Infinity, -Infinity, 'NaN', '', '1.', '.5', '0x10', ' 1'])(
    'refuses %p',
    (value) => {
      expect(() => toDecimal(value)).toThrow('Not a decimal')
    }
  )
})

describe('decimal arithmetic', () => {
  const [a, b] = [toDecimal(1.4), toDecimal(0.75)]

  it('has no roundings', () => {
    expect(1.4 * 0.75).not.toBe(1.05)
    expect(write(multiplyDecimals(a, b))).toBe('1.050')
    expect(0.1 + 0.2).not.toBe(0.3)
    expect(write(addDecimals(toDecimal(0.1), toDecimal(0.2)))).toBe('0.3')
    expect(1 - 0.8).not.toBe(0.2)
    expect(write(subtractDecimals(toDecimal(1), toDecimal(0.8)))).toBe('0.2')
  })

  it('takes different numbers of places, and signs', () => {
    expect(write(addDecimals(a, b))).toBe('2.15')
    expect(write(subtractDecimals(b, a))).toBe('-0.65')
    expect(write(multiplyDecimals(toDecimal(-3), b))).toBe('-2.25')
    expect(write(addDecimals(toDecimal(1e21), toDecimal(1e-7)))).toBe(
      '1000000000000000000000.0000001'
    )
  })
})

describe('alignDecimals', () => {
  it('writes them all to as many places as the longest', () => {
    const aligned = alignDecimals([2, 0.5, -0.125].map(toDecimal))
    expect(aligned.map(String)).toEqual(['2000', '500', '-125'])
    expect(alignDecimals([])).toEqual([])
  })
})
