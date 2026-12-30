import { Contract } from 'common/contract'

// The Home landing page: one payload, built on the server from live market
// data and the same for every visitor. See the spec in Notion, "Home page
// spec: an automated landing page (Dec 2026)".

export const HOME_TAB_KEYS = [
  'trending',
  'sports',
  'ai',
  'politics',
  'culture',
  'tech-science',
  'business',
  'perpetuals',
] as const
export type HomeTabKey = (typeof HOME_TAB_KEYS)[number]

export type HomeTab = {
  key: HomeTabKey
  label: string
  // The hub page for this category, when there is one.
  hubHref?: string
  // Up to HOME_CARDS_PER_TAB markets, best first.
  contractIds: string[]
}

export type HomeFeatured = {
  contractId: string
  // Distinct people who placed a non-bot bet in the last 24 hours.
  tradersToday: number
}

export type HomePayload = {
  builtTime: number
  // Lite contracts, shared across all blocks.
  contracts: Record<string, Contract>
  // Up to 3, best first, at most one per story.
  featured: HomeFeatured[]
  // Up to 4 markets with today's biggest moves.
  movers: string[]
  tabs: HomeTab[]
}

// A cached snapshot can be served at different ages.
export type HomeResponse = HomePayload & { ageMs: number }
