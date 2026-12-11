import { LimitBet } from '../bet'
import { APIPath } from './schema'

// Trades the signed-in user makes from this client. After one succeeds, the
// client reads the market, the trader's position, orders and balance again,
// in case the live update for the trade is missed (e.g. the websocket was
// down). A perp order is queued: its reply follows the margin reserved, and
// the client polls for its fill (see usePerpOrder).
export const OWN_TRADE_PATHS = [
  'bet',
  'multi-bet',
  'multi-sell',
  'market/:contractId/sell',
  'bet/cancel/:betId',
  'place-perp-trade',
  'close-perp-position',
] as const satisfies readonly APIPath[]

export type OwnTradePath = (typeof OWN_TRADE_PATHS)[number]

export const isOwnTradePath = (path: string): path is OwnTradePath =>
  (OWN_TRADE_PATHS as readonly string[]).includes(path)

const prop = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined

const nonEmptyString = (value: unknown) =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/** The market a successful API call traded on, or undefined if the call was
 * not a trade. A dry run is not a trade. A cancelled order names its market
 * only in the reply. */
export function ownTradeContractId(
  path: string,
  params: unknown,
  result: unknown
): string | undefined {
  if (!isOwnTradePath(path)) return undefined
  if (path === 'bet/cancel/:betId')
    return nonEmptyString(prop(result, 'contractId'))
  if (path === 'bet' && prop(params, 'dryRun') === true) return undefined
  return nonEmptyString(prop(params, 'contractId'))
}

/** The bets a trade's reply holds in full, to show at once: a cancelled order
 * can't change again, so its reply is never older than a live update. */
export function ownTradeBets(path: string, result: unknown) {
  if (path !== 'bet/cancel/:betId') return undefined
  if (!nonEmptyString(prop(result, 'id'))) return undefined
  if (!nonEmptyString(prop(result, 'contractId'))) return undefined
  return [result as LimitBet]
}

type Versioned = {
  lastBetTime?: number
  lastUpdatedTime?: number
  isResolved?: boolean
  resolutionTime?: number
}

const timeOrZero = (time: number | undefined) =>
  time !== undefined && Number.isFinite(time) ? time : 0

/** Whether a market read is as new as the market shown, as far as its times
 * tell. lastBetTime only moves forward, so a read behind it missed a trade
 * already shown. lastUpdatedTime can't be used: resolving sets it back to the
 * close time. Unresolving sets it to the time it happened, so a read and the
 * market shown that differ on being resolved are ordered by it. Equal times
 * don't prove a read is as new: some changes, like a comment or an answer
 * resolving, move neither (see readAfterLiveUpdates). */
export function isContractReadCurrent(read: Versioned, shown: Versioned) {
  if (!!read.isResolved !== !!shown.isResolved)
    return read.isResolved
      ? // Resolved unless shown saw an unresolve after the read's resolution.
        timeOrZero(shown.lastUpdatedTime) <= timeOrZero(read.resolutionTime)
      : // Unresolved since shown's resolution.
        timeOrZero(read.lastUpdatedTime) > timeOrZero(shown.resolutionTime)
  if (
    read.isResolved &&
    timeOrZero(read.resolutionTime) !== timeOrZero(shown.resolutionTime)
  )
    return timeOrZero(read.resolutionTime) > timeOrZero(shown.resolutionTime)
  return timeOrZero(read.lastBetTime) >= timeOrZero(shown.lastBetTime)
}
