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

type Versioned = { lastUpdatedTime?: number; lastBetTime?: number }

const timeOrZero = (time: number | undefined) =>
  time !== undefined && Number.isFinite(time) ? time : 0

/** Whether a market read is as new as the market shown, as far as its times
 * tell. Every trade moves lastUpdatedTime and lastBetTime forward, so a read
 * behind on either missed a change already shown, e.g. a live update for a
 * later trade. Equal times don't prove it: some changes, like an answer
 * resolving, move neither (see readAfterLiveUpdates). */
export function isContractReadCurrent(read: Versioned, shown: Versioned) {
  return (
    timeOrZero(read.lastUpdatedTime) >= timeOrZero(shown.lastUpdatedTime) &&
    timeOrZero(read.lastBetTime) >= timeOrZero(shown.lastBetTime)
  )
}
