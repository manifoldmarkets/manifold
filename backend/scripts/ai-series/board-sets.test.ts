// node:test suite for the sets behind "AI's to-do list". From the repo root:
//   TS_NODE_PROJECT=backend/scripts/tsconfig.json TS_NODE_TRANSPILE_ONLY=1 \
//   node --no-experimental-strip-types -r ts-node/register -r tsconfig-paths/register \
//     --test backend/scripts/ai-series/board-sets.test.ts

import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  AI_BOARD_MIN_ANSWER_TRADERS,
  AI_BOARD_MIN_TRADERS,
  AI_BOARD_SET_IDS,
  AI_BOARD_SET_ITEMS,
  AI_BOARD_SET_WHEN,
  AiBoardMarket,
  aiBoardBand,
  aiBoardItems,
  aiBoardViewAt,
  readAiBoardItem,
} from 'common/ai-board'
import { aiSeriesCreatorIds } from 'common/ai-hub'
import { MAX_ANSWER_LENGTH } from 'common/answer'
import { createMarketProps } from 'common/api/market-types'
import { MAX_DESCRIPTION_LENGTH, MAX_QUESTION_LENGTH } from 'common/contract'
import { getAnswerProbsError } from 'common/new-contract'
import { richTextToString } from 'common/util/parse'
import { randomStringRegex } from 'common/util/random'
import { anythingToRichText } from 'shared/tiptap'
import { makeApi } from '../elections-2028/api'
import { reservedIdFor } from '../elections-2028/seeds'
import {
  answerTextOf,
  BOARD_CLOSE_TIME,
  BOARD_SERIES,
  BOARD_SETS,
  BoardSet,
  boardDescriptionOf,
  boardMarket,
  validateBoardSets,
} from './board-sets'
import { ENTRIES, seriesMarket } from './markets'
import {
  createAndSettle,
  existingPlan,
  extraAnswersOf,
  plainTextOf,
  setCostOf,
  SetMarket,
  setMismatches,
  setPayload,
  settleExisting,
  SiteMarket,
  validateSets,
  VISIBILITY_KEPT_MS,
  visibilityReader,
} from './set-market'

const CREATORS = aiSeriesCreatorIds('PROD')
const MARKETS = BOARD_SETS.map(boardMarket)
const [first] = MARKETS

// What the site stores and hands back for a markdown description: the create
// endpoint's own conversion (anythingToRichText), then the market API's
// (textDescription = richTextToString).
const storedText = (markdown: string) =>
  richTextToString(anythingToRichText({ markdown }))

const squash = (text: string) => text.replace(/\s+/g, '')

// The market the site would hand back for a set, right after creating it.
const siteMarket = (market: SetMarket): SiteMarket => ({
  id: market.id,
  question: market.question,
  outcomeType: 'MULTIPLE_CHOICE',
  isResolved: false,
  creatorId: CREATORS[0],
  closeTime: Date.parse(market.closeTime),
  addAnswersMode: 'ONLY_CREATOR',
  shouldAnswersSumToOne: false,
  textDescription: storedText(market.description),
  answers: market.answers.map((a) => ({
    text: a.text,
    probability: a.openingOdds / 100,
  })),
})

test('the sets are ready to create at every liquidity tier', () => {
  for (const tier of [100, 1_000, 10_000, 100_000])
    assert.deepEqual(validateBoardSets(BOARD_SETS, tier), [])
})

test('there is one set for every id the page reserves', () => {
  assert.deepEqual(
    BOARD_SETS.map((s) => s.key).sort(),
    Object.keys(AI_BOARD_SET_IDS).sort()
  )
  for (const set of BOARD_SETS) {
    const id = boardMarket(set).id
    assert.equal(id, reservedIdFor(BOARD_SERIES, set.key))
    assert.equal(id, AI_BOARD_SET_IDS[set.key])
    assert.equal(id.length, 10)
    assert.ok(randomStringRegex.test(id))
  }
  // No id is shared with the series.
  const seriesIds = ENTRIES.map((e) => seriesMarket(e).id)
  for (const market of MARKETS) assert.ok(!seriesIds.includes(market.id))
})

test('every item of the list is one answer, in the words the page looks for', () => {
  for (const set of BOARD_SETS) {
    const items = AI_BOARD_SET_ITEMS.filter((i) => i.set === set.key)
    assert.deepEqual(
      set.answers.map((a) => a.key),
      items.map((i) => i.key)
    )
    assert.deepEqual(
      boardMarket(set).answers.map((a) => a.text),
      items.map((i) => i.answer)
    )
  }
  assert.equal(
    MARKETS.reduce((n, m) => n + m.answers.length, 0),
    AI_BOARD_SET_ITEMS.length
  )
  assert.ok(AI_BOARD_SET_ITEMS.length >= 20)
})

test('every payload is one the create endpoint accepts', () => {
  for (const market of MARKETS) {
    const payload = setPayload({
      market,
      groupIds: ['yEWvvwFFIqzf8JklMewp'],
      liquidityTier: 1_000,
    })
    const parsed = createMarketProps.safeParse(payload)
    assert.ok(
      parsed.success,
      `${market.key}: ${parsed.success ? '' : parsed.error.message}`
    )
    assert.equal(payload.visibility, 'unlisted')
    assert.equal(payload.idempotencyKey, market.id)
    assert.equal(payload.shouldAnswersSumToOne, false)
    // Its creator can add a thing to the list later. Nobody else can.
    assert.equal(payload.addAnswersMode, 'ONLY_CREATOR')
    assert.equal(payload.answers.length, payload.answerProbs.length)
    assert.equal(
      getAnswerProbsError({
        answerProbs: payload.answerProbs,
        numAnswers: payload.answers.length,
        shouldAnswersSumToOne: false,
        hasOtherAnswer: false,
      }),
      undefined
    )
    // Trading stops on the last day of the deadline year.
    assert.equal(payload.closeTime, Date.parse(BOARD_CLOSE_TIME))
    assert.equal(new Date(payload.closeTime).getUTCFullYear(), 2030)
    for (const answer of payload.answers) {
      assert.ok(answer.length <= MAX_ANSWER_LENGTH, answer)
      // Short enough to read in a list of answers.
      assert.ok(answer.length <= 70, answer)
    }
    assert.ok(market.question.length <= MAX_QUESTION_LENGTH, market.key)
    assert.ok(market.question.endsWith('by the end of 2030?'), market.key)
  }
})

// A market as the API reads it for the page, made from a payload.
const pageMarket = (
  market: SetMarket,
  opts: { traders: number; answerTraders: number }
): AiBoardMarket => {
  const payload = setPayload({ market, groupIds: [], liquidityTier: 1_000 })
  return {
    id: payload.idempotencyKey,
    slug: `set-${market.key}`,
    question: payload.question,
    creatorId: CREATORS[0],
    creatorUsername: 'ManifoldAI',
    createdTime: Date.UTC(2026, 11, 10),
    closeTime: payload.closeTime,
    visibility: 'public',
    deleted: false,
    token: 'MANA',
    outcomeType: payload.outcomeType,
    mechanism: 'cpmm-multi-2',
    traders: opts.traders,
    shouldAnswersSumToOne: payload.shouldAnswersSumToOne,
    answers: payload.answers.map((text, i) => ({
      id: `answer${i}`,
      text,
      prob: payload.answerProbs[i] / 100,
      traders: opts.answerTraders,
    })),
  }
}

test('the page reads a created set as the odds each answer opened at', () => {
  const configs = aiBoardItems('PROD').filter((c) => c.answer !== undefined)
  assert.equal(configs.length, AI_BOARD_SET_ITEMS.length)
  for (const set of BOARD_SETS) {
    const market = boardMarket(set)
    const open = pageMarket(market, {
      traders: AI_BOARD_MIN_TRADERS,
      answerTraders: AI_BOARD_MIN_ANSWER_TRADERS,
    })
    // Before enough people have traded an answer, it is listed with no odds.
    const quiet = pageMarket(market, {
      traders: AI_BOARD_MIN_TRADERS,
      answerTraders: AI_BOARD_MIN_ANSWER_TRADERS - 1,
    })
    for (const answer of set.answers) {
      const config = configs.find((c) => c.key === answer.key)
      assert.ok(config, answer.key)
      assert.equal(config.marketId, market.id)
      assert.equal(config.when, AI_BOARD_SET_WHEN)
      const item = readAiBoardItem(config, open, CREATORS)
      assert.ok(item, answer.key)
      assert.equal(item.status, 'open')
      assert.equal(item.prob, answer.openingOdds / 100)
      assert.equal(item.answerText, answerTextOf(answer))
      assert.equal(item.question, set.question)
      // Winding the list back to before the market opened greys it out.
      const times = [Date.UTC(2026, 10, 1), Date.UTC(2027, 0, 1)]
      assert.equal(aiBoardBand(aiBoardViewAt(item, times, 0)), 'unasked')

      assert.equal(readAiBoardItem(config, quiet, CREATORS)?.status, 'waiting')
      // A market someone else opened under the id is not read at all.
      assert.equal(
        readAiBoardItem(config, { ...open, creatorId: 'squatter' }, CREATORS),
        undefined
      )
    }
  }
})

test('the opening odds spread the answers across the list', () => {
  const odds = BOARD_SETS.flatMap((s) => s.answers.map((a) => a.openingOdds))
  for (const p of odds) assert.ok(Number.isInteger(p) && p >= 1 && p <= 99)
  // Some likely, some toss-ups, mostly long shots: the wild ones are what
  // the sets are for.
  assert.ok(odds.some((p) => p >= 70))
  assert.ok(odds.some((p) => p >= 30 && p < 70))
  assert.ok(odds.filter((p) => p < 30).length >= 10)
})

test('each description states the shared rules and a rule for every answer', () => {
  for (const set of BOARD_SETS) {
    const description = boardDescriptionOf(set)
    assert.ok(description.length <= MAX_DESCRIPTION_LENGTH, set.key)
    assert.ok(description.includes('resolves **YES** as soon as'), set.key)
    assert.ok(
      description.includes('resolves **NO** at the start of 2031'),
      set.key
    )
    assert.ok(description.includes('after this market opened'), set.key)
    assert.ok(description.includes('manifold.markets/ai'), set.key)
    assert.ok(!description.includes('undefined'), set.key)
    for (const answer of set.answers) {
      const text = answerTextOf(answer)
      assert.ok(text.length > 0, answer.key)
      assert.ok(description.includes(`**${text}.** ${answer.rule}`), answer.key)
      assert.match(answer.rule, /^Counts when .*\.$/, answer.key)
    }
  }
  // Every medical answer but one rests on the FDA, and the set says what
  // approval means.
  const medicine = BOARD_SETS.find((s) => s.key === 'medicine')
  assert.ok(medicine?.shared?.includes('Food and Drug Administration'))
})

test('the description the site stores is the one the check expects', () => {
  for (const market of MARKETS) {
    const stored = storedText(market.description)
    // The site keeps the words and drops the markdown.
    assert.ok(stored.includes('resolves YES as soon as'), market.key)
    assert.ok(!stored.includes('**'), market.key)
    assert.ok(!stored.includes(']('), market.key)
    assert.equal(
      squash(stored),
      squash(plainTextOf(market.description)),
      market.key
    )
    // Nothing a markdown reader could have eaten is gone: every answer is
    // still there, letter for letter.
    for (const answer of market.answers)
      assert.ok(squash(stored).includes(squash(answer.text)), answer.text)
  }
})

test('a set costs its liquidity tier, or more when the tier is small', () => {
  for (const market of MARKETS) {
    assert.equal(setCostOf(market, 1_000), 1_000)
    assert.equal(setCostOf(market, 10_000), 10_000)
    assert.equal(setCostOf(market, 100), 25 * market.answers.length)
  }
})

test('the check passes the market the site hands back for a set', () => {
  for (const market of MARKETS)
    for (const fresh of [true, false])
      assert.deepEqual(
        setMismatches(market, siteMarket(market), {
          creatorIds: CREATORS,
          fresh,
        }),
        []
      )
})

test('the check names each way a set on the site can differ', () => {
  const check = (change: Partial<SiteMarket>, fresh = true) =>
    setMismatches(
      first,
      { ...siteMarket(first), ...change },
      { creatorIds: CREATORS, fresh }
    ).join(' | ')

  assert.match(check({ id: 'someOtherId' }), /id is someOtherId/)
  assert.match(check({ creatorId: 'squatter' }), /created by squatter/)
  assert.match(check({ isResolved: true }), /already resolved/)
  assert.match(check({ question: 'Something else?' }), /question is/)
  const stored = siteMarket(first).textDescription ?? ''
  assert.ok(stored.includes('for any cancer'))
  assert.match(
    check({
      textDescription: stored.replace('for any cancer', 'for melanoma'),
    }),
    /description is not the one in this list/
  )
  assert.match(check({ textDescription: undefined }), /no description/)
  assert.match(
    check({ shouldAnswersSumToOne: true }),
    /not separate yes\/no questions/
  )
  // Only the creating account may add to a set.
  assert.match(check({ addAnswersMode: 'ANYONE' }), /anyone can add answers/)
  assert.match(
    check({ addAnswersMode: 'DISABLED' }),
    /its creator cannot add answers/
  )
  assert.match(
    check({ addAnswersMode: undefined }),
    /its creator cannot add answers/
  )
  assert.match(check({ closeTime: Date.UTC(2040, 0, 1) }), /closes 2040-01-01/)

  const answers = siteMarket(first).answers ?? []
  assert.match(check({ answers: answers.slice(1) }), /answers are /)
  assert.match(check({ answers: [] }), /answers are missing/)
  assert.match(
    check({ answers: [...answers.slice(1), { ...answers[1] }] }),
    /answers are /
  )
  // A new market's prices are the odds it was opened at.
  const moved = answers.map((a, i) =>
    i === 2 ? { ...a, probability: a.probability + 0.02 } : a
  )
  assert.match(check({ answers: moved }), /opened at/)
  // Once people have traded, prices are theirs to move.
  assert.equal(check({ answers: moved }, false), '')
})

test('an answer added later is fine on a set, and never on a new market', () => {
  const grown: SiteMarket = {
    ...siteMarket(first),
    answers: [
      ...(siteMarket(first).answers ?? []),
      { text: 'Something added in 2027', probability: 0.4 },
    ],
  }
  assert.deepEqual(
    setMismatches(first, grown, { creatorIds: CREATORS, fresh: false }),
    []
  )
  // Nobody has had time to add to a market made a moment ago.
  assert.match(
    setMismatches(first, grown, { creatorIds: CREATORS, fresh: true }).join(),
    /answers are /
  )
  // An answer of the list must still be there, and once.
  const short: SiteMarket = {
    ...grown,
    answers: (grown.answers ?? []).slice(1),
  }
  assert.match(
    setMismatches(first, short, { creatorIds: CREATORS, fresh: false }).join(),
    /answers are /
  )
  // The series can't grow: an extra answer there is a mismatch either way.
  const series = seriesMarket(ENTRIES[0])
  const seriesSite: SiteMarket = {
    id: series.id,
    question: series.question,
    outcomeType: 'MULTIPLE_CHOICE',
    isResolved: false,
    creatorId: CREATORS[0],
    closeTime: Date.parse(series.closeTime),
    addAnswersMode: 'DISABLED',
    shouldAnswersSumToOne: false,
    textDescription: storedText(series.description),
    answers: [
      ...series.answers.map((a) => ({
        text: a.text,
        probability: a.openingOdds / 100,
      })),
      { text: '2060', probability: 0.5 },
    ],
  }
  for (const fresh of [true, false])
    assert.match(
      setMismatches(series, seriesSite, { creatorIds: CREATORS, fresh }).join(),
      /answers are /
    )
})

// Every way the site can answer "is this market public?", including not at
// all and in words this script has never heard of.
const VISIBILITIES = [undefined, 'unlisted', 'public', 'private', 'Public', '']
const EXTRA = 'An answer nobody listed'

// A market the site hands back for `market`, and the ways it can be wrong.
const sitesOf = (market: SetMarket, good: SiteMarket) => {
  const answers = good.answers ?? []
  const odd: SiteMarket = {
    ...good,
    answers: [...answers, { text: EXTRA, probability: 0.5 }],
  }
  const moved: SiteMarket = {
    ...good,
    answers: answers.map((a, i) =>
      i === 0 ? { ...a, probability: a.probability + 0.2 } : a
    ),
  }
  const never: SiteMarket[] = [
    { ...good, question: 'Else?' },
    { ...good, textDescription: 'Other rules.' },
    { ...good, creatorId: 'squatter' },
    { ...good, addAnswersMode: market.canGrow ? 'ANYONE' : 'ONLY_CREATOR' },
    { ...good, isResolved: true },
    { ...good, answers: answers.slice(1) },
    { ...odd, question: 'Else?' },
  ]
  return { odd, moved, never }
}

test('a run makes a market public only if it is unlisted and passes every check a new one does', () => {
  const plan = (market: SetMarket, site: SiteMarket, visibility?: string) =>
    existingPlan(market, site, { creatorIds: CREATORS, visibility })
  const fresh = (market: SetMarket, site: SiteMarket) =>
    setMismatches(market, site, { creatorIds: CREATORS, fresh: true })

  const series = seriesMarket(ENTRIES[0])
  const seriesSite: SiteMarket = {
    id: series.id,
    question: series.question,
    outcomeType: 'MULTIPLE_CHOICE',
    isResolved: false,
    creatorId: CREATORS[0],
    closeTime: Date.parse(series.closeTime),
    addAnswersMode: 'DISABLED',
    shouldAnswersSumToOne: false,
    textDescription: storedText(series.description),
    answers: series.answers.map((a) => ({
      text: a.text,
      probability: a.openingOdds / 100,
    })),
  }

  // The three sets, and one market of the series, which cannot grow.
  const cases: [SetMarket, SiteMarket][] = [
    ...MARKETS.map((m): [SetMarket, SiteMarket] => [m, siteMarket(m)]),
    [series, seriesSite],
  ]
  for (const [market, good] of cases) {
    const { odd, moved, never } = sitesOf(market, good)

    // The rule, over every market and every answer the site can give: a
    // publish is sent exactly when the site says "unlisted" and the market
    // passes the checks a just-created one gets. So whatever the run that
    // created a market refused to publish (an answer nobody listed, a price
    // that is not the opening one, anything else), no later run publishes.
    for (const site of [good, odd, moved, ...never])
      for (const visibility of VISIBILITIES) {
        const verdict = plan(market, site, visibility)
        assert.equal(
          verdict.kind === 'publish',
          visibility === 'unlisted' && fresh(market, site).length === 0
        )
        // And an unlisted market is refused in the first run's own words.
        if (visibility === 'unlisted' && verdict.kind !== 'publish')
          assert.deepEqual(verdict, {
            kind: 'stop',
            problems: fresh(market, site),
          })
      }
    assert.deepEqual(plan(market, good, 'unlisted'), { kind: 'publish' })
    assert.match(fresh(market, odd).join(), /answers are /)
    assert.match(fresh(market, moved).join(), /opened at /)
    assert.deepEqual(extraAnswersOf(market, odd), [EXTRA])
    assert.deepEqual(extraAnswersOf(market, good), [])

    // A public market is left alone: it has been traded, so its prices are
    // no longer the opening ones.
    assert.deepEqual(plan(market, good, 'public'), {
      kind: 'public',
      extra: [],
    })
    assert.deepEqual(plan(market, moved, 'public'), {
      kind: 'public',
      extra: [],
    })
    // When the site does not say, the market is left alone too, whatever its
    // prices: this was the hole. Nothing here can tell it from a market the
    // first run refused.
    for (const visibility of [undefined, 'private', 'Public', ''])
      for (const site of [good, moved])
        assert.deepEqual(plan(market, site, visibility), {
          kind: 'unknown',
          extra: [],
        })

    // A set may have grown since it opened; a series market never.
    for (const visibility of [undefined, 'public']) {
      const verdict = plan(market, odd, visibility)
      if (market.canGrow)
        assert.deepEqual(verdict, {
          kind: visibility ? 'public' : 'unknown',
          extra: [EXTRA],
        })
      else assert.equal(verdict.kind, 'stop')
    }

    // Being public excuses nothing else.
    for (const visibility of [undefined, 'public'])
      for (const site of never)
        assert.equal(plan(market, site, visibility).kind, 'stop')
  }

  // Adding an answer on the site with its rule in the description changes
  // the description, and that stops a run until the list says the same.
  const grownWithRule: SiteMarket = {
    ...sitesOf(first, siteMarket(first)).odd,
    textDescription: `${storedText(first.description)}\n\n${EXTRA}: a rule.`,
  }
  assert.deepEqual(plan(first, grownWithRule, 'public'), {
    kind: 'stop',
    problems: ['its description is not the one in this list'],
  })
})

test('settling a market that was already there reads it again and publishes at most once', async () => {
  const good = siteMarket(first)
  const { odd, moved } = sitesOf(first, good)
  const settle = async (
    now: { market: SiteMarket; visibility: string | undefined } | undefined
  ) => {
    const calls: string[] = []
    const verdict = await settleExisting(
      first,
      {
        read: async () => {
          calls.push('read')
          return now
        },
        publish: async () => {
          calls.push('publish')
        },
      },
      { creatorIds: CREATORS }
    )
    return { kind: verdict.kind, calls }
  }

  // Unlisted and right: read, then published, once.
  assert.deepEqual(await settle({ market: good, visibility: 'unlisted' }), {
    kind: 'publish',
    calls: ['read', 'publish'],
  })
  // Everything else is read and nothing is sent.
  const untouched: [SiteMarket, string | undefined, string][] = [
    [good, 'public', 'public'],
    [moved, 'public', 'public'],
    [odd, 'public', 'public'],
    [good, undefined, 'unknown'],
    [moved, undefined, 'unknown'],
    [odd, undefined, 'unknown'],
    [good, 'private', 'unknown'],
    [moved, 'unlisted', 'stop'],
    [odd, 'unlisted', 'stop'],
    [{ ...good, creatorId: 'squatter' }, 'unlisted', 'stop'],
    [{ ...good, creatorId: 'squatter' }, 'public', 'stop'],
  ]
  for (const [market, visibility, kind] of untouched)
    assert.deepEqual(await settle({ market, visibility }), {
      kind,
      calls: ['read'],
    })
  // The market was there when the run began and is gone now.
  assert.deepEqual(await settle(undefined), { kind: 'gone', calls: ['read'] })

  // A failed publish is not swallowed.
  await assert.rejects(
    settleExisting(
      first,
      {
        read: async () => ({ market: good, visibility: 'unlisted' }),
        publish: async () => {
          throw new Error('publish: response did not confirm success')
        },
      },
      { creatorIds: CREATORS }
    ),
    /did not confirm/
  )
})

type Found = { market: SiteMarket; visibility: string | undefined }

// Runs createAndSettle against a stand-in site and records what it asked of
// it. `finds` is what each look at the site finds, in order; the last repeats.
const createOn = async (
  answer: 'created' | 'unclear',
  finds: (Found | undefined)[]
) => {
  const calls: string[] = []
  let looks = 0
  const next = () => finds[Math.min(looks++, finds.length - 1)]
  const outcome = await createAndSettle(
    first,
    {
      create: async () => {
        calls.push('create')
        return answer
      },
      readMarket: async () => {
        calls.push('readMarket')
        return next()?.market
      },
      read: async () => {
        calls.push('read')
        return next()
      },
      publish: async () => {
        calls.push('publish')
      },
      wait: async (ms) => {
        calls.push(`wait ${ms}`)
      },
    },
    { creatorIds: CREATORS }
  )
  return { outcome, calls }
}

test('a create the site answered clearly is read back, checked and made public', async () => {
  const good = siteMarket(first)
  const { odd, moved } = sitesOf(first, good)
  const unlisted = (market: SiteMarket): Found => ({
    market,
    visibility: 'unlisted',
  })

  // This run made it a moment ago, unlisted: nobody is asked whether it is
  // public.
  assert.deepEqual(await createOn('created', [unlisted(good)]), {
    outcome: { kind: 'created' },
    calls: ['create', 'readMarket', 'publish'],
  })
  // A new market can take a moment to show up.
  assert.deepEqual(
    await createOn('created', [undefined, undefined, unlisted(good)]),
    {
      outcome: { kind: 'created' },
      calls: [
        'create',
        'readMarket',
        'wait 2000',
        'readMarket',
        'wait 2000',
        'readMarket',
        'publish',
      ],
    }
  )
  // What the site holds is not what the list says: left unlisted.
  for (const [site, problem] of [
    [moved, /opened at /],
    [odd, /answers are /],
  ] as const) {
    const { outcome, calls } = await createOn('created', [unlisted(site)])
    assert.equal(outcome.kind, 'mismatch')
    if (outcome.kind === 'mismatch')
      assert.match(outcome.problems.join(), problem)
    assert.deepEqual(calls, ['create', 'readMarket'])
  }
  // It never shows up: five looks, and nothing is sent.
  const lost = await createOn('created', [undefined])
  assert.deepEqual(lost.outcome, { kind: 'missing' })
  assert.equal(lost.calls.filter((c) => c === 'readMarket').length, 5)
  assert.equal(lost.calls.filter((c) => c === 'wait 2000').length, 4)
  assert.equal(lost.calls.includes('publish'), false)

  // A create the site refused is not looked for and nothing is sent.
  const calls: string[] = []
  const never = async () => {
    calls.push('asked')
    return undefined
  }
  await assert.rejects(
    createAndSettle(
      first,
      {
        create: async () => {
          throw new Error('POST v0/market: HTTP 400 already exists')
        },
        readMarket: never,
        read: never,
        publish: async () => {
          calls.push('publish')
        },
        wait: async () => undefined,
      },
      { creatorIds: CREATORS }
    ),
    /already exists/
  )
  assert.deepEqual(calls, [])
})

test('a create with no clear answer is settled as a market that was already there', async () => {
  const good = siteMarket(first)
  const { odd, moved } = sitesOf(first, good)

  // Another run created this market and made it public while this run's
  // create went unanswered. It is public: nothing is sent.
  assert.deepEqual(
    await createOn('unclear', [{ market: good, visibility: 'public' }]),
    {
      outcome: { kind: 'unclear', settled: { kind: 'public', extra: [] } },
      calls: ['create', 'read'],
    }
  )
  // The create did happen and the answer was lost: unlisted and right.
  assert.deepEqual(
    await createOn('unclear', [{ market: good, visibility: 'unlisted' }]),
    {
      outcome: { kind: 'unclear', settled: { kind: 'publish' } },
      calls: ['create', 'read', 'publish'],
    }
  )
  // The site does not say whether it is public: left as it is.
  assert.deepEqual(
    await createOn('unclear', [{ market: good, visibility: undefined }]),
    {
      outcome: { kind: 'unclear', settled: { kind: 'unknown', extra: [] } },
      calls: ['create', 'read'],
    }
  )
  // Unlisted and wrong: stopped, in the words of the check.
  const wrong = await createOn('unclear', [
    { market: moved, visibility: 'unlisted' },
  ])
  assert.equal(wrong.outcome.kind, 'unclear')
  if (wrong.outcome.kind === 'unclear')
    assert.equal(wrong.outcome.settled.kind, 'stop')
  assert.deepEqual(wrong.calls, ['create', 'read'])
  // It shows up on the second look, or never.
  assert.deepEqual(
    (
      await createOn('unclear', [
        undefined,
        { market: good, visibility: 'unlisted' },
      ])
    ).calls,
    ['create', 'read', 'wait 2000', 'read', 'publish']
  )
  const lost = await createOn('unclear', [undefined])
  assert.deepEqual(lost.outcome, { kind: 'missing' })
  assert.equal(lost.calls.filter((c) => c === 'read').length, 5)
  assert.equal(lost.calls.includes('publish'), false)

  // The rule over every case: after a clear create a publish is sent exactly
  // when the market passes every check; after an unclear one, exactly when
  // the site also says it is unlisted. Never more than one.
  for (const answer of ['created', 'unclear'] as const)
    for (const market of [good, odd, moved])
      for (const visibility of VISIBILITIES) {
        const { calls } = await createOn(answer, [{ market, visibility }])
        const passes =
          setMismatches(first, market, { creatorIds: CREATORS, fresh: true })
            .length === 0
        assert.equal(
          calls.filter((c) => c === 'publish').length,
          passes && (answer === 'created' || visibility === 'unlisted') ? 1 : 0
        )
        // Only an unclear create asks whether the market is public.
        assert.equal(calls.includes('read'), answer === 'unclear')
      }
})

test('the answer to "is it public?" is never one the site kept from before', async () => {
  // A stand-in for the site, which keeps each answer for a second.
  let clock = 0
  const state: Record<string, string> = { a: 'unlisted', b: 'unlisted' }
  const kept: Record<string, { value: string; until: number }> = {}
  const site = async (id: string) => {
    if (!kept[id] || clock >= kept[id].until)
      kept[id] = { value: state[id], until: clock + VISIBILITY_KEPT_MS }
    return kept[id].value
  }
  const waits: number[] = []
  const reader = visibilityReader({
    read: site,
    now: () => clock,
    wait: async (ms) => {
      waits.push(ms)
      clock += ms
    },
    report: () => assert.fail('no read failed'),
  })

  // The run begins and finds the market unlisted.
  assert.equal(await reader.read('a'), 'unlisted')
  assert.deepEqual(waits, [])
  // 100 ms later someone makes it public, and 100 ms after that the run comes
  // to it. Asked straight away, the site serves its kept answer again.
  clock += 100
  state.a = 'public'
  clock += 100
  assert.equal(await site('a'), 'unlisted')
  // The reader waits the second out, and hears that it is public.
  assert.equal(await reader.read('a'), 'public')
  assert.deepEqual(waits, [1300])
  assert.ok(clock >= VISIBILITY_KEPT_MS)

  // Another market is not held up by that.
  assert.equal(await reader.read('b'), 'unlisted')
  assert.deepEqual(waits, [1300])
  // A market this run has just written to: the next answer is from after,
  // even if the site was asked by someone else a moment before the write.
  clock += 5_000
  assert.equal(await site('b'), 'unlisted')
  state.b = 'public'
  reader.touched('b')
  assert.equal(await reader.read('b'), 'public')
  assert.deepEqual(waits, [1300, 1500])
  // Long after, there is nothing to wait for.
  clock += 60_000
  assert.equal(await reader.read('a'), 'public')
  assert.deepEqual(waits, [1300, 1500])
})

test('a failed read of whether a market is public says nothing and does not stop the run', async () => {
  const replies = [
    new Response('forbidden', { status: 403 }),
    new Response('gone', { status: 410 }),
    new Response('<html>not what was asked for</html>'),
    new Response(JSON.stringify({ id: 'a', visibility: 'public' })),
    // The market itself: this read is not excused.
    new Response('forbidden', { status: 403 }),
  ]
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    const reply = replies.shift()
    if (!reply) throw new Error('a request nobody expected')
    return reply
  }) as typeof fetch
  const reports: string[] = []
  let clock = 0
  try {
    const api = makeApi({
      apiBase: 'https://api.example',
      apiKey: 'secret-key',
      allowWrites: false,
      paceMs: 0,
    })
    const reader = visibilityReader({
      read: (id) => api.getVisibility(id),
      now: () => clock,
      wait: async (ms) => {
        clock += ms
      },
      report: (id, why) => reports.push(`${id}: ${why}`),
    })
    // Refused, gone, and an answer that is not JSON: each says nothing.
    assert.equal(await reader.read('a'), undefined)
    assert.equal(await reader.read('a'), undefined)
    assert.equal(await reader.read('a'), undefined)
    // And the next read works as usual.
    assert.equal(await reader.read('a'), 'public')
    // A failed read of the market still stops the run.
    await assert.rejects(api.getMarket('a'), /HTTP 403/)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(reports.length, 3)
  assert.match(reports[0], /^a: .*HTTP 403/)
  assert.match(reports[1], /^a: .*HTTP 410/)
  for (const report of reports)
    assert.equal(report.includes('secret-key'), false)
  // A market the site says nothing about is never made public.
  const good = siteMarket(first)
  assert.deepEqual(
    existingPlan(first, good, { creatorIds: CREATORS, visibility: undefined }),
    { kind: 'unknown', extra: [] }
  )
})

test('getVisibility reads whether a market is public, and says nothing when the site does not', async () => {
  const asked: { url: string; headers: Record<string, string> }[] = []
  const replies = [
    new Response(JSON.stringify({ id: 'a', visibility: 'unlisted' })),
    new Response(JSON.stringify({ id: 'a', visibility: 'public' })),
    // No such market, or no such route any more.
    new Response(JSON.stringify({ message: 'not found' }), { status: 404 }),
    // A reply that does not say.
    new Response(JSON.stringify({ id: 'a' })),
    new Response(JSON.stringify({ id: 'a', visibility: true })),
    new Response('null'),
  ]
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    asked.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
    })
    const reply = replies.shift()
    if (!reply) throw new Error('a request nobody expected')
    return reply
  }) as typeof fetch
  try {
    const api = makeApi({
      apiBase: 'https://api.example/',
      apiKey: 'secret-key',
      allowWrites: false,
      paceMs: 0,
    })
    assert.equal(await api.getVisibility('a b/c'), 'unlisted')
    assert.equal(await api.getVisibility('a'), 'public')
    assert.equal(await api.getVisibility('a'), undefined)
    assert.equal(await api.getVisibility('a'), undefined)
    assert.equal(await api.getVisibility('a'), undefined)
    assert.equal(await api.getVisibility('a'), undefined)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(asked.length, 6)
  // The route is not under v0/, and the id is escaped.
  assert.equal(
    asked[0].url,
    'https://api.example/get-contract?contractId=a%20b%2Fc'
  )
  // A public read: the key is never sent with it.
  for (const request of asked)
    assert.equal(JSON.stringify(request.headers).includes('secret-key'), false)
})

test('each rule tests what its answer says, and nothing looser', () => {
  const ruleOf = (key: string) => {
    const rule = BOARD_SETS.flatMap((s) => s.answers).find(
      (a) => a.key === key
    )?.rule
    if (!rule) throw new Error(`no rule for ${key}`)
    return rule
  }
  const answerOf = (key: string) =>
    AI_BOARD_SET_ITEMS.find((i) => i.key === key)?.answer ?? ''

  // "On the grid" means a public grid, not any buyer.
  assert.match(answerOf('fusion-grid'), /on the grid/)
  assert.match(ruleOf('fusion-grid'), /public power grid/)
  assert.match(ruleOf('fusion-grid'), /off the grid doesn't count/)
  assert.doesNotMatch(ruleOf('fusion-grid'), /paying customer/)
  // The rule says what "room temperature" is, to the hundredth of a kelvin.
  assert.match(ruleOf('room-temp-superconductor'), /0 °C \(273\.15 K\)/)
  assert.match(ruleOf('room-temp-superconductor'), /"Room temperature" here/)
  // "Mostly AI-generated" is measured, and said by someone who would know.
  assert.match(ruleOf('hundred-million-film'), /more than half of its running/)
  assert.match(ruleOf('hundred-million-film'), /director or a producer/)
  // The Alzheimer's answer names the disease the drug is for.
  assert.match(answerOf('alzheimers-early'), /^An Alzheimer's drug /)
  // "Read in full" is what survives of the roll, and one scroll is named.
  assert.match(ruleOf('herculaneum-scrolls'), /whole of what survives/)
  assert.match(ruleOf('herculaneum-scrolls'), /tenth must be read after/)
  // A whole-brain map may have the gaps its own paper reports.
  assert.match(answerOf('mouse-connectome'), /synapse-level map/)
  assert.match(ruleOf('mouse-connectome'), /Gaps and errors/)
  // A person at the controls is not the machine doing it.
  assert.match(ruleOf('robotaxi-50-metros'), /drive themselves/)
  assert.match(ruleOf('table-tennis'), /no person controlling it/)
})

test('validateBoardSets says what is wrong with the sets', () => {
  const [medicine] = BOARD_SETS
  const broken = (changed: BoardSet) =>
    validateBoardSets(
      BOARD_SETS.map((s) => (s === medicine ? changed : s)),
      1_000
    ).join(' | ')
  const editAnswer = (
    change: Partial<BoardSet['answers'][number]>
  ): BoardSet => ({
    ...medicine,
    answers: medicine.answers.map((a, i) =>
      i === 0 ? { ...a, ...change } : a
    ),
  })

  assert.match(
    broken(editAnswer({ openingOdds: 0 })),
    /whole percents from 1 to 99/
  )
  assert.match(broken(editAnswer({ openingOdds: 12.5 })), /whole percents/)
  assert.match(
    broken(editAnswer({ rule: 'The FDA approves it.' })),
    /must start "Counts when"/
  )
  // An answer the page has no item for.
  assert.match(
    broken(editAnswer({ key: 'no-such-item' })),
    /no-such-item is not an item of this set/
  )
  // An item the set has no answer for.
  assert.match(
    broken({ ...medicine, answers: medicine.answers.slice(1) }),
    /personal-cancer-vaccine is not an answer once/
  )
  // An answer borrowed from another set.
  assert.match(
    broken(editAnswer({ key: 'fusion-grid' })),
    /fusion-grid is not an item of this set/
  )
  assert.match(broken({ ...medicine, topics: [] }), /no topics/)
  assert.match(
    broken({ ...medicine, question: `${'x'.repeat(125)}?` }),
    /over 120 letters/
  )
  assert.match(
    validateBoardSets(BOARD_SETS.slice(1), 1_000).join(' | '),
    /medicine: listed 0 times/
  )
  assert.match(validateBoardSets(BOARD_SETS, 500).join(' | '), /not one of/)
  // Two markets can't share an id or a key.
  assert.match(validateSets([first, first], 1_000).join(' | '), /used 2 times/)
})
