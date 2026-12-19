export const FIRST_WRAPPED_YEAR = 2022

// Keep the most recent December edition on the cover until the next one.
// The picker also offers this year's running totals.
export function wrappedYear(now = new Date()) {
  return now.getUTCFullYear() - (now.getUTCMonth() === 11 ? 0 : 1)
}

export function wrappedPeriod(year: number, now = Date.now()) {
  const start = Date.UTC(year, 0)
  const end = Math.min(now, Date.UTC(year + 1, 0))
  const previousEnd = new Date(end)
  // Feb 29 has no counterpart. Compare through all of Feb 28 last year.
  if (previousEnd.getUTCMonth() === 1 && previousEnd.getUTCDate() === 29) {
    previousEnd.setUTCDate(1)
    previousEnd.setUTCMonth(2)
    previousEnd.setUTCHours(0, 0, 0, 0)
  }
  previousEnd.setUTCFullYear(previousEnd.getUTCFullYear() - 1)
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    previousStart: new Date(Date.UTC(year - 1, 0)).toISOString(),
    previousEnd: previousEnd.toISOString(),
  }
}

export type WrappedMarket = {
  question: string
  slug: string
  creatorUsername: string
}

type Rank = { rank: number; total: number }

export type WrappedStats = {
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
  favorite: (WrappedMarket & { trades: number }) | null
  topics: { name: string; markets: number }[]
  portfolioChange: number | null
  wins: number
  losses: number
  best: (WrappedMarket & { profit: number } & Rank) | null
  worst: (WrappedMarket & { profit: number }) | null
  longshot: (WrappedMarket & { price: number; side: 'YES' | 'NO' }) | null
  league:
    | ({
        season: number
        score: number
        seasons: number
        atOrAbove: number
      } & Rank)
    | null
  created: number
  biggestCreation: (WrappedMarket & { traders: number }) | null
  comments: number
  likesReceived: number
  posts: number
  likesGiven: number
  follows: number
  perpTrades: number
}

export type TradingDay = { day: string; trades: number }

// Input is one row per UTC date in ascending order, never a raw bet history.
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

export function hasWrappedActivity(s: WrappedStats) {
  return Boolean(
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

export function tradingStyle(s: WrappedStats) {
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
  if (s.streak >= 30)
    return {
      name: 'The Regular',
      reason: 'You traded for at least 30 days in a row.',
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
