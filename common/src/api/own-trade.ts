import { LimitBet } from '../bet'
import { APIPath } from './schema'
import { APIError } from './utils'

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

/** Whether a failed trade call may still have gone through: its reply was
 * lost, or a server or gateway failed (e.g. a 504 after the trade committed).
 * A refusal (4xx) changed nothing. */
export const mayHaveCommitted = (error: unknown) =>
  !(error instanceof APIError) || error.code >= 500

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

/** Whether a trade call was a bet made in reply to a comment, or the cancel
 * of one (its reply, or the order cancelled, names the comment). Lists of
 * those bets alone (a market's comment threads) are read again only after
 * one. */
export const isCommentReplyTrade = (
  path: string,
  params: unknown,
  result?: unknown
) =>
  (path === 'bet' && !!nonEmptyString(prop(params, 'replyToCommentId'))) ||
  (path === 'bet/cancel/:betId' &&
    !!nonEmptyString(prop(result, 'replyToCommentId')))

/** The bets a trade's reply holds, to show at once: a cancelled order. Only
 * its cancellation is news: the reply can hold the order as read before a
 * fill that landed meanwhile. */
export function ownTradeBets(path: string, result: unknown) {
  if (path !== 'bet/cancel/:betId') return undefined
  if (!nonEmptyString(prop(result, 'id'))) return undefined
  if (!nonEmptyString(prop(result, 'contractId'))) return undefined
  return [result as LimitBet]
}
