// returns a string no longer than 4 characters
// Each limit is where the number starts rounding up to 1000 of its unit, so
// 999,999 is 1.0M, not 1000k.
export function shortenNumber(num: number): string {
  if (num < 1e3) return Math.round(num).toString() // less than 1000
  if (num >= 1e3 && num < 999.45e3) {
    const rounded = Math.round(num / 100) / 10
    return rounded.toFixed(rounded < 10 ? 1 : 0) + 'k' // Ensuring the total length is 4 or less
  }
  if (num >= 999.45e3 && num < 999.45e6) {
    const rounded = Math.round(num / 1e5) / 10
    return rounded.toFixed(rounded < 10 ? 1 : 0) + 'M'
  }
  if (num >= 999.45e6 && num < 999.45e9) {
    const rounded = Math.round(num / 1e8) / 10
    return rounded.toFixed(rounded < 10 ? 1 : 0) + 'B'
  }
  if (num >= 999.45e9) {
    const rounded = Math.round(num / 1e11) / 10
    return rounded.toFixed(rounded < 10 ? 1 : 0) + 'T'
  }
  return num.toString() // Fallback, ideally never hit if all cases are covered
}

export function numberWithCommas(x: number) {
  return x.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
