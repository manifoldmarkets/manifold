import { Contract, tradingAllowed } from 'common/contract'
import { welcome } from 'web/lib/welcome-rollout'
import { welcomeTipRank } from 'common/welcome-picks'

export function marketTipProps(contract: Contract) {
  if (!welcome.tips || !tradingAllowed(contract)) return {}
  const rank = welcomeTipRank(contract, Date.now())
  if (rank === undefined) return {}
  return {
    'data-welcome-tip': 'market',
    'data-welcome-market': contract.id,
    'data-welcome-rank': rank,
  }
}

export type MarketExample = { question: HTMLElement; id: string }

// On cards the actions can be siblings of the question. On a responsive
// table row there can be several copies of the action, only one visible.
export function marketShortcut(example: MarketExample) {
  const { question, id } = example
  if (!question.isConnected || question.dataset.welcomeMarket !== id) return
  const row = question.closest('[data-welcome-row]') ?? question
  return Array.from(
    row.querySelectorAll<HTMLElement>('[data-welcome-tip="discover"]')
  ).find(
    (el) => !el.matches(':disabled, [aria-disabled="true"]') && rendered(el)
  )
}

function rendered(el: HTMLElement) {
  if (el.closest('[inert], [aria-hidden="true"]')) return false
  const box = el.getBoundingClientRect()
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.left >= 0 &&
    box.right <= window.innerWidth &&
    window.getComputedStyle(el).visibility === 'visible'
  )
}

// Prefer a pair fully in view. On initial load only, allow a nearby question
// below the fold if the first screen contains nothing suitable.
export function chooseMarketExample(allowScroll: boolean) {
  if (document.querySelector('[role="dialog"]:not([inert])')) return
  let best:
    | { example: MarketExample; inView: boolean; rank: number }
    | undefined
  const questions = document.querySelectorAll<HTMLElement>(
    '[data-welcome-market]'
  )
  for (const question of Array.from(questions)) {
    const id = question.dataset.welcomeMarket
    const rank = Number(question.dataset.welcomeRank)
    if (!id || !Number.isFinite(rank) || !rendered(question)) continue
    const example = { question, id }
    const shortcut = marketShortcut(example)
    if (!shortcut) continue
    const q = question.getBoundingClientRect()
    const b = shortcut.getBoundingClientRect()
    const top = Math.min(q.top, b.top)
    const bottom = Math.max(q.bottom, b.bottom)
    const inView = top >= 64 && bottom <= window.innerHeight - 68
    if (
      !inView &&
      (!allowScroll || top < 64 || bottom > window.innerHeight * 2)
    )
      continue
    if (
      !best ||
      (inView && !best.inView) ||
      (inView === best.inView && rank < best.rank)
    )
      best = { example, inView, rank }
    if (inView && rank === 0) break
  }
  return best
}
