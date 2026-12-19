import { pacificStartOfDayMs } from './streak-snapshot'
import { DAY_MS } from './util/time'

export const FIRST_WRAPPED_YEAR = 2022
export const WRAPPED_TIME_ZONE = 'America/Los_Angeles'

// Noon UTC is always on the intended Los Angeles date, even on DST changes.
const midnight = (year: number, month: number, day: number) =>
  pacificStartOfDayMs(new Date(Date.UTC(year, month, day, 12)))

export const wrappedYearStart = (year: number) => midnight(year, 0, 1)

// Pacific midnight falls on the same calendar date in UTC.
const pacificDate = (date: Date) => new Date(pacificStartOfDayMs(date))
export const wrappedCurrentYear = (now = new Date()) =>
  pacificDate(now).getUTCFullYear()

export function wrappedYear(now = new Date()) {
  const local = pacificDate(now)
  return local.getUTCFullYear() - (local.getUTCMonth() === 11 ? 0 : 1)
}

export function wrappedPeriod(year: number, now = Date.now()) {
  const start = wrappedYearStart(year)
  const end = Math.max(start, Math.min(now, wrappedYearStart(year + 1)))
  const local = pacificDate(new Date(end))
  const previousYear = local.getUTCFullYear() - 1
  const month = local.getUTCMonth()
  const day = local.getUTCDate()
  const previousDay = midnight(previousYear, month, day)
  // Use elapsed time since midnight to keep previousEnd monotonic through a
  // repeated hour. Clamp to the comparison day's length. Leap day maps to
  // March 1 at midnight, with no additional trades until March 1 starts.
  const previousEnd =
    month === 1 && day === 29
      ? previousDay
      : Math.min(
          previousDay + (end - local.getTime()),
          midnight(previousYear, month, day + 1)
        )
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    previousStart: new Date(wrappedYearStart(year - 1)).toISOString(),
    previousEnd: new Date(previousEnd).toISOString(),
  }
}

// The end is exclusive. Compare calendar dates in UTC so a 23- or 25-hour
// Pacific day counts exactly once, even when the period ends at midnight.
export function wrappedPeriodDays(year: number, end: string) {
  const last = pacificDate(new Date(Date.parse(end) - 1))
  const date = Date.UTC(
    last.getUTCFullYear(),
    last.getUTCMonth(),
    last.getUTCDate()
  )
  return 1 + (date - Date.UTC(year, 0, 1)) / DAY_MS
}

// Stored snapshots keep only the market id. The API adds the question, slug
// and creator username from the live tables on every read.
export type WrappedMarketRef = { contractId: string }
export type WrappedMarket = WrappedMarketRef & {
  question: string
  slug: string
  creatorUsername: string
}

type Rank = { rank: number; total: number }

export type WrappedMatch = { userId: string; markets: number; wins: number }
export type WrappedPerson = WrappedMatch & {
  username: string
  name: string
  avatarUrl: string
}

export type WrappedStats<
  Peer extends WrappedMatch = WrappedPerson,
  Market extends WrappedMarketRef = WrappedMarket
> = {
  ally: Peer | null
  rival: Peer | null
  year: number
  end: string
  bonuses: {
    streak: number
    creator: number
    referral: number
    total: number
    payments: number
  } | null
  previousTrades: number
  trades: number
  volume: number
  markets: number
  yes: number
  no: number
  against: number
  picks: { total: number; correct: number; expected: number } | null
  months: number[]
  days: number
  streak: number
  busiestDay: { day: string; trades: number } | null
  favorite: (Market & { trades: number }) | null
  topics: { name: string; markets: number }[]
  portfolioChange: number | null
  wins: number
  losses: number
  best: (Market & { profit: number } & Rank) | null
  worst: (Market & { profit: number }) | null
  longshot: (Market & { price: number; side: 'YES' | 'NO' }) | null
  league:
    | ({
        season: number
        score: number
        seasons: number
        atOrAbove: number
      } & Rank)
    | null
  created: number
  biggestCreation: (Market & { traders: number }) | null
  comments: number
  likesReceived: number
  posts: number
  likesGiven: number
  follows: number
  perpTrades: number
}

export type TradingDay = { day: string; trades: number }

// Input is one row per Pacific calendar date in ascending order, never a raw bet history.
export function tradingCalendar(days: TradingDay[]) {
  const months = Array<number>(12).fill(0)
  let streak = 0
  let run = 0
  let previous: number | undefined
  let busiestDay: TradingDay | null = null
  let trades = 0
  for (const entry of days) {
    const time = Date.parse(entry.day)
    if (
      !Number.isFinite(time) ||
      !Number.isSafeInteger(entry.trades) ||
      entry.trades < 1
    )
      throw new Error('Invalid trading day')
    months[new Date(time).getUTCMonth()] += entry.trades
    trades += entry.trades
    if (!busiestDay || entry.trades > busiestDay.trades) busiestDay = entry
    run = previous !== undefined && time - previous === 86400000 ? run + 1 : 1
    streak = Math.max(streak, run)
    previous = time
  }
  return { months, days: days.length, trades, streak, busiestDay }
}

export function hasWrappedActivity(
  s: WrappedStats<WrappedMatch, WrappedMarketRef>
) {
  return Boolean(
    s.ally ||
      s.rival ||
      s.trades ||
      s.created ||
      s.wins ||
      s.losses ||
      s.comments ||
      s.posts ||
      s.likesGiven ||
      s.follows ||
      s.perpTrades ||
      s.league ||
      s.bonuses ||
      s.portfolioChange
  )
}

export function tradingStyle(s: WrappedStats<WrappedMatch, WrappedMarketRef>) {
  const buys = s.yes + s.no
  if (s.created && s.created * 5 >= s.markets)
    return {
      name: 'The Curator',
      reason: 'You gave other forecasters questions to chase.',
    }
  if (s.comments + s.posts > s.trades + s.perpTrades)
    return {
      name: 'The Debater',
      reason: 'You wrote more comments and posts than you made trades.',
    }
  if (buys >= 10 && s.against > buys / 2)
    return {
      name: 'The Contrarian',
      reason:
        'You backed the less likely side on most of your YES and NO buys.',
    }
  if (s.days >= 30 && s.days * 5 >= wrappedPeriodDays(s.year, s.end) * 4)
    return {
      name: 'The Regular',
      reason: 'You traded on most days of the year.',
    }
  if (s.perpTrades > s.trades)
    return {
      name: 'The Perps Trader',
      reason: 'You made more perp trades than prediction market trades.',
    }
  if (s.trades >= 5 && s.favorite && s.favorite.trades * 3 >= s.trades)
    return {
      name: 'The Specialist',
      reason: 'At least a third of your trades were on one question.',
    }
  if (s.markets >= 50)
    return {
      name: 'The Explorer',
      reason: 'You put mana behind at least 50 different questions.',
    }
  if (s.trades || s.wins || s.losses)
    return {
      name: 'The Forecaster',
      reason: 'You put your predictions to the test.',
    }
  return {
    name: 'The Observer',
    reason: 'You kept a finger on the pulse of Manifold.',
  }
}
