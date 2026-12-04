// The markets behind "What changes, and when?" on /ai: one per line of the
// chart. Each is a set of yes/no answers, one per year of AI_SERIES_YEARS:
// "has it happened by the end of this year?". The page reads an answer's
// price as the line's height at that year (common/src/ai-hub.ts), so what is
// written here is what the chart will draw.
//
// Everything in this file is pure and unit tested (markets.test.ts).
// create-ai-series.ts does the reading and writing.

import {
  AI_SERIES_MARKET_IDS,
  AI_SERIES_YEARS,
  AI_WORLD_LINES,
  AiSeriesKey,
} from 'common/ai-hub'
import { MAX_QUESTION_LENGTH } from 'common/contract'
import { getAnte } from 'common/economy'
import { liquidityTiers } from 'common/tier'

// The ids in AI_SERIES_MARKET_IDS are reservedIdFor(SERIES, key).
export const SERIES = 'ai-world-series-2026'

// Trading stops here, after the last year's figures are out.
export const CLOSE_TIME = '2051-12-31T23:59:00Z'

export const DEFAULT_LIQUIDITY_TIER = 1_000

// The first year whose figures count.
const FIRST_YEAR = 2026

export type SeriesEntry = {
  key: AiSeriesKey
  // Ends "by the end of...?": each answer finishes the sentence with a year.
  question: string
  // Finishes "An answer resolves YES if ...".
  happens: string
  // When an answer that has not happened resolves NO.
  otherwise: string
  // Finishes "Source: ...", with its own full stop.
  source: string
  // The price each answer opens at, in percent, in the order of
  // AI_SERIES_YEARS. A starting guess: trading moves it from there.
  openingOdds: number[]
  // Topic slugs.
  topics: string[]
}

const anyYear = `in any calendar year from ${FIRST_YEAR} up to and including that year`
const onceOut = "once that year's figure is published"
const firstFigure =
  "The first figure published for a year is the one that counts. Later revisions don't change an answer."

export const ENTRIES: SeriesEntry[] = [
  {
    key: 'encryption',
    question: 'Will RSA-2048 be factored by the end of...?',
    happens:
      'the factors of RSA-2048 (the 617-digit number from the RSA Factoring Challenge) have been published by the end of that year, found by any method',
    otherwise: 'at the end of that year',
    source:
      'the published factors, which anyone can check by multiplying them together.',
    openingOdds: [1, 2, 4, 6, 12, 28, 50, 64, 74],
    topics: ['ai-impacts', 'technology-default'],
  },
  {
    key: 'jobs',
    question:
      'Will US unemployment average 10% or more over a year by the end of...?',
    happens: `the US unemployment rate averaged 10% or more ${anyYear}`,
    otherwise: onceOut,
    source: `the Bureau of Labor Statistics' annual average unemployment rate (ages 16 and over). ${firstFigure}`,
    openingOdds: [1, 2, 4, 6, 10, 15, 22, 28, 33],
    topics: ['ai-impacts', 'economics-default'],
  },
  {
    key: 'economy',
    question:
      'Will the US economy grow 10% or more in a single year by the end of...?',
    happens: `US real GDP grew 10% or more over the year before ${anyYear}`,
    otherwise: `at the end of March of the year after, on that year's figure as it then stands`,
    source: `the Bureau of Economic Analysis' annual real GDP, percent change from the year before. The figure that counts for a year is the one the Bureau shows at the end of March of the year after. No answer resolves YES or NO on an earlier estimate, and later revisions don't change an answer.`,
    openingOdds: [1, 1, 2, 3, 5, 9, 15, 20, 25],
    topics: ['ai-impacts', 'economics-default'],
  },
  {
    key: 'college',
    question:
      'Will US undergraduate enrollment fall below 8 million by the end of...?',
    happens: `fewer than 8 million undergraduates were enrolled in the US in the fall term of any year from ${FIRST_YEAR} up to and including that year`,
    otherwise: "once that fall's final count is published",
    source: `the National Student Clearinghouse Research Center's final count of undergraduates for the fall term (16.2 million in fall 2025). A preliminary count published earlier in the term doesn't resolve an answer, and later revisions don't change one.`,
    openingOdds: [1, 1, 1, 1, 2, 4, 9, 14, 19],
    topics: ['ai-impacts', 'education'],
  },
  {
    key: 'smoking',
    question:
      'Will the US lung cancer death rate fall below 5 per 100,000 by the end of...?',
    happens: `the US death rate from lung cancer was below 5 per 100,000 people ${anyYear}`,
    otherwise: "once that year's final figure is published",
    source: `the age-adjusted death rate for cancer of the lung and bronchus in the CDC's final death data for the year, as the CDC or the National Cancer Institute reports it (29.5 per 100,000 in 2023). A provisional figure doesn't resolve an answer, and later revisions don't change one.`,
    openingOdds: [1, 1, 1, 1, 2, 3, 7, 12, 18],
    topics: ['ai-impacts', 'health'],
  },
  {
    key: 'climate',
    question:
      'Will CO2 in the air fall from one year to the next by the end of...?',
    happens: `the yearly average of carbon dioxide measured at Mauna Loa was lower than the year before's ${anyYear}`,
    otherwise: onceOut,
    source: `the NOAA Global Monitoring Laboratory's annual mean CO2 at Mauna Loa. ${firstFigure}`,
    openingOdds: [1, 1, 1, 1, 1, 2, 4, 7, 11],
    topics: ['ai-impacts', 'climate'],
  },
  {
    key: 'hunger',
    question: 'Will world hunger fall below 4% of people by the end of...?',
    happens: `fewer than 4% of people in the world were undernourished ${anyYear}`,
    otherwise: onceOut,
    source: `the prevalence of undernourishment in the UN's yearly report, The State of Food Security and Nutrition in the World (7.8% for 2025). ${firstFigure}`,
    openingOdds: [1, 1, 1, 1, 2, 4, 9, 15, 22],
    topics: ['ai-impacts', 'world-default'],
  },
]

export const labelOf = (key: AiSeriesKey) =>
  AI_WORLD_LINES.find((line) => line.key === key)?.label ?? key

export const idOf = (entry: SeriesEntry) => AI_SERIES_MARKET_IDS[entry.key]

export const answersOf = () => AI_SERIES_YEARS.map(String)

// The market's description, in markdown.
export function descriptionOf(entry: SeriesEntry) {
  return [
    'Each answer is a year, and each resolves on its own.',
    `An answer resolves **YES** if ${entry.happens}. Otherwise it resolves **NO** ${entry.otherwise}.`,
    'Once it has happened, the answer for that year and every later answer resolve YES. They do not wait for their own years.',
    `Source: ${entry.source}`,
    `This market draws the "${labelOf(
      entry.key
    )}" line on [manifold.markets/ai](https://manifold.markets/ai).`,
  ].join('\n\n')
}

// The description as the site hands it back: plain text, so without the
// markdown's bold marks and with a link as its words alone.
export const descriptionTextOf = (entry: SeriesEntry) =>
  descriptionOf(entry)
    .replace(/\*\*/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')

// Two texts say the same thing when only their spacing differs.
const spaceless = (text: string) => text.normalize('NFKC').replace(/\s+/g, '')

// What one market costs to open: the liquidity it starts with.
export const costOf = (liquidityTier: number) =>
  getAnte('MULTIPLE_CHOICE', AI_SERIES_YEARS.length, liquidityTier)

// What is wrong with the list, as sentences. Empty when it can be created.
export function validateEntries(entries: SeriesEntry[], liquidityTier: number) {
  const errors: string[] = []
  if (!(liquidityTiers as readonly number[]).includes(liquidityTier))
    errors.push(
      `Liquidity tier ${liquidityTier} is not one of ${liquidityTiers.join(
        ', '
      )}.`
    )
  if (
    !(Date.parse(CLOSE_TIME) > Date.UTC(Math.max(...AI_SERIES_YEARS), 11, 31))
  )
    errors.push('The close time is before the last year ends.')
  const keys = entries.map((e) => e.key)
  for (const key of Object.keys(AI_SERIES_MARKET_IDS)) {
    const count = keys.filter((k) => k === key).length
    if (count !== 1) errors.push(`${key}: listed ${count} times, not once.`)
  }
  for (const entry of entries) {
    const { key, question, openingOdds } = entry
    if (question.length > MAX_QUESTION_LENGTH)
      errors.push(
        `${key}: the question is over ${MAX_QUESTION_LENGTH} letters.`
      )
    if (!question.endsWith('by the end of...?'))
      errors.push(`${key}: the question must end "by the end of...?".`)
    if (openingOdds.length !== AI_SERIES_YEARS.length)
      errors.push(
        `${key}: ${openingOdds.length} opening odds for ${AI_SERIES_YEARS.length} years.`
      )
    if (!openingOdds.every((p) => Number.isInteger(p) && p >= 1 && p <= 99))
      errors.push(`${key}: opening odds must be whole percents from 1 to 99.`)
    // "By the end of 2030" can't be likelier than "by the end of 2035".
    if (openingOdds.some((p, i) => i > 0 && p < openingOdds[i - 1]))
      errors.push(`${key}: opening odds fall from one year to a later one.`)
    if (entry.topics.length === 0) errors.push(`${key}: no topics.`)
  }
  return errors
}

export type CreatePayload = {
  question: string
  descriptionMarkdown: string
  closeTime: number
  groupIds: string[]
  visibility: 'unlisted' | 'public'
  liquidityTier: number
  idempotencyKey: string
  outcomeType: 'MULTIPLE_CHOICE'
  answers: string[]
  answerProbs: number[]
  addAnswersMode: 'DISABLED'
  shouldAnswersSumToOne: false
}

// What is sent to create a market. It is created unlisted and made public
// only after it has been read back and checked.
export function buildPayload(opts: {
  entry: SeriesEntry
  groupIds: string[]
  liquidityTier: number
}): CreatePayload {
  const { entry, groupIds, liquidityTier } = opts
  return {
    question: entry.question,
    descriptionMarkdown: descriptionOf(entry),
    closeTime: Date.parse(CLOSE_TIME),
    groupIds,
    visibility: 'unlisted',
    liquidityTier,
    // The create endpoint makes this the market's id.
    idempotencyKey: idOf(entry),
    outcomeType: 'MULTIPLE_CHOICE',
    answers: answersOf(),
    answerProbs: entry.openingOdds,
    addAnswersMode: 'DISABLED',
    shouldAnswersSumToOne: false,
  }
}

// A market as the site's public API gives it back.
export type SiteMarket = {
  id: string
  question: string
  outcomeType: string
  isResolved: boolean
  creatorId?: string
  closeTime?: number
  addAnswersMode?: string
  shouldAnswersSumToOne?: boolean
  // The description as plain text. Only a read of one market has it.
  textDescription?: string
  answers?: { text: string; probability: number }[]
}

// How far a new market's prices may sit from the odds it was opened at, as
// a share: rounding in the pool maths, nothing more.
const PRICE_SLACK = 0.005

// What about a market on the site does not match its entry, as sentences.
// Empty when it is the market this file describes: the same question, the
// same rules, the same answers. `fresh` also checks the prices, which only a
// market nobody has traded yet still has.
export function mismatches(
  entry: SeriesEntry,
  market: SiteMarket,
  opts: { creatorIds: string[]; fresh: boolean }
) {
  const problems: string[] = []
  if (market.id !== idOf(entry)) problems.push(`id is ${market.id}`)
  if (!market.creatorId || !opts.creatorIds.includes(market.creatorId))
    problems.push(
      `created by ${
        market.creatorId ?? 'an unknown account'
      }, which the page does not read`
    )
  if (market.isResolved) problems.push('already resolved')
  if (market.question !== entry.question)
    problems.push(`question is "${market.question}"`)
  // The rules people trade on. A market left unlisted by an earlier run must
  // not go public with rules this file no longer has.
  if (market.textDescription === undefined)
    problems.push('the site gave no description to compare')
  else if (
    spaceless(market.textDescription) !== spaceless(descriptionTextOf(entry))
  )
    problems.push('its description is not the one in this list')
  if (market.outcomeType !== 'MULTIPLE_CHOICE')
    problems.push(`type is ${market.outcomeType}`)
  if (market.shouldAnswersSumToOne !== false)
    problems.push('answers are not separate yes/no questions')
  if (
    market.addAnswersMode !== undefined &&
    market.addAnswersMode !== 'DISABLED'
  )
    problems.push(`answers can be added (${market.addAnswersMode})`)
  if (market.closeTime !== Date.parse(CLOSE_TIME))
    problems.push(
      `closes ${
        market.closeTime === undefined
          ? 'at no set time'
          : new Date(market.closeTime).toISOString()
      }`
    )
  const answers = market.answers ?? []
  const wanted = answersOf()
  const texts = answers.map((a) => a.text.trim())
  if (
    texts.length !== wanted.length ||
    wanted.some((year) => texts.filter((t) => t === year).length !== 1)
  )
    problems.push(`answers are ${texts.join(', ') || 'missing'}`)
  else if (opts.fresh)
    wanted.forEach((year, i) => {
      const answer = answers.find((a) => a.text.trim() === year)
      const want = entry.openingOdds[i] / 100
      if (
        !answer ||
        !Number.isFinite(answer.probability) ||
        Math.abs(answer.probability - want) > PRICE_SLACK
      )
        problems.push(
          `${year} opened at ${answer?.probability}, not ${entry.openingOdds[i]}%`
        )
    })
  return problems
}
