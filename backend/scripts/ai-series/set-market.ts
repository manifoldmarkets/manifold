// A "set": one market of separate yes/no answers, the shape of every market
// this folder creates. markets.ts lists the series behind "What changes, and
// when?" on /ai and board-sets.ts the sets behind "AI's to-do list". This file
// is what they share: what is sent to open a set, and how a market on the site
// is checked against the list it was made from.
//
// Nothing here touches the site: the reads and writes a step needs are passed
// in, so every decision is unit tested. create-ai-series.ts does the reading
// and writing.

import { MAX_ANSWER_LENGTH, MAX_ANSWERS } from 'common/answer'
import { MAX_DESCRIPTION_LENGTH, MAX_QUESTION_LENGTH } from 'common/contract'
import { getAnte } from 'common/economy'
import { liquidityTiers } from 'common/tier'

export const DEFAULT_LIQUIDITY_TIER = 1_000

export type SetList = 'series' | 'board'

export type SetMarket = {
  // Which part of the page it feeds: --list picks by it.
  list: SetList
  // Names the market in --only and in what the script prints.
  key: string
  // What the page calls it.
  name: string
  // Fixed before the market exists, because the page looks for it.
  id: string
  question: string
  // The rules, in markdown.
  description: string
  // The price each answer opens at is in percent: a starting guess, which
  // trading moves from there.
  answers: { text: string; openingOdds: number }[]
  // When trading stops.
  closeTime: string
  // Topic slugs.
  topics: string[]
  // Whether the creating account may add answers later.
  canGrow: boolean
}

// A description as the site hands it back: plain text, so without the
// markdown's bold marks and with a link as its words alone.
export const plainTextOf = (markdown: string) =>
  markdown.replace(/\*\*/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')

// Two texts say the same thing when only their spacing differs.
const spaceless = (text: string) => text.normalize('NFKC').replace(/\s+/g, '')

// What a set costs to open: the liquidity it starts with.
export const setCostOf = (market: SetMarket, liquidityTier: number) =>
  getAnte('MULTIPLE_CHOICE', market.answers.length, liquidityTier)

// What is wrong with a list of sets, as sentences. Empty when every one can
// be created.
export function validateSets(markets: SetMarket[], liquidityTier: number) {
  const errors: string[] = []
  if (!(liquidityTiers as readonly number[]).includes(liquidityTier))
    errors.push(
      `Liquidity tier ${liquidityTier} is not one of ${liquidityTiers.join(
        ', '
      )}.`
    )
  for (const [what, values] of [
    ['key', markets.map((m) => m.key)],
    ['id', markets.map((m) => m.id)],
  ] as const)
    for (const value of new Set(values)) {
      const count = values.filter((v) => v === value).length
      if (count !== 1) errors.push(`${what} ${value}: used ${count} times.`)
    }
  for (const market of markets) {
    const { key, question, description, answers } = market
    if (question.length > MAX_QUESTION_LENGTH)
      errors.push(
        `${key}: the question is over ${MAX_QUESTION_LENGTH} letters.`
      )
    if (!question.endsWith('?'))
      errors.push(`${key}: the question does not end with a question mark.`)
    if (description.trim().length === 0) errors.push(`${key}: no description.`)
    if (description.length > MAX_DESCRIPTION_LENGTH)
      errors.push(
        `${key}: the description is over ${MAX_DESCRIPTION_LENGTH} letters.`
      )
    if (!Number.isFinite(Date.parse(market.closeTime)))
      errors.push(`${key}: the close time is not a date.`)
    if (answers.length < 2 || answers.length > MAX_ANSWERS)
      errors.push(`${key}: ${answers.length} answers.`)
    const texts = answers.map((a) => a.text)
    for (const text of texts) {
      if (text !== text.trim() || text.length === 0)
        errors.push(`${key}: an answer is empty or has stray spaces.`)
      if (text.length > MAX_ANSWER_LENGTH)
        errors.push(
          `${key}: an answer is over ${MAX_ANSWER_LENGTH} letters: ${text}`
        )
      if (texts.filter((t) => spaceless(t) === spaceless(text)).length !== 1)
        errors.push(`${key}: the answer "${text}" is listed more than once.`)
    }
    if (
      !answers.every(
        (a) =>
          Number.isInteger(a.openingOdds) &&
          a.openingOdds >= 1 &&
          a.openingOdds <= 99
      )
    )
      errors.push(`${key}: opening odds must be whole percents from 1 to 99.`)
    if (market.topics.length === 0) errors.push(`${key}: no topics.`)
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
  addAnswersMode: 'DISABLED' | 'ONLY_CREATOR'
  shouldAnswersSumToOne: false
}

// What is sent to create a set. It is created unlisted and made public only
// after it has been read back and checked.
export function setPayload(opts: {
  market: SetMarket
  groupIds: string[]
  liquidityTier: number
}): CreatePayload {
  const { market, groupIds, liquidityTier } = opts
  return {
    question: market.question,
    descriptionMarkdown: market.description,
    closeTime: Date.parse(market.closeTime),
    groupIds,
    visibility: 'unlisted',
    liquidityTier,
    // The create endpoint makes this the market's id.
    idempotencyKey: market.id,
    outcomeType: 'MULTIPLE_CHOICE',
    answers: market.answers.map((a) => a.text),
    answerProbs: market.answers.map((a) => a.openingOdds),
    addAnswersMode: market.canGrow ? 'ONLY_CREATOR' : 'DISABLED',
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

// What about a market on the site does not match its set, as sentences. Empty
// when it is the market the list describes: the same question, the same
// rules, the same answers. `fresh` is a market nobody has touched yet: it
// still has the prices it opened at and no answer of anyone's adding.
export function setMismatches(
  market: SetMarket,
  site: SiteMarket,
  opts: { creatorIds: string[]; fresh: boolean }
) {
  const problems: string[] = []
  if (site.id !== market.id) problems.push(`id is ${site.id}`)
  if (!site.creatorId || !opts.creatorIds.includes(site.creatorId))
    problems.push(
      `created by ${
        site.creatorId ?? 'an unknown account'
      }, which the page does not read`
    )
  if (site.isResolved) problems.push('already resolved')
  if (site.question !== market.question)
    problems.push(`question is "${site.question}"`)
  // The rules people trade on. A market left unlisted by an earlier run must
  // not go public with rules the list no longer has.
  if (site.textDescription === undefined)
    problems.push('the site gave no description to compare')
  else if (
    spaceless(site.textDescription) !==
    spaceless(plainTextOf(market.description))
  )
    problems.push('its description is not the one in this list')
  if (site.outcomeType !== 'MULTIPLE_CHOICE')
    problems.push(`type is ${site.outcomeType}`)
  if (site.shouldAnswersSumToOne !== false)
    problems.push('answers are not separate yes/no questions')
  if (market.canGrow) {
    // Only the creating account may add to it.
    if (site.addAnswersMode !== 'ONLY_CREATOR')
      problems.push(
        site.addAnswersMode === 'ANYONE'
          ? 'anyone can add answers'
          : 'its creator cannot add answers'
      )
  } else if (
    site.addAnswersMode !== undefined &&
    site.addAnswersMode !== 'DISABLED'
  )
    problems.push(`answers can be added (${site.addAnswersMode})`)
  if (site.closeTime !== Date.parse(market.closeTime))
    problems.push(
      `closes ${
        site.closeTime === undefined
          ? 'at no set time'
          : new Date(site.closeTime).toISOString()
      }`
    )
  const answers = site.answers ?? []
  const wanted = market.answers
  const texts = answers.map((a) => a.text.trim())
  // Every answer of the list, once. A set that can grow may have gained
  // others since it opened; a new one has had no time to.
  const mayHaveMore = market.canGrow && !opts.fresh
  if (
    wanted.some((w) => texts.filter((t) => t === w.text).length !== 1) ||
    (texts.length !== wanted.length && !mayHaveMore)
  )
    problems.push(`answers are ${texts.join(', ') || 'missing'}`)
  else if (opts.fresh)
    for (const { text, openingOdds } of wanted) {
      const answer = answers.find((a) => a.text.trim() === text)
      const want = openingOdds / 100
      if (
        !answer ||
        !Number.isFinite(answer.probability) ||
        Math.abs(answer.probability - want) > PRICE_SLACK
      )
        problems.push(
          `${text} opened at ${answer?.probability}, not ${openingOdds}%`
        )
    }
  return problems
}

// The answers a market on the site has that its set does not name.
export function extraAnswersOf(market: SetMarket, site: SiteMarket) {
  const listed = market.answers.map((a) => a.text)
  return (site.answers ?? [])
    .map((a) => a.text.trim())
    .filter((text) => !listed.includes(text))
}

// What a run does about a market that is already under a set's id. It turns on
// what the site says the market is: 'public', 'unlisted', or nothing
// (undefined, when the read that says so gave no answer).
//
// A run makes a market public in one case only: the site says it is unlisted
// and it passes every check a just-created market does (the opening prices,
// and no answer the list does not name). So a run never makes public what an
// earlier run refused to, and never sends a publish for anything else.
//
//   stop:    it is not the market the list describes.
//   publish: unlisted, and the list's market in every respect. Make it public.
//   public:  public already, and the list's market apart from its prices,
//            which trading has moved. Nothing to do. `extra` names answers
//            its creator has added since it opened.
//   unknown: the same, but the site did not say whether it is public. Left as
//            it is.
export type ExistingPlan =
  | { kind: 'stop'; problems: string[] }
  | { kind: 'publish' }
  | { kind: 'public'; extra: string[] }
  | { kind: 'unknown'; extra: string[] }

export function existingPlan(
  market: SetMarket,
  site: SiteMarket,
  opts: { creatorIds: string[]; visibility: string | undefined }
): ExistingPlan {
  const unlisted = opts.visibility === 'unlisted'
  const problems = setMismatches(market, site, {
    creatorIds: opts.creatorIds,
    fresh: unlisted,
  })
  if (problems.length > 0) return { kind: 'stop', problems }
  if (unlisted) return { kind: 'publish' }
  const extra = extraAnswersOf(market, site)
  return opts.visibility === 'public'
    ? { kind: 'public', extra }
    : { kind: 'unknown', extra }
}

// Carries the plan out for one market. It reads the market again first, so
// the verdict is on the market as it is now and not as it was when the run
// began, and it is the only place a market that was already there is made
// public. The reads and the write are passed in so this can be tested without
// the site.
export async function settleExisting(
  market: SetMarket,
  site: {
    read: () => Promise<
      { market: SiteMarket; visibility: string | undefined } | undefined
    >
    publish: () => Promise<void>
  },
  opts: { creatorIds: string[] }
): Promise<ExistingPlan | { kind: 'gone' }> {
  const now = await site.read()
  if (!now) return { kind: 'gone' }
  const plan = existingPlan(market, now.market, {
    creatorIds: opts.creatorIds,
    visibility: now.visibility,
  })
  if (plan.kind === 'publish') await site.publish()
  return plan
}

// How often, and how far apart, a market is looked for after a create.
const READ_BACK_TRIES = 5
const READ_BACK_WAIT_MS = 2_000

// What became of a market whose id was free when the run began.
//
//   created:  the site said it created it. It was read back, passed every
//             check, and was made public.
//   mismatch: the site said it created it, but what it holds is not what the
//             list says. Left unlisted.
//   unclear:  the site gave no clear answer to the create (a timeout, a server
//             error), so this run cannot say it made the market now under the
//             id, or that it is still unlisted: another run may have created
//             and published it. `settled` is what was done about it, by the
//             rule for a market that was already there.
//   missing:  nothing is under the id.
export type CreateOutcome =
  | { kind: 'created' }
  | { kind: 'mismatch'; problems: string[] }
  | { kind: 'unclear'; settled: ExistingPlan }
  | { kind: 'missing' }

// Creates one market and makes it public if it should be. The site is passed
// in so this can be tested without it.
export async function createAndSettle(
  market: SetMarket,
  site: {
    // 'unclear' when the site gave no clear answer. A refusal throws.
    create: () => Promise<'created' | 'unclear'>
    // The market alone: after a clear create it is this run's, and unlisted.
    readMarket: () => Promise<SiteMarket | undefined>
    // The market and whether it is public, as settleExisting reads it.
    read: () => Promise<
      { market: SiteMarket; visibility: string | undefined } | undefined
    >
    publish: () => Promise<void>
    wait: (ms: number) => Promise<void>
  },
  opts: { creatorIds: string[] }
): Promise<CreateOutcome> {
  // A new market can take a moment to show up.
  const lookFor = async <T>(read: () => Promise<T | undefined>) => {
    for (let attempt = 0; attempt < READ_BACK_TRIES; attempt++) {
      if (attempt > 0) await site.wait(READ_BACK_WAIT_MS)
      const found = await read()
      if (found !== undefined) return found
    }
    return undefined
  }

  if ((await site.create()) === 'unclear') {
    const settled = await settleExisting(
      market,
      { read: () => lookFor(site.read), publish: site.publish },
      opts
    )
    return settled.kind === 'gone'
      ? { kind: 'missing' }
      : { kind: 'unclear', settled }
  }

  const created = await lookFor(site.readMarket)
  if (!created) return { kind: 'missing' }
  const problems = setMismatches(market, created, {
    creatorIds: opts.creatorIds,
    fresh: true,
  })
  if (problems.length > 0) return { kind: 'mismatch', problems }
  await site.publish()
  return { kind: 'created' }
}

// The site keeps its answer to "is this market public?" for one second, and
// a request cannot ask it not to. So an answer can be up to a second old, and
// one asked for twice inside that second is the first answer served again.
export const VISIBILITY_KEPT_MS = 1_000
const VISIBILITY_GAP_MS = VISIBILITY_KEPT_MS + 500

// Asks whether a market is public, for a run that may act on the answer.
//
//   - It waits out the second the site keeps an answer for, counted from
//     when this run last asked about the same market or was told it had
//     written to it (`touched`). So the answer it gives is never one the site
//     worked out before then.
//   - A read that fails is reported and says nothing (undefined): the market
//     is then left as it is, and the run goes on to the next one.
export function visibilityReader(deps: {
  read: (id: string) => Promise<string | undefined>
  // Milliseconds on a clock that only runs forward. Not the time of day:
  // that can be set ahead, which would cut the wait short.
  now: () => number
  wait: (ms: number) => Promise<void>
  report: (id: string, why: string) => void
}) {
  const notBefore = new Map<string, number>()
  const touched = (id: string) => {
    notBefore.set(id, deps.now() + VISIBILITY_GAP_MS)
  }
  const read = async (id: string): Promise<string | undefined> => {
    const gap = (notBefore.get(id) ?? 0) - deps.now()
    if (gap > 0) await deps.wait(gap)
    try {
      return await deps.read(id)
    } catch (error) {
      deps.report(id, error instanceof Error ? error.message : String(error))
      return undefined
    } finally {
      touched(id)
    }
  }
  return { read, touched }
}
