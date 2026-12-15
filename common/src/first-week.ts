import type { Bet } from './bet'
import type { User } from './user'
import { DAY_MS, WEEK_MS } from './util/time'

export const FIRST_WEEK_SAMPLE = 10
export type FirstWeekMode = 'related' | 'recap'

export function firstWeekMode(
  user: Pick<
    User,
    'createdTime' | 'lastBetTime' | 'isBot' | 'shouldShowWelcome'
  >,
  now: number
): FirstWeekMode | undefined {
  const age = now - user.createdTime
  if (
    user.isBot ||
    user.shouldShowWelcome ||
    !user.lastBetTime ||
    !Number.isFinite(user.lastBetTime) ||
    user.lastBetTime < user.createdTime ||
    !Number.isFinite(age) ||
    age < 0 ||
    age >= WEEK_MS
  )
    return
  return age < DAY_MS ? 'related' : 'recap'
}

type Purchase = Pick<
  Bet,
  | 'contractId'
  | 'userId'
  | 'amount'
  | 'shares'
  | 'isApi'
  | 'isRedemption'
  | 'isRebalance'
  | 'isAutoRedemption'
>

// The public /bets query is oldest first. A full page can't prove that
// this person has only tried one market, so don't suggest another one.
export function firstWeekPurchase<T extends Purchase>(
  bets: T[],
  userId: string,
  mode: FirstWeekMode
) {
  const buys = bets.filter(
    (b) =>
      b.userId === userId &&
      !b.isApi &&
      !b.isRedemption &&
      !b.isAutoRedemption &&
      !b.isRebalance &&
      Number.isFinite(b.amount) &&
      b.amount > 0 &&
      Number.isFinite(b.shares) &&
      b.shares > 0
  )
  const first = buys[0]
  if (
    !first ||
    (mode === 'related' &&
      (bets.length >= FIRST_WEEK_SAMPLE ||
        buys.some((b) => b.contractId !== first.contractId)))
  )
    return
  return first
}
