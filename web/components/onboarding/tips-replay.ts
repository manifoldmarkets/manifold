import type { ParsedUrlQuery } from 'querystring'
import type { Contract } from 'common/contract'
import type { WelcomeTipEvent } from 'common/onboarding'
import { ENV } from 'common/envs/constants'
import { welcome } from 'web/lib/welcome-rollout'

const replayEnabled = ENV === 'DEV' && welcome.tips

export const isTipsReplayRequest = (query: ParsedUrlQuery) =>
  replayEnabled && query.replay === 'tips' && query.guide === 'b'

// Kept in the current tab's JS only. Next.js changes Page on a market click.
// A full reload restarts the demo and never touches the account's tips.
type Replay = { owner: string | null; shown: WelcomeTipEvent[] }
let current: Replay | undefined

export function tipsReplay(owner: string | null | undefined) {
  return replayEnabled && current?.owner === owner ? current : undefined
}
export function beginTipsReplay(owner: string | null) {
  if (replayEnabled) current = { owner, shown: ['start'] }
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
