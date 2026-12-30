import { sortBy } from 'lodash'
import { floatingGreaterEqual } from 'common/util/math'
import {
  HOME_CARDS_PER_TAB,
  HOME_FEATURE_PERPS,
  HOME_FEATURED_COUNT,
  HOME_MIN_MOVER_CHANGE,
  HOME_MIN_TRADERS_TODAY_FEATURED,
  HOME_MIN_TRADERS_TODAY_TAB,
  HOME_MIN_TRADERS_TOTAL_FEATURED,
  HOME_MIN_TRADERS_TOTAL_MOVER,
  HOME_MIN_TRADERS_TOTAL_TAB,
  HOME_MOVERS_COUNT,
  HOME_PERSONAL_QUESTION_PATTERN,
  HOME_SAME_STORY_SIMILARITY,
} from './home-config'
import type { HomeTabKey } from './home-types'

export type HomeCandidate = {
  id: string
  tradersToday: number
  tradersTotal: number
  importanceScore: number
  freshnessScore: number
  dailyScore: number
  dayChange?: number | null
  pushedUp: boolean
  outcomeType: string
  tabKeys: readonly HomeTabKey[]
}

export type SimilarityLookup = (a: string, b: string) => number | undefined

// Mirror PostgreSQL's word boundaries. JS \b would split names like Iñaki.
const wordChar = '[\\p{L}\\p{Nd}_]'
const personalQuestion = new RegExp(
  `(?<!${wordChar})${HOME_PERSONAL_QUESTION_PATTERN}(?!${wordChar})`,
  'iu'
)
export const isPersonalQuestion = (question: string) =>
  personalQuestion.test(question)

export const isSameStory = (
  a: string,
  b: string,
  similarity: SimilarityLookup
) => {
  const score = similarity(a, b)
  return (
    score !== undefined &&
    Number.isFinite(score) &&
    score >= HOME_SAME_STORY_SIMILARITY
  )
}

const descending = (score: number) =>
  Number.isFinite(score) ? -score : Infinity

const byImportance = (market: HomeCandidate) =>
  descending(market.importanceScore)
const byTraders = (market: HomeCandidate) => descending(market.tradersToday)

// Only accepted markets can block later stories. Replay also needs to know
// which earlier pick caused a skip.
const matchingStory = (
  market: HomeCandidate,
  picked: readonly HomeCandidate[],
  similarity: SimilarityLookup
) => picked.find((other) => isSameStory(market.id, other.id, similarity))

type FeaturedCandidate = HomeCandidate & { ineligibleReason?: string | null }

export function featuredDecisions<T extends FeaturedCandidate>(
  candidates: readonly T[],
  similarity: SimilarityLookup
) {
  const picked: T[] = []
  const decisions: { market: T; reason?: string; fill: boolean }[] = []
  const remaining: T[] = []
  const consider = (market: T, fill: boolean) => {
    const match = matchingStory(market, picked, similarity)
    const reason = match && `same story as ${match.id}`
    decisions.push({ market, reason, fill })
    if (!match) picked.push(market)
  }

  const ranked = sortBy(
    candidates,
    (c) => !c.pushedUp,
    byTraders,
    byImportance,
    'id'
  )
  for (const market of ranked) {
    const meetsThreshold =
      market.tradersToday >= HOME_MIN_TRADERS_TODAY_FEATURED &&
      market.tradersTotal >= HOME_MIN_TRADERS_TOTAL_FEATURED
    const ineligibleReason =
      market.ineligibleReason ??
      (!HOME_FEATURE_PERPS && market.outcomeType === 'PERP' && !market.pushedUp
        ? 'perpetual'
        : undefined)
    if (ineligibleReason || !meetsThreshold) {
      decisions.push({
        market,
        reason: ineligibleReason ?? 'below threshold',
        fill: false,
      })
      if (!ineligibleReason) remaining.push(market)
      continue
    }
    consider(market, false)
    if (picked.length === HOME_FEATURED_COUNT) return decisions
  }

  // A story rejected above would still match the same pick.
  for (const market of sortBy(remaining, byImportance, 'id')) {
    consider(market, true)
    if (picked.length === HOME_FEATURED_COUNT) break
  }
  return decisions
}

export const pickFeatured = (
  candidates: readonly HomeCandidate[],
  similarity: SimilarityLookup
) =>
  featuredDecisions(candidates, similarity)
    .filter(({ reason }) => !reason)
    .map(({ market }) => market)

function takeDistinct(
  ranked: readonly HomeCandidate[],
  limit: number,
  similarity: SimilarityLookup,
  featured: readonly HomeCandidate[] = []
) {
  const picked: HomeCandidate[] = []
  for (const market of ranked) {
    if (
      matchingStory(market, featured, similarity) ||
      matchingStory(market, picked, similarity)
    )
      continue
    picked.push(market)
    if (picked.length === limit) break
  }
  return picked
}

export const isHomeMove = (change: number | null | undefined) =>
  change != null &&
  Number.isFinite(change) &&
  floatingGreaterEqual(Math.abs(change), HOME_MIN_MOVER_CHANGE)

export function pickMovers(
  candidates: readonly HomeCandidate[],
  featured: readonly HomeCandidate[],
  similarity: SimilarityLookup
) {
  const featuredIds = new Set(featured.map((c) => c.id))
  const eligible = candidates.filter(
    (c) =>
      c.tradersTotal >= HOME_MIN_TRADERS_TOTAL_MOVER &&
      isHomeMove(c.dayChange) &&
      !featuredIds.has(c.id)
  )
  return takeDistinct(
    sortBy(eligible, (c) => descending(c.dailyScore), 'id'),
    HOME_MOVERS_COUNT,
    similarity,
    featured
  )
}

export function pickTab(
  key: HomeTabKey,
  candidates: readonly HomeCandidate[],
  featured: readonly HomeCandidate[],
  movers: readonly HomeCandidate[],
  similarity: SimilarityLookup
) {
  if (key === 'perpetuals') {
    const perps = candidates.filter((c) => c.outcomeType === 'PERP')
    return takeDistinct(
      sortBy(perps, byTraders, byImportance, 'id'),
      HOME_CARDS_PER_TAB,
      similarity
    )
  }

  const excluded = new Set([...featured, ...movers].map((c) => c.id))
  const members = candidates.filter(
    (c) =>
      c.tradersTotal >= HOME_MIN_TRADERS_TOTAL_TAB &&
      (key === 'trending' ? !excluded.has(c.id) : c.tabKeys.includes(key))
  )
  const active = (c: HomeCandidate) =>
    c.tradersToday >= HOME_MIN_TRADERS_TODAY_TAB
  const ranked = sortBy(members, (c) => !active(c), byImportance, 'id')
  return takeDistinct(ranked, HOME_CARDS_PER_TAB, similarity)
}
