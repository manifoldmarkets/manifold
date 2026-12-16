import type { ParsedUrlQuery } from 'querystring'
import type { Contract } from 'common/contract'
import { WELCOME_V3_ENABLED, WelcomeTipEvent } from 'common/onboarding'

export const isTipsReplayRequest = (query: ParsedUrlQuery) =>
  WELCOME_V3_ENABLED && query.replay === 'tips' && query.guide === 'b'

// Kept in the current tab's JS only. Next.js changes Page on a market click.
// A full reload restarts the demo and never touches the account's tips.
type Replay = { owner: string | null; shown: WelcomeTipEvent[] }
let current: Replay | undefined

export function tipsReplay(owner: string | null | undefined) {
  return WELCOME_V3_ENABLED && current?.owner === owner ? current : undefined
}
export function beginTipsReplay(owner: string | null) {
  if (WELCOME_V3_ENABLED) current = { owner, shown: ['start'] }
}
export function endTipsReplay() {
  current = undefined
}

// Only show a signed-out order preview for the markets taught by the tour.
// Submitting it still requires signing in.
export const previewTourOrder = (contract: Contract) =>
  contract.outcomeType === 'BINARY' &&
  contract.token === 'MANA' &&
  !!tipsReplay(null)
