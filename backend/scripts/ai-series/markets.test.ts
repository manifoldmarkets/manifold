// node:test suite for the AI series list. From the repo root:
//   TS_NODE_PROJECT=backend/scripts/tsconfig.json TS_NODE_TRANSPILE_ONLY=1 \
//   node --no-experimental-strip-types -r ts-node/register -r tsconfig-paths/register \
//     --test backend/scripts/ai-series/markets.test.ts

import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import {
  AI_SERIES_MARKET_IDS,
  AI_SERIES_YEARS,
  AI_WORLD_LINES,
  aiSeriesCreatorIds,
  aiSeriesOdds,
  pickAiWorldLines,
} from 'common/ai-hub'
import { createMarketProps } from 'common/api/market-types'
import { MAX_QUESTION_LENGTH } from 'common/contract'
import {
  isAdminId,
  isHouseApiKeyAccountId,
  isModId,
  isSweepstakesModId,
} from 'common/envs/constants'
import { getAnswerProbsError } from 'common/new-contract'
import { richTextToString } from 'common/util/parse'
import { randomStringRegex } from 'common/util/random'
import { anythingToRichText } from 'shared/tiptap'
import { reservedIdFor } from '../elections-2028/seeds'
import {
  answersOf,
  buildPayload,
  CLOSE_TIME,
  costOf,
  descriptionOf,
  descriptionTextOf,
  ENTRIES,
  idOf,
  labelOf,
  mismatches,
  SERIES,
  SeriesEntry,
  SiteMarket,
  validateEntries,
} from './markets'

const CREATORS = aiSeriesCreatorIds('PROD')
const [first] = ENTRIES

// What the site stores and hands back for a markdown description: the create
// endpoint's own conversion (anythingToRichText), then the market API's
// (textDescription = richTextToString).
const storedText = (markdown: string) =>
  richTextToString(anythingToRichText({ markdown }))

// The market the site would hand back for an entry, right after creating it.
const siteMarket = (entry: SeriesEntry): SiteMarket => ({
  id: idOf(entry),
  question: entry.question,
  outcomeType: 'MULTIPLE_CHOICE',
  isResolved: false,
  creatorId: CREATORS[0],
  closeTime: Date.parse(CLOSE_TIME),
  addAnswersMode: 'DISABLED',
  shouldAnswersSumToOne: false,
  textDescription: storedText(descriptionOf(entry)),
  answers: answersOf().map((text, i) => ({
    text,
    probability: entry.openingOdds[i] / 100,
  })),
})

test('the list is ready to create at every liquidity tier', () => {
  for (const tier of [100, 1_000, 10_000, 100_000])
    assert.deepEqual(validateEntries(ENTRIES, tier), [])
})

test('there is one market for every line of the series, in the page’s order', () => {
  assert.deepEqual(
    ENTRIES.map((e) => e.key),
    AI_WORLD_LINES.map((l) => l.key).filter((k) => k !== 'agi')
  )
})

test('the ids the page looks for are the ids the markets are created with', () => {
  for (const entry of ENTRIES) {
    assert.equal(idOf(entry), reservedIdFor(SERIES, entry.key))
    assert.equal(idOf(entry), AI_SERIES_MARKET_IDS[entry.key])
    assert.equal(idOf(entry).length, 10)
    assert.ok(randomStringRegex.test(idOf(entry)))
  }
})

// The site refuses API keys from admin and mod accounts, apart from the house
// accounts it names (their keys work for a day). The script runs on a key, so
// an account the page reads these markets from must be one the site takes a
// key from.
test('every creating account is one the site takes an API key from', () => {
  assert.ok(CREATORS.length > 0)
  for (const id of CREATORS) {
    const staff = isAdminId(id) || isModId(id) || isSweepstakesModId(id)
    assert.ok(
      !staff || isHouseApiKeyAccountId(id),
      `${id} is an admin or mod account, so the site refuses its API key`
    )
  }
})

test('every payload is one the create endpoint accepts', () => {
  for (const entry of ENTRIES) {
    const payload = buildPayload({
      entry,
      groupIds: ['yEWvvwFFIqzf8JklMewp'],
      liquidityTier: 1_000,
    })
    const parsed = createMarketProps.safeParse(payload)
    assert.ok(
      parsed.success,
      `${entry.key}: ${parsed.success ? '' : parsed.error.message}`
    )
    assert.equal(payload.visibility, 'unlisted')
    assert.equal(payload.idempotencyKey, idOf(entry))
    assert.equal(payload.shouldAnswersSumToOne, false)
    assert.equal(payload.addAnswersMode, 'DISABLED')
    assert.deepEqual(payload.answers, AI_SERIES_YEARS.map(String))
    assert.equal(
      getAnswerProbsError({
        answerProbs: payload.answerProbs,
        numAnswers: payload.answers.length,
        shouldAnswersSumToOne: false,
        hasOtherAnswer: false,
      }),
      undefined
    )
    // Trading runs past the last year's end.
    assert.ok(payload.closeTime > Date.UTC(2050, 11, 31))
  }
})

test('the page reads a created market as the odds it was opened at', () => {
  for (const entry of ENTRIES) {
    const payload = buildPayload({ entry, groupIds: [], liquidityTier: 1_000 })
    const market = {
      id: payload.idempotencyKey,
      creatorId: CREATORS[0],
      traders: 15,
      outcomeType: payload.outcomeType,
      shouldAnswersSumToOne: payload.shouldAnswersSumToOne,
      answers: payload.answers.map((text, index) => ({
        text,
        index,
        prob: payload.answerProbs[index] / 100,
      })),
    }
    const want = AI_SERIES_YEARS.map((year, i) => ({
      year,
      prob: entry.openingOdds[i] / 100,
    }))
    assert.deepEqual(aiSeriesOdds(market, AI_SERIES_YEARS), want)
    // And as the line it is for. Read in the series' first year, when every
    // year is still on the chart.
    const lines = pickAiWorldLines([market], {
      now: Date.UTC(AI_SERIES_YEARS[0], 0, 2),
      minTraders: 15,
    })
    assert.deepEqual(
      lines.map((l) => [l.key, l.label, l.byYear]),
      [[entry.key, labelOf(entry.key), want]]
    )
  }
})

test('opening odds never fall from one year to a later one', () => {
  for (const entry of ENTRIES) {
    assert.equal(entry.openingOdds.length, AI_SERIES_YEARS.length)
    entry.openingOdds.forEach((p, i) => {
      assert.ok(Number.isInteger(p) && p >= 1 && p <= 99, `${entry.key} ${p}`)
      if (i > 0) assert.ok(p >= entry.openingOdds[i - 1], `${entry.key} ${i}`)
    })
  }
})

test('questions and descriptions read as one sentence with each answer', () => {
  for (const entry of ENTRIES) {
    assert.ok(entry.question.length <= MAX_QUESTION_LENGTH, entry.key)
    assert.ok(entry.question.endsWith('by the end of...?'), entry.key)
    const description = descriptionOf(entry)
    assert.ok(description.includes('resolves **YES** if '), entry.key)
    assert.ok(description.includes('resolves **NO** '), entry.key)
    assert.ok(description.includes(`"${labelOf(entry.key)}" line`), entry.key)
    assert.ok(!description.includes('undefined'), entry.key)
  }
})

test('the description the site stores is the one mismatches expects', () => {
  for (const entry of ENTRIES) {
    const stored = storedText(descriptionOf(entry))
    // The site keeps the words and drops the markdown.
    assert.ok(stored.includes('resolves YES if '), entry.key)
    assert.ok(!stored.includes('**'), entry.key)
    assert.ok(!stored.includes(']('), entry.key)
    assert.ok(stored.includes('manifold.markets/ai'), entry.key)
    const squash = (text: string) => text.replace(/\s+/g, '')
    assert.equal(squash(stored), squash(descriptionTextOf(entry)), entry.key)
  }
})

test('no answer can resolve before the figure it resolves on is settled', () => {
  const byKey = (key: string) => {
    const entry = ENTRIES.find((e) => e.key === key)
    assert.ok(entry, key)
    return descriptionTextOf(entry)
  }
  // GDP is estimated three times before the end of March. Both ways an answer
  // can resolve wait for that date.
  const economy = byKey('economy')
  assert.match(economy, /resolves NO at the end of March of the year after/)
  assert.match(economy, /No answer resolves YES or NO on an earlier estimate/)
  // Nothing in the rules says "straight away" beside a date to wait for.
  assert.ok(!economy.includes('straight away'))
  assert.ok(!economy.includes("once that year's figure is published"))
  // Enrollment has a preliminary count each fall. Only the final one counts.
  const college = byKey('college')
  assert.match(college, /resolves NO once that fall's final count is published/)
  assert.match(college, /A preliminary count .* doesn't resolve an answer/)
  assert.ok(!college.includes('The first figure published'))
  // Deaths are counted provisionally first. Only the final data counts.
  const smoking = byKey('smoking')
  assert.match(
    smoking,
    /resolves NO once that year's final figure is published/
  )
  assert.match(smoking, /A provisional figure doesn't resolve an answer/)
  assert.ok(!smoking.includes('The first figure published'))
})

test('validateEntries says what is wrong with a list', () => {
  const broken = (change: Partial<SeriesEntry>) =>
    validateEntries(
      ENTRIES.map((e) => (e === first ? { ...e, ...change } : e)),
      1_000
    )
  assert.match(
    broken({ openingOdds: [5, 4, 4, 6, 12, 28, 50, 64, 74] }).join(' '),
    /fall from one year/
  )
  assert.match(
    broken({ openingOdds: [1, 2, 3] }).join(' '),
    /3 opening odds for 9 years/
  )
  assert.match(
    broken({ openingOdds: [0, 2, 4, 6, 12, 28, 50, 64, 100] }).join(' '),
    /whole percents from 1 to 99/
  )
  assert.match(
    broken({ openingOdds: [1.5, 2, 4, 6, 12, 28, 50, 64, 74] }).join(' '),
    /whole percents/
  )
  assert.match(
    broken({ question: `${'x'.repeat(130)} by the end of...?` }).join(' '),
    /over 120 letters/
  )
  assert.match(
    broken({ question: 'Will RSA-2048 be factored?' }).join(' '),
    /must end/
  )
  assert.match(broken({ topics: [] }).join(' '), /no topics/)
  assert.match(validateEntries(ENTRIES, 500).join(' '), /not one of/)
  assert.match(
    validateEntries(ENTRIES.slice(1), 1_000).join(' '),
    new RegExp(`${first.key}: listed 0 times`)
  )
  assert.match(
    validateEntries([...ENTRIES, first], 1_000).join(' '),
    new RegExp(`${first.key}: listed 2 times`)
  )
})

test('a market costs its liquidity tier, or more when the tier is small', () => {
  assert.equal(costOf(1_000), 1_000)
  assert.equal(costOf(10_000), 10_000)
  // Nine answers at the smallest tier cost more than the tier.
  assert.equal(costOf(100), 225)
})

test('mismatches passes the market the site hands back for an entry', () => {
  for (const entry of ENTRIES) {
    for (const fresh of [true, false])
      assert.deepEqual(
        mismatches(entry, siteMarket(entry), { creatorIds: CREATORS, fresh }),
        []
      )
  }
})

test('a market made under earlier rules is not this one, traded or not', () => {
  // A run stops after creating a market unlisted. The rules in the list are
  // then changed. The next run must not publish the market as it is.
  const earlier = siteMarket(first)
  const edited: SeriesEntry = {
    ...first,
    happens: `${first.happens}, and confirmed by two independent groups`,
  }
  for (const fresh of [true, false]) {
    assert.deepEqual(
      mismatches(first, earlier, { creatorIds: CREATORS, fresh }),
      []
    )
    assert.match(
      mismatches(edited, earlier, { creatorIds: CREATORS, fresh }).join(' | '),
      /description is not the one in this list/
    )
    // Made again from the edited list, it matches again.
    assert.deepEqual(
      mismatches(edited, siteMarket(edited), { creatorIds: CREATORS, fresh }),
      []
    )
  }
})

test('mismatches names each way a market can differ', () => {
  const check = (change: Partial<SiteMarket>, fresh = true) =>
    mismatches(
      first,
      { ...siteMarket(first), ...change },
      {
        creatorIds: CREATORS,
        fresh,
      }
    ).join(' | ')

  assert.match(check({ id: 'someOtherId' }), /id is someOtherId/)
  assert.match(check({ creatorId: 'squatter' }), /created by squatter/)
  assert.match(check({ creatorId: undefined }), /an unknown account/)
  assert.match(check({ isResolved: true }), /already resolved/)
  assert.match(check({ question: 'Something else?' }), /question is/)
  // The rules, word for word. Spacing is the site's to choose.
  assert.match(
    check({
      textDescription: 'Resolve all years NO even if RSA-2048 is factored.',
    }),
    /description is not the one in this list/
  )
  const stored = siteMarket(first).textDescription ?? ''
  assert.match(
    check({ textDescription: stored.replace('by any method', 'by a person') }),
    /description is not/
  )
  assert.match(
    check({ textDescription: stored.replace('617-digit', '616-digit') }),
    /description is not/
  )
  assert.match(check({ textDescription: undefined }), /no description/)
  assert.match(check({ textDescription: '' }), /description is not/)
  assert.equal(
    check({ textDescription: `  ${stored.replace(/\n\n/g, '\n')}\n` }),
    ''
  )
  assert.match(check({ outcomeType: 'DATE' }), /type is DATE/)
  assert.match(
    check({ shouldAnswersSumToOne: true }),
    /not separate yes\/no questions/
  )
  assert.match(check({ addAnswersMode: 'ANYONE' }), /answers can be added/)
  assert.match(check({ closeTime: Date.UTC(2040, 0, 1) }), /closes 2040-01-01/)
  assert.match(check({ closeTime: undefined }), /closes at no set time/)

  const answers = siteMarket(first).answers ?? []
  assert.match(check({ answers: answers.slice(1) }), /answers are 2028/)
  assert.match(check({ answers: [] }), /answers are missing/)
  assert.match(
    check({ answers: [...answers.slice(1), { ...answers[1] }] }),
    /answers are/
  )
  // A new market's prices are the odds it was opened at.
  const moved = answers.map((a, i) =>
    i === 3 ? { ...a, probability: a.probability + 0.02 } : a
  )
  assert.match(check({ answers: moved }), /2030 opened at/)
  // Once people have traded, prices are theirs to move.
  assert.equal(check({ answers: moved }, false), '')
  // Rounding is not a mismatch.
  const rounded = answers.map((a) => ({
    ...a,
    probability: a.probability + 0.001,
  }))
  assert.equal(check({ answers: rounded }), '')
  assert.match(
    check({ answers: answers.map((a) => ({ ...a, probability: NaN })) }),
    /opened at NaN/
  )
})
