import { addDays } from './stats-window'

export type WelcomeTotals = { markets: number; trades: number }
export type WelcomeDay = WelcomeTotals & { day: string }
export type WelcomeActivity = {
  total: WelcomeTotals
  week: WelcomeDay[]
  today: WelcomeDay
  asOf: number
  recentTrades: number
}

export function validCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

// Keep a partial current day out of both the historical totals and the seven
// complete days. The public /stats series has zero-activity gaps at launch.
export function welcomeHistory(
  rows: readonly {
    start_date: string
    bet_count: number | null
    contract_count: number | null
  }[],
  today: string
) {
  const past = rows.filter((row) => row.start_date < today)
  const week: WelcomeDay[] = []
  let markets = 0,
    trades = 0
  if (past[0]?.start_date !== '2021-12-17') return
  const last = past[past.length - 1]?.start_date
  if (!last || last < addDays(today, -2)) return
  let prev: string | undefined
  for (const { start_date: day, contract_count, bet_count } of past) {
    // The two missing launch dates had no activity. Reject later gaps or truncation.
    if (
      prev &&
      day !== addDays(prev, 1) &&
      !(prev === '2021-12-24' && day === '2021-12-27')
    )
      return
    prev = day
    if (
      !validCount(bet_count) ||
      (!validCount(contract_count) &&
        !(day === '2021-12-23' && contract_count === null))
    )
      return
    markets += contract_count ?? 0
    trades += bet_count
    if (day >= addDays(last, -6))
      week.push({ day, markets: contract_count ?? 0, trades: bet_count })
  }
  if (
    week.length !== 7 ||
    week.some((entry, i) => entry.day !== addDays(last, i - 6))
  )
    return
  return { markets, trades, week, nextDay: addDays(last, 1) }
}

export function isWelcomeActivity(value: unknown): value is WelcomeActivity {
  if (!value || typeof value !== 'object') return false
  const data = value as Partial<WelcomeActivity>
  const pair = (v?: WelcomeTotals) =>
    validCount(v?.markets) && validCount(v?.trades)
  const day = (v?: WelcomeDay) =>
    pair(v) && typeof v?.day === 'string' && /^\d{4}-\d\d-\d\d$/.test(v.day)
  return (
    pair(data.total) &&
    validCount(data.recentTrades) &&
    data.recentTrades <= (data.today?.trades ?? -1) &&
    data.recentTrades <= (data.total?.trades ?? -1) &&
    validCount(data.asOf) &&
    Array.isArray(data.week) &&
    data.week.length === 7 &&
    data.week.every(day) &&
    day(data.today)
  )
}

// Keep a few confirmed trades in reserve on entry. When polling resumes
// after a long pause, skip ahead instead of animating a stale count for minutes.
const reserve = 6
export function startingTrades({ total, recentTrades }: WelcomeActivity) {
  return total.trades - Math.min(reserve, recentTrades)
}

export function nextTrades(shown: number, target: number) {
  const gap = target - shown
  if (gap <= 0) return target
  if (gap > 2 * reserve) return target - reserve
  return shown + (gap > reserve ? 2 : 1)
}
