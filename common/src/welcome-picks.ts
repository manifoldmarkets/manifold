import type { Answer } from './answer'
import {
  BinaryContract,
  Contract,
  CPMMMultiContract,
  isMultiCpmm,
} from './contract'
import { parseSportsStart } from './sports-schedule'
import { getVersusAnswers } from './versus'
import { createRNG } from './util/random'
import { DAY_MS, HOUR_MS } from './util/time'
import { pickFirstBetMarkets, welcomeQuestionRank } from './welcome-flow'

export type WelcomePick =
  | { contract: BinaryContract; answer?: never }
  | { contract: CPMMMultiContract; answer: Answer }

// A multi-answer ticket is a bet on exactly one named answer. Never
// substitute a new favorite for the user's selection on a price update.
export function welcomePick(
  c: Contract,
  now: number,
  minimum: number,
  answerId?: string
): WelcomePick | undefined {
  if (
    !c.question?.trim() ||
    c.creatorBannedFromBetting ||
    c.resolution ||
    !Number.isFinite(now) ||
    !Number.isFinite(minimum) ||
    minimum < 0
  )
    return
  // A delayed resolution or manually extended close time can keep an
  // old game tradable long after it has finished.
  if ('sportsStartTimestamp' in c) {
    if (typeof c.sportsStartTimestamp !== 'string') return
    const start = parseSportsStart(c.sportsStartTimestamp)
    if (start === null || start < now - DAY_MS) return
  }
  if (c.outcomeType === 'BINARY') {
    if (!answerId && pickFirstBetMarkets([c], now, 1, minimum).length)
      return { contract: c }
    return
  }
  if (
    c.outcomeType !== 'MULTIPLE_CHOICE' ||
    !isMultiCpmm(c) ||
    !c.shouldAnswersSumToOne ||
    !Array.isArray(c.answers) ||
    c.answers.length < 2 ||
    c.token !== 'MANA' ||
    c.visibility !== 'public' ||
    c.isResolved ||
    c.deleted ||
    !Number.isFinite(c.uniqueBettorCount) ||
    c.uniqueBettorCount < minimum ||
    (c.closeTime !== undefined &&
      (!Number.isFinite(c.closeTime) || c.closeTime <= now + HOUR_MS))
  )
    return
  const valid = c.answers.filter(
    (a) =>
      !a.resolution &&
      !a.isOther &&
      a.contractId === c.id &&
      a.text?.trim() &&
      a.text.length <= 70 &&
      Number.isFinite(a.prob) &&
      a.prob >= 0.1 &&
      a.prob <= 0.9
  )
  // The two-team order book quotes the first answer. The rest use their
  // highest-probability named contender, with an explicit Yes/No ticket.
  const versus = getVersusAnswers(c)
  if (
    versus &&
    (valid.length !== 2 || (answerId && answerId !== versus.main.id))
  )
    return
  const answer = answerId
    ? valid.find((a) => a.id === answerId)
    : versus
    ? versus.main
    : valid.sort((a, b) => b.prob - a.prob)[0]
  return answer ? { contract: c, answer } : undefined
}

const normalized = (q: string) => q.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

function suitableQuestion(c: Contract, year: number) {
  return (
    !!c.question &&
    normalized(c.question).length >= 10 &&
    welcomeQuestionRank(c.question, year) <= 1 &&
    !/\b(?:test(?:ing)? market|market test|test conditional|qa #\d+|fixture|sandbox|nsfw)\b/i.test(
      c.question
    ) &&
    !/\b(\w+)(?:\s+\1){2,}\b/i.test(c.question) &&
    !c.groupSlugs?.some((slug) => ['nonpredictive', 'nsfw'].includes(slug))
  )
}

// Guide B points to the existing feed. Favor an active, legible example
// without reordering the feed or scrolling away from the user's position.
export function welcomeTipRank(c: Contract, now: number) {
  const year = new Date(now).getUTCFullYear()
  if (!suitableQuestion(c, year)) return 9
  if (c.outcomeType !== 'BINARY') return 7
  const rank = welcomeQuestionRank(c.question, year)
  if (!welcomePick(c, now, 1)) return 4 + rank
  return (c.uniqueBettorCount >= 10 ? 0 : 2) + rank
}

type Pools = {
  sports: Contract[]
  election: Contract[]
  ai: Contract[]
  popular: Contract[]
}

// Each feed is already ordered by its source. Keep a few spares so a
// closed question can be replaced without another network round trip.
export function welcomeSlate(
  pools: Pools,
  now: number,
  minimum: number,
  userKey: string
) {
  const year = new Date(now).getUTCFullYear()
  const shortlist = (list: Contract[]) => {
    const seen = new Set<string>()
    return list.flatMap((c) => {
      if (!suitableQuestion(c, year)) return []
      const key = normalized(c.question)
      if (seen.has(key)) return []
      const pick = welcomePick(c, now, minimum)
      if (!pick) return []
      seen.add(key)
      return [pick]
    })
  }
  const sports = shortlist(pools.sports)
  const election = shortlist(pools.election).sort(
    (a, b) => b.contract.uniqueBettorCount - a.contract.uniqueBettorCount
  )
  const ai = shortlist(pools.ai).slice(0, 5)
  const index = Math.floor(createRNG('welcome-ai:' + userKey)() * ai.length)
  const orderedAI = ai.slice(index).concat(ai.slice(0, index))
  const popular = shortlist(pools.popular)
  const picked: WelcomePick[] = []
  const add = (pick: WelcomePick) => {
    if (
      picked.some(
        (p) =>
          p.contract.id === pick.contract.id ||
          normalized(p.contract.question) === normalized(pick.contract.question)
      )
    )
      return false
    picked.push(pick)
    return true
  }
  for (const slot of [sports, election, orderedAI]) slot.some(add)
  for (const pick of [...popular, ...sports, ...election, ...orderedAI]) {
    if (picked.length >= 6) break
    add(pick)
  }
  return picked
}
