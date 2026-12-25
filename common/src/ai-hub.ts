// The AI hub page (/ai): which AI markets are in the news right now, and what
// the date markets say about how fast AI is moving.
//
// Everything here is pure so it can be tested without a database: the API
// handler (backend/api/src/get-ai-hub.ts) gathers the numbers, these functions
// rank and summarise them, and the page (web/components/ai-hub) draws them.
import { maxBy, omit, orderBy, range, sortBy, sum, trimEnd } from 'lodash'
import type { AiHubBoard } from './ai-board'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from './antes'
import { Contract, MultiContract } from './contract'
import { ENV } from './envs/constants'
import { filterDefined } from './util/array'
import { DAY_MS, HOUR_MS } from './util/time'

// A market is on the page when it carries any of these topics.
export const AI_HUB_TOPIC_SLUGS = [
  'ai',
  'technical-ai-timelines',
  'openai',
  'anthropic',
  'ai-impacts',
  'ai-safety',
  'agi',
  'llms',
  'ai-risk',
  'ai-model-releases',
  'ai-alignment',
  'ai-benchmarks',
  'ai-regulation',
  'ai-doom',
  'claude',
]

export const AI_HUB_RULES = {
  // "Breaking": a market opened in the last week that already has a crowd.
  breakingMaxAgeMs: 7 * DAY_MS,
  breakingMinTraders: 20,
  breakingHalfLifeMs: 2 * DAY_MS,
  // "Surging": today's count against the market's own average over the seven
  // days before. The floors keep a quiet market's 1 -> 3 from reading as 3x.
  tradersMinDay: 8,
  viewsMinDay: 25,
  clicksMinDay: 6,
  surgeRatio: 2,
  maxSurgeDoublings: 4,
  // "Moving": a price move only counts when several people made it.
  moveMinTradersDay: 4,
  moveMinChange: 0.08,
  // Nothing that resolves while it is on the page.
  minCloseLeadMs: 12 * HOUR_MS,
  // Two markets are one story when their questions are this similar by the
  // stored embeddings. Measured for the Home spec (Nov 2026): the lowest clear
  // same-story pair was 0.78, the highest unrelated pair 0.60.
  sameStorySimilarity: 0.7,
  weights: {
    breaking: 3,
    traders: 2,
    views: 1,
    clicks: 1,
    move: 1.5,
    activity: 1,
    pinned: 4,
  },
}

// What the database knows about one market, for the last 24 hours ("day") and
// the seven days before that ("prior", as a per-day average).
export type AiHubSignals = {
  contractId: string
  createdTime: number
  closeTime?: number
  // Everyone who has ever traded it. This is the count the site shows on the
  // market itself, and it includes bots.
  traders: number
  // Distinct traders in the last 8 days and in the last 24 hours, with bots
  // left out. For a market under a week old, the first is everyone so far.
  tradersWeek: number
  tradersDay: number
  tradersPriorDaily: number
  // Market page views.
  viewsDay: number
  viewsPriorDaily: number
  // Opens from Browse lists and search results. Search terms aren't stored,
  // so this is the nearest thing to "people are searching for it".
  clicksDay: number
  clicksPriorDaily: number
  // Signed, as a share (0.12 = up 12 points). For a market with answers, the
  // move of the answer that moved most (moverAnswerId), which is named in
  // moverLabel when its name is worth printing.
  probChangeDay: number
  moverAnswerId?: string
  moverLabel?: string
  // A moderator's push on this market (the existing home page adjustment):
  // above zero features it, below zero keeps it off the page.
  modAdjustment: number
}

export type AiReasonKind =
  | 'pinned'
  | 'breaking'
  | 'traders'
  | 'views'
  | 'clicks'
  | 'move'

export type AiReason = {
  kind: AiReasonKind
  // One short line for the page, e.g. "47 traders today, 4x the usual".
  text: string
  // This reason's share of the score: the list is sorted by it.
  weight: number
}

export type AiHubMarket = AiHubSignals & {
  score: number
  reasons: AiReason[]
}

const finite = (n: number | null | undefined) =>
  typeof n === 'number' && Number.isFinite(n) ? n : 0

const nonNegative = (n: number | null | undefined) => Math.max(0, finite(n))

export function isAiHubEligible(signals: AiHubSignals, now: number) {
  const { closeTime, modAdjustment } = signals
  if (finite(modAdjustment) < 0) return false
  if (closeTime !== undefined && closeTime < now + AI_HUB_RULES.minCloseLeadMs)
    return false
  return true
}

// The seven days before the last 24 hours, or as much of them as a market has
// existed for: what its earlier counts are divided by to get a daily average.
// A market two days old has one earlier day, not two. Never under six hours,
// so that a first hour's handful isn't read as a day's rate times 24.
const MIN_PRIOR_DAYS = 0.25
export const aiPriorDays = (ageMs: number) =>
  Math.min(7, Math.max(MIN_PRIOR_DAYS, nonNegative(ageMs) / DAY_MS - 1))

// How many times its usual level a count is running at, in doublings, or 0
// when it's under the floor or under the ratio.
function surgeDoublings(day: number, priorDaily: number, minDay: number) {
  const d = nonNegative(day)
  if (d < minDay) return 0
  // A market with no history is measured against one a day, so a brand new
  // market with a crowd still registers.
  const ratio = d / Math.max(1, nonNegative(priorDaily))
  if (ratio < AI_HUB_RULES.surgeRatio) return 0
  return Math.min(Math.log2(ratio), AI_HUB_RULES.maxSurgeDoublings)
}

const timesText = (ratio: number) =>
  ratio >= 10 ? `${Math.round(ratio)}x` : `${Math.round(ratio * 10) / 10}x`

export function agoText(ms: number) {
  const hours = Math.floor(nonNegative(ms) / HOUR_MS)
  if (hours < 1) return 'in the last hour'
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

const pointsText = (change: number) => {
  const points = Math.round(Math.abs(change) * 100)
  return `${change > 0 ? 'up' : 'down'} ${points} ${
    points === 1 ? 'point' : 'points'
  } today`
}

// The trader count to print for a market: the site's own, which is the number
// on the market itself. (Never under the people counted this week, should the
// site's count have fallen behind.)
export const aiTraderCount = (
  market: Pick<AiHubSignals, 'traders' | 'tradersWeek'>
) => Math.max(nonNegative(market.traders), nonNegative(market.tradersWeek))

const capitalizeFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

// An answer's text can run to a paragraph; a reason is one short line.
const MAX_MOVER_LABEL = 40
const shortLabel = (text: string) =>
  text.length <= MAX_MOVER_LABEL
    ? text
    : `${text.slice(0, MAX_MOVER_LABEL - 1).trimEnd()}…`

export function scoreAiMarket(signals: AiHubSignals, now: number): AiHubMarket {
  const rules = AI_HUB_RULES
  const w = rules.weights
  const tradersWeek = nonNegative(signals.tradersWeek)
  const tradersDay = nonNegative(signals.tradersDay)
  const age = Math.max(0, now - signals.createdTime)
  const reasons: AiReason[] = []

  if (finite(signals.modAdjustment) > 0) {
    reasons.push({
      kind: 'pinned',
      text: 'Featured',
      weight: w.pinned * Math.min(1, finite(signals.modAdjustment)),
    })
  }

  // The crowd is counted without bots: a market this young has had all its
  // trades inside the week.
  if (
    age <= rules.breakingMaxAgeMs &&
    tradersWeek >= rules.breakingMinTraders
  ) {
    const crowd = 1 + Math.log2(tradersWeek / rules.breakingMinTraders)
    const decay = Math.pow(0.5, age / rules.breakingHalfLifeMs)
    reasons.push({
      kind: 'breaking',
      text: `Opened ${agoText(age)} · ${aiTraderCount(signals)} traders`,
      weight: w.breaking * crowd * decay,
    })
  }

  const traderSurge = surgeDoublings(
    tradersDay,
    signals.tradersPriorDaily,
    rules.tradersMinDay
  )
  if (traderSurge > 0) {
    const prior = nonNegative(signals.tradersPriorDaily)
    reasons.push({
      kind: 'traders',
      text:
        prior >= 1
          ? `${tradersDay} traders today, ${timesText(
              tradersDay / prior
            )} the usual`
          : `${tradersDay} traders today`,
      weight: w.traders * traderSurge,
    })
  }

  const viewSurge = surgeDoublings(
    signals.viewsDay,
    signals.viewsPriorDaily,
    rules.viewsMinDay
  )
  if (viewSurge > 0) {
    const prior = nonNegative(signals.viewsPriorDaily)
    reasons.push({
      kind: 'views',
      text:
        prior >= 1
          ? `${timesText(signals.viewsDay / prior)} the usual views today`
          : `${Math.round(signals.viewsDay)} views today`,
      weight: w.views * viewSurge,
    })
  }

  const clickSurge = surgeDoublings(
    signals.clicksDay,
    signals.clicksPriorDaily,
    rules.clicksMinDay
  )
  if (clickSurge > 0) {
    reasons.push({
      kind: 'clicks',
      text: `Opened ${Math.round(
        signals.clicksDay
      )} times from search and Browse today`,
      weight: w.clicks * clickSurge,
    })
  }

  const change = finite(signals.probChangeDay)
  if (
    tradersDay >= rules.moveMinTradersDay &&
    Math.abs(change) >= rules.moveMinChange
  ) {
    const label = signals.moverLabel?.trim()
    reasons.push({
      kind: 'move',
      text: label
        ? `“${shortLabel(label)}” ${pointsText(change)}`
        : capitalizeFirst(pointsText(change)),
      weight:
        w.move *
        Math.min(
          Math.abs(change) / rules.moveMinChange,
          rules.maxSurgeDoublings
        ),
    })
  }

  // Under the reasons, a steady pull toward whatever people are trading, so a
  // big market on an ordinary day still outranks a small one.
  const activity = w.activity * Math.log2(1 + tradersDay)
  const score = activity + sum(reasons.map((r) => r.weight))

  return {
    ...signals,
    score: Number.isFinite(score) ? score : 0,
    reasons: orderBy(reasons, (r) => r.weight, 'desc'),
  }
}

export type AiHubStory<T> = { lead: T; related: T[] }

// Walks the ranked list once. A market that is the same story as one already
// taken goes under it; anything else starts a story of its own, until the page
// is full. So one piece of news can't fill every slot.
export function pickAiStories<T extends { contractId: string }>(
  ranked: T[],
  similarity: (a: string, b: string) => number | undefined,
  opts: { maxStories: number; maxRelated: number; threshold?: number }
): AiHubStory<T>[] {
  const threshold = opts.threshold ?? AI_HUB_RULES.sameStorySimilarity
  const stories: AiHubStory<T>[] = []
  for (const market of ranked) {
    const story = stories.find(
      (s) =>
        finite(similarity(s.lead.contractId, market.contractId)) >= threshold
    )
    if (story) {
      if (story.related.length < opts.maxRelated) story.related.push(market)
    } else if (stories.length < opts.maxStories) {
      stories.push({ lead: market, related: [] })
    }
  }
  return stories
}

// Odds follow the site rule: never "0.6%" or "99.4%".
export function formatAiOdds(prob: number) {
  const p = finite(prob)
  if (p < 0.01) return '<1%'
  if (p > 0.99) return '>99%'
  return `${Math.round(p * 100)}%`
}

// ---------------------------------------------------------------------------
// Date markets: "in what year will X happen?"
// ---------------------------------------------------------------------------

// Probability that it happens in [from, to), in calendar years (2027.5 is the
// middle of 2027). The last bucket may run to Infinity: "2035 or later".
export type YearBucket = {
  from: number
  to: number
  prob: number
  // Only ever on the first bucket: an answer with no early edge of its own
  // ("Before 2030"). Its `from` is a stand-in one period back, until
  // clipYearDistribution starts it today.
  openStart?: boolean
  // The answer it was read from, when the market gave its answers' ids.
  answerId?: string
}

export type YearDistribution = {
  // Sorted by time. Only the last may be open-ended.
  buckets: YearBucket[]
  // An explicit "never" answer ("No AI bubble.").
  never: number
  // The answers that say so, when the market gave every one of them an id.
  neverAnswerIds?: string[]
}

export type YearMarketAnswer = {
  id?: string
  text: string
  prob: number
  index: number
  midpoint?: number
  isOther?: boolean
  // Set once an answer of a set has resolved on its own.
  resolution?: string
  resolutionProbability?: number
}

export type YearMarket = {
  outcomeType: Contract['outcomeType']
  shouldAnswersSumToOne?: boolean
  answers?: YearMarketAnswer[]
}

const MIN_YEAR = 2020
const MAX_YEAR = 2300
const isYear = (n: number) => n >= MIN_YEAR && n <= MAX_YEAR

// A moment as a calendar year with the part of the year gone by: the start of
// 2027 is 2027, and noon on 2 July 2027 is 2027.5.
export const toCalendarYear = (ms: number) => {
  const year = new Date(ms).getUTCFullYear()
  const start = Date.UTC(year, 0, 1)
  return year + (ms - start) / (Date.UTC(year + 1, 0, 1) - start)
}

const OPEN_ENDED = /(\+|or later|or after|and later|and beyond|onwards?)\s*$/i
const OR_EARLIER = /\b(?:or|and) (?:earlier|before|sooner)\s*$/i
const AFTER = /^(?:after|later than)\b/i
const BEFORE = /^(?:before|earlier than|prior to)\b/i
const BY = /^by\b/i
// An answer that names no year is "never" only when the whole answer is one of
// a few plain ways of saying the thing does not happen at all: "Never", "It
// won't happen", "Not going to happen". Any other wording is not read, which
// leaves the whole market out. "Not this decade" and "It won't happen this
// summer" only rule a stretch of time out, and "No idea", "Cannot predict"
// and "None of the above" say nothing about when.
const IT = '(?:(?:it|this|that) )?'
const NEVER = new RegExp(
  '^(?:' +
    [
      `${IT}(?:will )?never(?: (?:happens?|occurs?))?`,
      `${IT}(?:won'?t|will not|doesn'?t|does not|cannot|can'?t) (?:happen|occur)`,
      `(?:(?:it|this|that)(?: is|'s) )?not going to happen`,
      // The one answer of its kind on the site, in "When will the AI bubble
      // pop?". A general "No ..." rule would also read "No idea".
      'no ai bubble',
    ].join('|') +
    ')$'
)
const saysNever = (text: string) =>
  NEVER.test(
    trimEnd(
      text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' '),
      '.! '
    )
  )

// The stretch of time an answer covers. openStart marks an answer with no
// early edge of its own ("2026 or earlier", "Before 2027"): the edge given is
// one period back, and all that is known is that the time is before `to`.
type Period = { from: number; to: number; openStart?: boolean }

// The years an answer covers, read from its text. A NUMBER market's "2027-2028"
// is the year 2027; everywhere else "2027-2028" is both years.
function parseYearAnswer(
  text: string,
  exclusiveUpper: boolean
): Period | 'never' | undefined {
  const t = text.trim()
  const years = (t.match(/\b\d{4}\b/g) ?? []).map(Number).filter(isYear)
  if (years.length === 0) return saysNever(t) ? 'never' : undefined
  // Only bare years: "2027", "2027-2028", "2035+", "2030 or later",
  // "Before 2027", "After 2040". A month or a quarter in the text means the
  // answer is finer than a year: parseMonthAnswer reads those.
  const rest = t
    .replace(/\b\d{4}\b/g, '')
    .replace(OPEN_ENDED, '')
    .replace(/^(before|after|by|in|during|later than|earlier than)\b/i, '')
    .replace(/[\s\-–—.,:()]|to|or earlier|and earlier/gi, '')
  if (rest.length > 0) return undefined
  if (years.length === 1) {
    const [y] = years
    if (OPEN_ENDED.test(t)) return { from: y, to: Infinity }
    if (AFTER.test(t)) return { from: y + 1, to: Infinity }
    if (BEFORE.test(t)) return { from: y - 1, to: y, openStart: true }
    return { from: y, to: y + 1, openStart: BY.test(t) || OR_EARLIER.test(t) }
  }
  if (years.length === 2 && years[1] > years[0]) {
    return { from: years[0], to: exclusiveUpper ? years[1] : years[1] + 1 }
  }
  return undefined
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
]
// "oct", "sept" and "october" are all 9. -1 when the word is no month.
const monthIndex = (word: string) =>
  word.length < 3 ? -1 : MONTHS.findIndex((m) => m.startsWith(word))

// Calendar months on the same scale as toCalendarYear, by the days gone by:
// October 2026 runs from 2026 + 273/365 to 2026 + 304/365, and December ends
// on the whole number 2027, so that "by the end of 2026" takes all of the
// year and none of the next. Equal twelfths would not line up with "today":
// on 1 March, February (which ends at 59/365) would still seem to be running.
const monthSpan = (
  fromYear: number,
  fromMonth: number,
  toYear: number,
  toMonth: number
): Period | undefined => {
  if (!isYear(fromYear) || !isYear(toYear)) return undefined
  const from = toCalendarYear(Date.UTC(fromYear, fromMonth, 1))
  // Month 12 is January of the next year.
  const to = toCalendarYear(Date.UTC(toYear, toMonth + 1, 1))
  return to > from ? { from, to } : undefined
}

// A period finer than a year, from its words: "October 2026", "Oct. 2026",
// "Jan-Mar 2026", "Nov 2026 to Feb 2027", "Q3 2026", "2026 Q3", "Q1-Q2 2027",
// "H2 2026". Anything else (a day of the month, a season, "early 2027") is
// not read.
function parseMonthPeriod(text: string): Period | undefined {
  const tokens = text
    .toLowerCase()
    .replace(/[.,]/g, ' ')
    .replace(/\s*[-–—]\s*|\s+(?:to|through)\s+/g, ' - ')
    .trim()
    .split(/\s+/)
  // One letter per word: Month, Year, Quarter, Half, "-" for a range, and "?"
  // for a word that is none of these.
  const kinds = tokens.map((t) =>
    t === '-'
      ? '-'
      : /^20\d{2}$/.test(t)
      ? 'Y'
      : /^q[1-4]$/.test(t)
      ? 'Q'
      : /^h[12]$/.test(t)
      ? 'H'
      : monthIndex(t) >= 0
      ? 'M'
      : '?'
  )
  const year = (i: number) => Number(tokens[i])
  const month = (i: number) => monthIndex(tokens[i])
  // The first and last month of a quarter or a half.
  const part = (i: number, months: number) => {
    const n = Number(tokens[i].slice(1)) - 1
    return { first: n * months, last: n * months + months - 1 }
  }
  switch (kinds.join('')) {
    case 'MY':
      return monthSpan(year(1), month(0), year(1), month(0))
    case 'M-MY':
      return monthSpan(year(3), month(0), year(3), month(2))
    case 'MY-MY':
      return monthSpan(year(1), month(0), year(4), month(3))
    case 'QY':
      return monthSpan(year(1), part(0, 3).first, year(1), part(0, 3).last)
    case 'YQ':
      return monthSpan(year(0), part(1, 3).first, year(0), part(1, 3).last)
    case 'Q-QY':
      return monthSpan(year(3), part(0, 3).first, year(3), part(2, 3).last)
    case 'HY':
      return monthSpan(year(1), part(0, 6).first, year(1), part(0, 6).last)
    case 'YH':
      return monthSpan(year(0), part(1, 6).first, year(0), part(1, 6).last)
    default:
      return undefined
  }
}

// The same, with the words around the period: "September 2026 or earlier",
// "June 2027 or later", "Before October 2026", "After Q2 2027".
function parseMonthAnswer(text: string): Period | undefined {
  const t = text.trim()
  const period = parseMonthPeriod(
    t
      .replace(OPEN_ENDED, '')
      .replace(OR_EARLIER, '')
      .replace(
        /^(?:before|after|by|in|during|later than|earlier than|prior to)\b/i,
        ''
      )
  )
  if (!period) return undefined
  if (OPEN_ENDED.test(t)) return { from: period.from, to: Infinity }
  if (AFTER.test(t)) return { from: period.to, to: Infinity }
  if (BEFORE.test(t))
    return {
      from: period.from - (period.to - period.from),
      to: period.from,
      openStart: true,
    }
  return { ...period, openStart: BY.test(t) || OR_EARLIER.test(t) }
}

// A date market stores the middle of each answer's range. Where it does, the
// range read from the answer's words has to hold it, or the words mean
// something other than what was read.
const MIDPOINT_SLACK_YEARS = 0.05
const holdsMidpoint = (period: Period, midpoint: number | undefined) => {
  if (midpoint === undefined || !Number.isFinite(midpoint)) return true
  const mid = toCalendarYear(midpoint)
  return (
    (period.openStart || mid >= period.from - MIDPOINT_SLACK_YEARS) &&
    mid <= period.to + MIDPOINT_SLACK_YEARS
  )
}

// Reads a "when" market as a distribution over years, or undefined when it
// isn't one (a count, a price, thresholds we can't place).
export function getYearDistribution(
  market: YearMarket
): YearDistribution | undefined {
  const { outcomeType, shouldAnswersSumToOne } = market
  if (
    outcomeType !== 'NUMBER' &&
    outcomeType !== 'MULTI_NUMERIC' &&
    outcomeType !== 'DATE'
  )
    return undefined
  // Threshold-style markets ("before July 2027", each its own yes/no) don't
  // store where each threshold sits, so they are left out.
  if (shouldAnswersSumToOne === false) return undefined
  const answers = sortBy(market.answers ?? [], (a) => a.index).filter(
    (a) => !a.isOther
  )
  if (answers.length < 2) return undefined

  const isNumber = outcomeType === 'NUMBER'
  const isDate = outcomeType === 'DATE'
  let buckets: YearBucket[] = []
  let never = 0
  const neverIds: (string | undefined)[] = []
  // Every answer has to be placed on the calendar by its own words. One that
  // can't be leaves the whole market out, rather than guess at its edges.
  for (const answer of answers) {
    const period =
      parseYearAnswer(answer.text, isNumber) ??
      (isDate ? parseMonthAnswer(answer.text) : undefined)
    if (period === undefined) return undefined
    const prob = nonNegative(answer.prob)
    if (period === 'never') {
      never += prob
      neverIds.push(answer.id)
      continue
    }
    if (isDate && !holdsMidpoint(period, answer.midpoint)) return undefined
    const bucket: YearBucket = { from: period.from, to: period.to, prob }
    if (period.openStart) bucket.openStart = true
    if (answer.id !== undefined) bucket.answerId = answer.id
    buckets.push(bucket)
  }
  buckets = sortBy(buckets, (b) => b.from)
  // An answer with no early edge of its own ("Before 2030", "By 2028") covers
  // everything since the answer before it ended. The first answer has nothing
  // before it: it keeps its mark, and clipYearDistribution starts it today.
  buckets = buckets.map((b, i) => {
    if (!b.openStart || i === 0) return b
    return { ...omit(b, 'openStart'), from: buckets[i - 1].to }
  })
  // A NUMBER market can't answer past its top bucket, so that bucket also
  // holds "later than this".
  const last = buckets[buckets.length - 1]
  if (isNumber && last) last.to = Infinity

  // At least one answer has to name a time. One is enough: with two or more
  // answers, a lone dated answer sits next to "never" ("Before 2030", "Never").
  if (buckets.length === 0) return undefined
  if (!buckets.every((b) => isYear(b.from) && b.to > b.from)) return undefined
  // Buckets must not overlap, or the shares would be counted twice.
  for (let i = 1; i < buckets.length; i++) {
    if (buckets[i].from < buckets[i - 1].to - 1e-9) return undefined
  }
  const total = sum(buckets.map((b) => b.prob)) + never
  if (!(total > 0)) return undefined
  const dist: YearDistribution = {
    buckets: buckets.map((b) => ({ ...b, prob: b.prob / total })),
    never: never / total,
  }
  const knownNeverIds = filterDefined(neverIds)
  if (knownNeverIds.length > 0 && knownNeverIds.length === neverIds.length)
    dist.neverAnswerIds = knownNeverIds
  return dist
}

// A market that is still open has not had its event yet. So an answer that
// began before today ("2025-2029", read in December 2026) can only come true
// in what is left of it, and its odds are spread over that, not over years
// already gone. The same goes for a first answer with no early edge ("Before
// 2030"): it runs from today to its end. Answers wholly in the past are left
// alone: whatever odds they still carry are the market's own.
export function clipYearDistribution(
  dist: YearDistribution,
  now: number
): YearDistribution {
  const present = toCalendarYear(now)
  if (!Number.isFinite(present)) return dist
  return {
    ...dist,
    buckets: dist.buckets.map((b) => {
      if (!(b.to > present && (b.openStart || b.from < present))) return b
      return { ...omit(b, 'openStart'), from: present }
    }),
  }
}

// "2035 or later" doesn't say how much later. Past the start of an open-ended
// bucket, half of what's left is taken to arrive every this many years.
export const OPEN_ENDED_HALF_LIFE_YEARS = 8

// Share of the whole distribution that falls in [from, to).
export function yearMass(dist: YearDistribution, from: number, to: number) {
  if (!(to > from)) return 0
  let mass = 0
  for (const b of dist.buckets) {
    if (Number.isFinite(b.to)) {
      const overlap = Math.min(to, b.to) - Math.max(from, b.from)
      if (overlap > 0) mass += (b.prob * overlap) / (b.to - b.from)
    } else {
      const left = (year: number) =>
        year === Infinity
          ? 0
          : Math.pow(
              0.5,
              Math.max(0, year - b.from) / OPEN_ENDED_HALF_LIFE_YEARS
            )
      mass += b.prob * Math.max(0, left(from) - left(to))
    }
  }
  return mass
}

// Chance it has happened by the start of `year`.
export const yearCdf = (dist: YearDistribution, year: number) =>
  yearMass(dist, -Infinity, year)

// The year by which the chance reaches q, or undefined when that point lies in
// "or later" or "never": the market doesn't say when.
export function yearQuantile(dist: YearDistribution, q: number) {
  let cumulative = 0
  for (const b of dist.buckets) {
    if (cumulative + b.prob >= q && b.prob > 0) {
      if (!Number.isFinite(b.to)) return undefined
      return b.from + ((q - cumulative) / b.prob) * (b.to - b.from)
    }
    cumulative += b.prob
  }
  return undefined
}

// Where "or later" begins, when the market has such an answer.
export const openEndedFrom = (dist: YearDistribution) => {
  const last = dist.buckets[dist.buckets.length - 1]
  return last && !Number.isFinite(last.to) ? last.from : undefined
}

export type AiTimelineSummary = {
  // Undefined when the market only says "later than laterFrom".
  median?: number
  low?: number // 10% chance by then
  high?: number // 90% chance by then
  laterFrom?: number
  never: number
  // Chance it has happened by the END of each year.
  byYear: { year: number; prob: number }[]
}

export function summarizeYearMarket(
  dist: YearDistribution,
  years: number[]
): AiTimelineSummary {
  return {
    median: yearQuantile(dist, 0.5),
    low: yearQuantile(dist, 0.1),
    high: yearQuantile(dist, 0.9),
    laterFrom: openEndedFrom(dist),
    never: dist.never,
    byYear: years.map((year) => ({ year, prob: yearCdf(dist, year + 1) })),
  }
}

// ---------------------------------------------------------------------------
// "Which line are we on?"
//
// The chart everyone has in their head: AI capability against time, one line
// per growth rate. Each line reaches a given level of capability at a
// different time, so a market on WHEN a level is reached prices the lines:
// the answers nearest each line's date are that line's odds, and a bet on the
// line is a bet on those answers.
// ---------------------------------------------------------------------------

export type AiCurveKey =
  | 'factorial'
  | 'exponential'
  | 'quadratic'
  | 'nlogn'
  | 'linear'
  | 'log'
  | 'constant'

// Fastest first, as the labels read left to right on the chart.
export const AI_CURVES: {
  key: AiCurveKey
  notation: string
  caption: string
}[] = [
  { key: 'factorial', notation: 'O(n!)', caption: "I've started smoking." },
  {
    key: 'exponential',
    notation: 'O(2ⁿ)',
    caption: 'College might not be useful.',
  },
  {
    key: 'quadratic',
    notation: 'O(n²)',
    caption: 'This is gonna change the world.',
  },
  { key: 'nlogn', notation: 'O(n log n)', caption: 'We should adapt to it.' },
  { key: 'linear', notation: 'O(n)', caption: 'This is a normal technology.' },
  { key: 'log', notation: 'O(log n)', caption: 'This is just hype.' },
  { key: 'constant', notation: 'O(1)', caption: 'Nothing ever happens.' },
]

// Year 0 on the chart is the start of 2027 (the chart was posted in November
// 2026) and it runs ten years, as drawn.
export const AI_CURVE_EPOCH = 2027
export const AI_CURVE_SPAN_YEARS = 10
// The level the date markets ask about: human-level AI, the top of the chart.
export const AI_CURVE_HUMAN_LEVEL = 1
// A line that takes longer than this to reach a level never reaches it, as far
// as anyone betting today is concerned.
const NEVER_AFTER_YEARS = 100

// Lanczos approximation, for the factorial line between whole numbers.
function gamma(z: number): number {
  const g = 7
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ]
  if (z < 0.5) return Math.PI / (Math.sin(Math.PI * z) * gamma(1 - z))
  const x = z - 1
  let a = c[0]
  const t = x + g + 0.5
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i)
  return Math.sqrt(2 * Math.PI) * Math.pow(t, x + 0.5) * Math.exp(-t) * a
}

// Capability x years after the start of 2027, where 1 is human-level. The
// shapes and the years each line reaches 1 follow the original drawing:
// n! in about a year and a half, 2^n in a little over three, n^2 between five
// and six, n log n between eight and nine, n not within the decade, and the
// last two never.
export function aiCurveLevel(key: AiCurveKey, x: number): number {
  const t = Math.max(0, x)
  switch (key) {
    case 'factorial':
      // Past twelve years this overflows a double; it is far off the chart by
      // then anyway.
      return (gamma(1 + 4 * Math.min(t, 12)) - 1) / (gamma(7) - 1)
    case 'exponential':
      return (Math.pow(2, 2 * t) - 1) / (Math.pow(2, 6.6) - 1)
    case 'quadratic':
      return Math.pow(t / 5.6, 2)
    case 'nlogn':
      return (t * Math.log2(1 + t)) / (8.6 * Math.log2(9.6))
    case 'linear':
      return t / 16
    case 'log':
      return (0.34 * Math.log2(1 + t)) / Math.log2(11)
    case 'constant':
      return 0.17
  }
}

// Years after the start of 2027 at which a line first reaches `level`.
// Infinity when it never does.
export function aiCurveCrossing(key: AiCurveKey, level: number): number {
  if (aiCurveLevel(key, 0) >= level) return 0
  if (aiCurveLevel(key, NEVER_AFTER_YEARS) < level) return Infinity
  let lo = 0
  let hi = NEVER_AFTER_YEARS
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (aiCurveLevel(key, mid) >= level) hi = mid
    else lo = mid
  }
  return hi
}

export type AiCurveBand = {
  // The lines that own this stretch of time. More than one when they can't be
  // told apart at this level (those that never reach it).
  keys: AiCurveKey[]
  // Calendar years. The first band starts at -Infinity, the last ends at
  // Infinity and also takes "never".
  from: number
  to: number
}

// Cuts the time axis into one stretch per line for a market asking when
// `level` is reached: each date belongs to the line whose own date is nearest.
export function aiCurveBands(level: number): AiCurveBand[] {
  const crossings = sortBy(
    AI_CURVES.map((c) => ({ key: c.key, at: aiCurveCrossing(c.key, level) })),
    (c) => c.at
  )
  const reached = crossings.filter((c) => Number.isFinite(c.at))
  const never = crossings.filter((c) => !Number.isFinite(c.at))
  const bands: AiCurveBand[] = []
  let from = -Infinity
  reached.forEach((c, i) => {
    const next = reached[i + 1]
    let to: number
    if (next) to = AI_CURVE_EPOCH + (c.at + next.at) / 2
    else if (never.length === 0) to = Infinity
    // Past the slowest line that gets there: half again as long, and at least
    // two years, before the date belongs to the lines that never do.
    else to = AI_CURVE_EPOCH + c.at + Math.max(2, c.at / 2)
    bands.push({ keys: [c.key], from, to })
    from = to
  })
  if (never.length > 0)
    bands.push({ keys: never.map((c) => c.key), from, to: Infinity })
  return bands
}

export type AiCurveGroup = {
  // The lines these answers price, fastest first. More than one when the
  // market's answers can't tell them apart.
  keys: AiCurveKey[]
  // What a bet on these lines buys: the market's answers for their years.
  answerIds: string[]
  // The calendar years those answers cover. No `from` when they run from
  // today, no `to` when the last of them has no end ("2049 or later").
  from?: number
  to?: number
  // Also holds the market's "never" answer.
  never: boolean
}

// Cuts one "when is `level` reached?" market's answers into a group per line,
// so that a line's odds are whole answers added up and can be bought as they
// stand. Each answer goes to the line that owns most of its time. A line left
// with no answer of its own joins the line holding the answer that covers most
// of its stretch: the market can't tell those two apart.
//
// Undefined when the market can't price the lines: an answer came without its
// id, no answer reaches some line's stretch, or everything lands in one group.
export function aiCurveGroups(
  dist: YearDistribution,
  level: number,
  now: number
): AiCurveGroup[] | undefined {
  const present = toCalendarYear(now)
  if (!Number.isFinite(present)) return undefined
  // An answer whose time has passed can't come true while the market is open,
  // so no line takes it.
  const answers = clipYearDistribution(dist, now).buckets.filter(
    (b) => b.to > present
  )
  if (answers.some((a) => a.answerId === undefined)) return undefined
  if (dist.never > 0 && !dist.neverAnswerIds) return undefined
  const neverIds = dist.neverAnswerIds ?? []

  const bands = aiCurveBands(level)
  const bandIds = range(bands.length)
  const last = bands.length - 1
  // The share of one answer's own odds that falls in a band, by the same rule
  // that spreads an "or later" answer forward.
  const shareIn = (a: YearBucket, band: AiCurveBand) =>
    yearMass({ buckets: [{ ...a, prob: 1 }], never: 0 }, band.from, band.to)
  const yearsIn = (a: YearBucket, band: AiCurveBand) =>
    Math.max(0, Math.min(a.to, band.to) - Math.max(a.from, band.from))

  // The band each answer belongs to. On a tie, the earlier one.
  const home = answers.map(
    (a) => maxBy(bandIds, (i) => shareIn(a, bands[i])) ?? 0
  )
  const owned = bandIds.map((i) => answers.filter((_, j) => home[j] === i))
  // The band each band is grouped with: itself when it has an answer, or else
  // the band that owns the answer covering most of its years.
  const groupOf = bandIds.map((i) => {
    if (owned[i].length > 0 || (i === last && neverIds.length > 0)) return i
    const j = maxBy(range(answers.length), (k) => yearsIn(answers[k], bands[i]))
    return j !== undefined && yearsIn(answers[j], bands[i]) > 0
      ? home[j]
      : undefined
  })
  if (groupOf.some((g) => g === undefined)) return undefined

  const groups = bandIds.flatMap((i): AiCurveGroup[] => {
    if (groupOf[i] !== i) return []
    const dated = owned[i]
    const first = dated[0]
    const final = dated[dated.length - 1]
    const never = i === last && neverIds.length > 0
    return [
      {
        keys: bandIds.flatMap((k) => (groupOf[k] === i ? bands[k].keys : [])),
        answerIds: [
          ...filterDefined(dated.map((a) => a.answerId)),
          ...(never ? neverIds : []),
        ],
        from: first && first.from > present ? first.from : undefined,
        to: final && Number.isFinite(final.to) ? final.to : undefined,
        never,
      },
    ]
  })
  return groups.length < 2 ? undefined : groups
}

// A group's odds: its answers' own odds, added up. Nothing is rescaled, so the
// figure is the price of a bet on those answers.
export const aiCurveGroupOdds = (
  group: AiCurveGroup,
  answers: { id: string; prob: number }[]
) => {
  const ids = new Set(group.answerIds)
  return sum(
    answers.filter((a) => ids.has(a.id)).map((a) => nonNegative(a.prob))
  )
}

// The site's most-traded "what year AGI" markets, all asking when AI reaches
// human level. The first that is open and can price the lines does so: one
// market, so that a line's odds are answers anyone can buy. All of them are
// charted under "When does AGI arrive?".
const PROD_AI_AGI_MARKET_IDS = [
  // AGI When? [High Quality Turing Test]
  'Gtv5mhjKaiLD6Bkvfhcv',
  // In what specific year will we hit AGI?
  '2chAASdEUs',
  // In what year will we achieve AGI?
  'NmeTIKnTGJKJPhIN4yOL',
]

const DEV_AI_AGI_MARKET_IDS: string[] = []

export const AI_AGI_MARKET_IDS =
  ENV === 'DEV' ? DEV_AI_AGI_MARKET_IDS : PROD_AI_AGI_MARKET_IDS

// ---------------------------------------------------------------------------
// "What changes, and when?"
//
// The same idea as the lines above, turned around. Each line there is a growth
// rate someone made up; each line here is something in the world that would
// change, priced by its own market. A line is the chance the thing has
// happened by the end of each year, so its shape is the market's prices and
// nothing else: a steep one is traders saying "soon", a flat one is "nothing
// ever happens".
// ---------------------------------------------------------------------------

export type AiSeriesKey =
  | 'smoking'
  | 'encryption'
  | 'college'
  | 'economy'
  | 'jobs'
  | 'climate'
  | 'hunger'

export type AiWorldKey = 'agi' | AiSeriesKey

// The years every market in the series asks about, and the years the chart
// shows. A market of the series is a set of yes/no answers, one per year:
// "has it happened by the end of this year?". So each point on its line is
// one answer's price, and a bet on the point is a bet on that answer.
export const AI_SERIES_YEARS = [
  2027, 2028, 2029, 2030, 2032, 2035, 2040, 2045, 2050,
]

// The chart's years: those of the series that are not over yet.
export const aiWorldYears = (now: number) => {
  const thisYear = new Date(now).getUTCFullYear()
  return AI_SERIES_YEARS.filter((year) => year >= thisYear)
}

// A market is created with the id it is given, so the series' ids are fixed
// here before the markets exist and the page finds each one the day it opens.
// backend/scripts/ai-series creates them.
export const AI_SERIES_MARKET_IDS: Record<AiSeriesKey, string> = {
  smoking: 'shJSzQEGoZ',
  encryption: 'JRIix3cagj',
  college: 'UDaefSjQ4u',
  economy: 'zRjPJUVkd8',
  jobs: 'vgh4FBvNxC',
  climate: 'm8WSoDncTv',
  hunger: 'sztcBUe3kr',
}

// Those ids are public, so anyone could open a market under one first. Only a
// market opened by one of these accounts is the series' own.
export const aiSeriesCreatorIds = (env: 'PROD' | 'DEV') =>
  env === 'DEV'
    ? [DEV_HOUSE_LIQUIDITY_PROVIDER_ID]
    : [
        '8lZo8X5lewh4hnCoreI7iSc0GxK2', // ManifoldAI
        HOUSE_LIQUIDITY_PROVIDER_ID,
      ]
export const AI_SERIES_CREATOR_IDS = aiSeriesCreatorIds(ENV)

// Markets already on the site that ask something close to a line. One stands
// in until the series' own market is open and traded. A stand-in that asks
// about less than the line's name says draws under a name of its own, so the
// chart never claims more than its market does.
type AiWorldStandIn = { id: string; label?: string }
const PROD_AI_WORLD_STAND_INS: { [key in AiSeriesKey]?: AiWorldStandIn[] } = {
  // In what year will a quantum computer factor the RSA-2048 challenge number?
  encryption: [{ id: 'U05RZRLn0I' }],
  // When will the median software engineer working today be unemployable due
  // to AI?
  jobs: [{ id: 'cm1L8bWn9BjCNrxqOWXv', label: 'Software jobs dry up' }],
}
const AI_WORLD_STAND_INS: { [key in AiSeriesKey]?: AiWorldStandIn[] } =
  ENV === 'DEV' ? {} : PROD_AI_WORLD_STAND_INS

// In the order the page lists them. The chart's colours are checked in this
// order (web/components/ai-hub/ai-world-chart.tsx), so a new line goes at the
// end.
const AI_SERIES_LABELS: { key: AiSeriesKey; label: string }[] = [
  { key: 'encryption', label: 'Encryption breaks' },
  { key: 'jobs', label: 'Work dries up' },
  { key: 'economy', label: 'The economy takes off' },
  { key: 'college', label: 'College empties out' },
  { key: 'smoking', label: 'Smoking stops mattering' },
  { key: 'climate', label: 'Carbon starts falling' },
  { key: 'hunger', label: 'Hunger halves' },
]

export type AiWorldLineConfig = {
  key: AiWorldKey
  label: string
  // The markets that can draw the line, best first.
  marketIds: string[]
  // The line's name when one of those markets draws it, where that market
  // asks about less than `label` says.
  labelByMarketId?: { [marketId: string]: string }
}

export const AI_WORLD_LINES: AiWorldLineConfig[] = [
  { key: 'agi', label: 'AGI arrives', marketIds: AI_AGI_MARKET_IDS },
  ...AI_SERIES_LABELS.map(({ key, label }): AiWorldLineConfig => {
    const standIns = AI_WORLD_STAND_INS[key] ?? []
    return {
      key,
      label,
      marketIds: [AI_SERIES_MARKET_IDS[key], ...standIns.map((s) => s.id)],
      labelByMarketId: Object.fromEntries(
        standIns.flatMap((s) => (s.label ? [[s.id, s.label]] : []))
      ),
    }
  }),
]

const AI_SERIES_ID_SET = new Set(Object.values(AI_SERIES_MARKET_IDS))

// The chance something has happened by the end of each year.
export type AiYearOdds = { year: number; prob: number }[]

// What an answer says while it is open is its price. Once it has resolved it
// says what happened: yes is certain and no is ruled out. A cancelled answer
// says nothing.
const answerChance = (answer: YearMarketAnswer) => {
  const { resolution, resolutionProbability } = answer
  const prob =
    resolution === undefined
      ? answer.prob
      : resolution === 'YES'
      ? 1
      : resolution === 'NO'
      ? 0
      : resolution === 'MKT'
      ? resolutionProbability
      : undefined
  return prob !== undefined && Number.isFinite(prob)
    ? Math.max(0, Math.min(1, prob))
    : undefined
}

// A market of the series, read by its answers: the answer named for a year is
// the chance by the end of that year. Undefined unless the market is a set of
// separate yes/no answers with exactly one for every year asked for, so a
// year is never filled in from its neighbours.
export function aiSeriesOdds(
  market: YearMarket,
  years: number[]
): AiYearOdds | undefined {
  const { outcomeType, shouldAnswersSumToOne, answers = [] } = market
  if (outcomeType !== 'MULTIPLE_CHOICE' || shouldAnswersSumToOne !== false)
    return undefined
  if (years.length === 0) return undefined
  const odds = years.flatMap((year) => {
    const named = answers.filter((a) => a.text.trim() === String(year))
    const prob = named.length === 1 ? answerChance(named[0]) : undefined
    return prob === undefined ? [] : [{ year, prob }]
  })
  return odds.length === years.length ? odds : undefined
}

// Any other "what year" market, read by adding its answers up to the end of
// each year.
const yearMarketOdds = (
  market: YearMarket,
  years: number[],
  now: number
): AiYearOdds | undefined => {
  if (years.length === 0) return undefined
  const dist = getYearDistribution(market)
  return (
    dist && summarizeYearMarket(clipYearDistribution(dist, now), years).byYear
  )
}

// The odds behind a line. Which way a market is read goes by which market it
// is, never by what it looks like: a market under one of the series' ids is
// read as a set of year answers and draws nothing if it is not one, and any
// other market is read as a date market.
export const aiWorldLineOdds = (
  market: YearMarket & { id: string },
  years: number[],
  now: number
) =>
  AI_SERIES_ID_SET.has(market.id)
    ? aiSeriesOdds(market, years)
    : yearMarketOdds(market, years, now)

export type AiWorldMarket = YearMarket & {
  id: string
  creatorId: string
  traders: number
}

// Which market draws each line, and the line it draws: the first of the
// line's markets that is in `markets` (the caller passes only those that are
// open), has enough traders for its prices to mean something, and can be read
// as odds by year. A line with no such market is left off.
//
// A set of year answers is only read as "by the end of each year" when it is
// the series' own market, opened by the series' own account: any other set
// with years for answers could mean something else by them.
export function pickAiWorldLines<M extends AiWorldMarket>(
  markets: M[],
  opts: { now: number; minTraders: number }
) {
  const { now, minTraders } = opts
  const years = aiWorldYears(now)
  return AI_WORLD_LINES.flatMap((config) => {
    const { key, marketIds, labelByMarketId } = config
    const [line] = marketIds.flatMap((id) => {
      const market = markets.find((m) => m.id === id)
      if (!market || !(finite(market.traders) >= minTraders)) return []
      const own = AI_SERIES_ID_SET.has(id)
      if (own && !AI_SERIES_CREATOR_IDS.includes(market.creatorId)) return []
      const byYear = aiWorldLineOdds(market, years, now)
      const label = labelByMarketId?.[id] ?? config.label
      return byYear ? [{ key, label, market, byYear }] : []
    })
    return line ? [line] : []
  })
}

// The first year by whose end the chance is at least one half. Between two of
// the chart's years it is read off the straight line joining them, as a year
// inside one answer of a date market is. Undefined when the chance is still
// under one half at the chart's last year.
export function aiEvenOddsYear(byYear: AiYearOdds) {
  const i = byYear.findIndex((p) => finite(p.prob) >= 0.5)
  if (i < 0) return undefined
  const here = byYear[i]
  if (i === 0) return here.year
  const before = byYear[i - 1]
  const rise = finite(here.prob) - finite(before.prob)
  if (!(rise > 0)) return here.year
  const at =
    before.year +
    ((0.5 - finite(before.prob)) / rise) * (here.year - before.year)
  // 2033.2 on a scale of year ends is some way into 2034.
  return Math.min(here.year, Math.max(before.year + 1, Math.ceil(at - 1e-9)))
}

// The lines taken together: how many of them traders expect to have happened
// by the end of each year. Each line's chance is the expected count of one
// thing, so the expected count of all of them is the chances added up,
// whether or not the things depend on each other.
export function aiWorldExpectedCount(lines: { byYear: AiYearOdds }[]) {
  const [first] = lines
  if (!first) return []
  return first.byYear.map(({ year }, i) => ({
    year,
    count: sum(lines.map((l) => nonNegative(l.byYear.at(i)?.prob))),
  }))
}

// ---------------------------------------------------------------------------
// Year by year: which year a yes/no question is about
// ---------------------------------------------------------------------------

// A market that closes in the first days of January is about the year before.
const DEADLINE_GRACE_MS = 15 * DAY_MS

// "before 2030", "before the year 2030", "<2030", "before January 2030", "by
// the start of 2030", "by January 1st, 2030" and "before 1/1/2030" all mean
// the end of 2029. Each pattern is tried on the words just before the year.
const JAN_FIRST =
  '(?:jan(?:uary)?\\.?\\s+(?:1(?:st)?|first)|(?:1(?:st)?|first)\\s+(?:of\\s+)?jan(?:uary)?\\.?),?\\s+'
const BEFORE_YEAR = new RegExp(
  [
    '\\bbefore\\s+(?:the\\s+)?(?:year\\s+)?$',
    '<\\s*$',
    '\\bbefore\\s+jan(?:uary)?\\.?,?\\s+$',
    '\\b(?:before|by)\\s+(?:the\\s+)?(?:start|beginning)\\s+of\\s+(?:the\\s+year\\s+)?$',
    `\\b(?:before|by)\\s+${JAN_FIRST}$`,
    '\\b(?:before|by)\\s+0?1[-/.]0?1[-/.]$',
  ].join('|')
)
// "by 2030" and "by January 2030" can mean either end of the stretch they
// name; the close date settles it.
const BY_YEAR = /\bby\s+(?:(?:the\s+)?year\s+|jan(?:uary)?\.?,?\s+)?$/
// "2027-06-30": the year of a full date, never "before the year"...
const DATE_FOLLOWS = /^[-/.]\d/
// ...unless the date is the first of January: "before 2027-01-01".
const JAN_FIRST_FOLLOWS = /^([-/.])0?1\1(?:0?1)(?!\d)/
const BEFORE_OR_BY = /\b(?:before|by)\s+$/

// The year a question asks about, read from its own words: "by the end of
// 2028" is 2028, "before 2030" is 2029. Undefined when the question names no
// year, names more than one, or closes at some other time than the year it
// names, so that a market only sits under a year its title agrees with.
export function aiDeadlineYear(question: string, closeTime: number) {
  if (!Number.isFinite(closeTime)) return undefined
  const closeYear = new Date(closeTime - DEADLINE_GRACE_MS).getUTCFullYear()
  const found = new Set<number>()
  const namedYear = /\b20\d{2}\b/g
  let match: RegExpExecArray | null
  while ((match = namedYear.exec(question)) !== null) {
    const named = Number(match[0])
    const lead = question.slice(0, match.index).toLowerCase()
    const rest = question.slice(match.index + match[0].length)
    const year = DATE_FOLLOWS.test(rest)
      ? JAN_FIRST_FOLLOWS.test(rest) && BEFORE_OR_BY.test(lead)
        ? named - 1
        : named
      : BEFORE_YEAR.test(lead)
      ? named - 1
      : BY_YEAR.test(lead) && closeYear === named - 1
      ? named - 1
      : named
    found.add(year)
  }
  if (found.size !== 1) return undefined
  const [year] = [...found]
  return Math.abs(year - closeYear) <= 1 ? year : undefined
}

// ---------------------------------------------------------------------------
// What the endpoint returns
// ---------------------------------------------------------------------------

export type AiHubMarketLink = {
  contractId: string
  question: string
  slug: string
  creatorUsername: string
  traders: number
}

export type AiHubMilestone = AiHubMarketLink & AiTimelineSummary

// One line of "What changes, and when?", with its market (less the
// description) so the line can follow live prices and be bet on.
export type AiHubWorldLine = AiHubMarketLink & {
  key: AiWorldKey
  label: string
  byYear: AiYearOdds
  contract: MultiContract
}

export type AiHubDeadlineMarket = AiHubMarketLink & {
  prob: number
  // Change over the last week, as a share.
  probChangeWeek: number
  closeTime: number
}

export type AiHubDeadlineYear = { year: number; markets: AiHubDeadlineMarket[] }

export type AiHubData = {
  updatedTime: number
  stats: {
    // Open AI markets with a trade in the last 24 hours, and the distinct
    // people who made those trades.
    marketsTradedDay: number
    tradersDay: number
    // AI markets opened in the last 7 days.
    newMarketsWeek: number
  }
  stories: AiHubStory<AiHubMarket>[]
  movers: AiHubMarket[]
  fresh: AiHubMarket[]
  // Every market named in stories, movers and fresh, without descriptions.
  contracts: Contract[]
  // The market that prices the lines, without its description, and its
  // answers cut into a group per line.
  curve: { contract: MultiContract; groups: AiCurveGroup[] } | null
  // "What changes, and when?": one line per thing that would change, each
  // from its own market, as odds by the end of each of the chart's years.
  world: AiHubWorldLine[]
  // The "what year AGI" markets, as odds by year.
  agi: AiHubMilestone[]
  milestones: AiHubMilestone[]
  deadlines: AiHubDeadlineYear[]
  // "AI's to-do list" (common/src/ai-board.ts). null when it could not be
  // built: the rest of the page does not wait for it.
  board: AiHubBoard | null
}
