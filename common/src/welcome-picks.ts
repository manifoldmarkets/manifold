import type { Answer } from './answer'
import {
  BinaryContract,
  Contract,
  CPMMMultiContract,
  isMultiCpmm,
} from './contract'
import { parseSportsStart } from './sports-schedule'
import { getVersusAnswers } from './versus'
import { DAY_MS, HOUR_MS } from './util/time'
import { pickFirstBetMarkets, welcomeQuestionRank } from './welcome-flow'

type Slot = 'sports' | 'politics' | 'other'

export type WelcomePick = { slot?: Slot } & (
  | { contract: BinaryContract; answer?: never }
  | { contract: CPMMMultiContract; answer: Answer }
)

// A multi-answer ticket is a bet on exactly one named answer. Never
// substitute a new favorite for the user's selection on a price update.
export function welcomePick(
  c: Contract,
  now: number,
  minimum: number,
  answerId?: string,
  slot?: Slot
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
  if (slot === 'sports') {
    const time = welcomeGameTime(c)
    if (!time || !Number.isFinite(sportsWindow(time.at, now))) return
    // An actively traded game may have a deep book before ten people join.
    if (Number.isFinite(c.volume) && c.volume >= 1000)
      minimum = Math.min(minimum, 5)
  }
  if (c.outcomeType === 'BINARY') {
    if (!answerId && pickFirstBetMarkets([c], now, 1, minimum).length)
      return { contract: c, slot }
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
  return answer ? { contract: c, answer, slot } : undefined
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

// Guide B teaches the binary shortcut. A bad example should never win just
// because all the better questions are below the fold.
export function welcomeTipRank(c: Contract, now: number) {
  const year = new Date(now).getUTCFullYear()
  if (
    c.outcomeType !== 'BINARY' ||
    !suitableQuestion(c, year) ||
    welcomeQuestionRank(c.question, year) !== 0 ||
    /\b(?:test|testing|qa|dev|conditional|if|unless|assuming|I|my|me)\b/i.test(
      c.question
    ) ||
    !welcomePick(c, now, 1)
  )
    return
  const familiar = everyday.test(c.question) || politics.test(c.question)
  const direct = /^(?:will|can|is|does|has|are|do)\b/i.test(c.question)
  return (
    (c.uniqueBettorCount >= 10 ? 0 : 4) + (familiar ? 0 : 2) + (direct ? 0 : 1)
  )
}

// The Sports spotlight ranks by volume. Apply it within time windows so
// a season-long future can never outrank a game starting this evening.
export function sportsWindow(start: number, now: number) {
  const wait = start - now
  if (!Number.isFinite(wait) || wait <= 0 || wait > 7 * DAY_MS) return Infinity
  return wait <= DAY_MS ? 0 : wait <= 3 * DAY_MS ? 1 : 2
}

export function welcomeGameTime(c: Contract) {
  if ('sportsStartTimestamp' in c) {
    const at =
      typeof c.sportsStartTimestamp === 'string' &&
      parseSportsStart(c.sportsStartTimestamp)
    if (at) return { at, label: 'Starts' }
    return
  }
  // Community matches can have a trading deadline but no provider kickoff.
  // Restrict this fallback to named head-to-head games and label it honestly.
  if (
    c.closeTime &&
    'answers' in c &&
    Array.isArray(c.answers) &&
    getVersusAnswers(c) &&
    /\s(?:vs\.?|at|v)\s/i.test(c.question)
  )
    return { at: c.closeTime, label: 'Closes' }
  return undefined
}

type Pools = {
  sports: Contract[]
  election: Contract[]
  politics: Contract[]
  featured: Contract[]
  other: Contract[]
}

const plainQuestion = (c: Contract) =>
  c.outcomeType === 'BINARY' &&
  !!c.question &&
  c.question.length <= 84 &&
  c.question.trim().endsWith('?') &&
  !/[@#$%<>[\]{}=;|]|\b(?:I|me|my|our|you|your|Manifold|conditional|assuming|if|unless|and|or|NSFW|sex|porn|dead|die|kill|war)\b/i.test(
    c.question
  )

const politics =
  /\b(?:elected|elections?|president(?:ial)?|prime minister|senate|congress|governor|nominee|democrats?|republicans?|parliament|mayor|second term)\b/i
const everyday =
  /\b(?:moon|mars|astronauts?|starship|movies?|films?|box office|oscars?|cinema|netflix|disney|albums?|songs?|grammys?|spotify|youtube|nintendo|gta|grand theft auto|video games?|playstation|xbox|iphone)\b/i

// Return separate reserves. Removal of an expired pick must not shift a
// different category up or promote a second market from the same category.
export function welcomeSlate(
  pools: Pools,
  now: number,
  minimum: number
): WelcomePick[] {
  const year = new Date(now).getUTCFullYear()
  function shortlist(slot: Slot, list: Contract[]) {
    const picks: WelcomePick[] = []
    for (const c of list) {
      if (!suitableQuestion(c, year)) continue
      if (picks.some((p) => duplicate(p.contract, c))) continue
      const pick = welcomePick(c, now, minimum, undefined, slot)
      if (pick) picks.push(pick)
    }
    return picks
  }
  const sports = shortlist('sports', pools.sports)
  const windowFor = (p: WelcomePick) =>
    sportsWindow(welcomeGameTime(p.contract)?.at ?? NaN, now)
  sports.sort((a, b) => windowFor(a) - windowFor(b))

  const leaders = [...pools.election].sort(
    (a, b) => b.uniqueBettorCount - a.uniqueBettorCount
  )
  const alternates = pools.politics.filter(
    (c) => plainQuestion(c) && politics.test(c.question)
  )
  const political = shortlist('politics', [...leaders, ...alternates])

  // Handpicked, recognizable questions lead. The independent topic search
  // keeps the slot useful after those resolve, without resorting to site jargon.
  const simple = (c: Contract) =>
    plainQuestion(c) &&
    !politics.test(c.question) &&
    !('sportsStartTimestamp' in c)
  const everydayQuestions = pools.other.filter(
    (c) =>
      simple(c) &&
      everyday.test(c.question) &&
      /^(?:will|can|is|does|has|are|do)\b/i.test(c.question)
  )
  const other = shortlist('other', [
    ...pools.featured.filter(simple),
    ...everydayQuestions,
  ])
  return [...sports.slice(0, 6), ...political.slice(0, 6), ...other.slice(0, 6)]
}

const duplicate = (a: Contract, b: Contract) =>
  a.id === b.id || normalized(a.question) === normalized(b.question)

export function visibleWelcomePicks(
  picks: WelcomePick[],
  unavailable: readonly string[]
) {
  const shown: WelcomePick[] = []
  for (const pick of picks) {
    if (unavailable.includes(pick.contract.id)) continue
    if (
      shown.some(
        (p) =>
          (pick.slot && p.slot === pick.slot) ||
          duplicate(p.contract, pick.contract)
      )
    )
      continue
    shown.push(pick)
    if (shown.length === 3) break
  }
  return shown
}
