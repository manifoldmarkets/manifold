import { range, sortBy, sum, uniq } from 'lodash'
import {
  AI_AGI_MARKET_IDS,
  AI_CURVES,
  AI_CURVE_EPOCH,
  AI_HUB_RULES,
  AI_SERIES_CREATOR_IDS,
  AI_SERIES_MARKET_IDS,
  AI_SERIES_YEARS,
  AI_WORLD_LINES,
  AiHubSignals,
  AiSeriesKey,
  AiWorldMarket,
  YearMarket,
  aiCurveBands,
  aiCurveCrossing,
  aiCurveGroupOdds,
  aiCurveGroups,
  aiCurveLevel,
  aiDeadlineYear,
  aiEvenOddsYear,
  aiPriorDays,
  aiSeriesOdds,
  aiWorldExpectedCount,
  aiWorldLineOdds,
  aiWorldYears,
  clipYearDistribution,
  formatAiOdds,
  getYearDistribution,
  isAiHubEligible,
  pickAiStories,
  pickAiWorldLines,
  scoreAiMarket,
  summarizeYearMarket,
  toCalendarYear,
  yearCdf,
  yearMass,
  yearQuantile,
} from './ai-hub'
import { randomStringRegex } from './util/random'
import { DAY_MS, HOUR_MS } from './util/time'

const NOW = Date.UTC(2026, 11, 4)

const signals = (overrides: Partial<AiHubSignals> = {}): AiHubSignals => ({
  contractId: 'c',
  createdTime: NOW - 200 * DAY_MS,
  traders: 50,
  tradersWeek: 0,
  tradersDay: 0,
  tradersPriorDaily: 0,
  viewsDay: 0,
  viewsPriorDaily: 0,
  clicksDay: 0,
  clicksPriorDaily: 0,
  probChangeDay: 0,
  modAdjustment: 0,
  ...overrides,
})

const kinds = (s: AiHubSignals) =>
  scoreAiMarket(s, NOW).reasons.map((r) => r.kind)

describe('scoreAiMarket', () => {
  it('calls a new market with a crowd breaking, and an old one not', () => {
    const fresh = signals({
      createdTime: NOW - 6 * HOUR_MS,
      traders: 24,
      tradersWeek: 24,
    })
    const old = signals({
      createdTime: NOW - 30 * DAY_MS,
      traders: 400,
      tradersWeek: 90,
    })
    expect(kinds(fresh)).toEqual(['breaking'])
    expect(kinds(old)).toEqual([])
    expect(scoreAiMarket(fresh, NOW).reasons[0].text).toBe(
      'Opened 6 hours ago · 24 traders'
    )
  })

  it('needs 20 traders and at most a week for breaking', () => {
    expect(
      kinds(
        signals({ createdTime: NOW - HOUR_MS, traders: 19, tradersWeek: 19 })
      )
    ).toEqual([])
    expect(
      kinds(
        signals({ createdTime: NOW - 8 * DAY_MS, traders: 90, tradersWeek: 90 })
      )
    ).toEqual([])
  })

  it('does not count bots toward the crowd', () => {
    // The site's count is 26, and 8 of those are bots.
    const padded = signals({
      createdTime: NOW - 6 * HOUR_MS,
      traders: 26,
      tradersWeek: 18,
    })
    expect(kinds(padded)).toEqual([])
    // With 22 people the market is breaking, and its line shows the count
    // the market itself shows.
    const crowd = { ...padded, tradersWeek: 22 }
    expect(scoreAiMarket(crowd, NOW).reasons[0].text).toBe(
      'Opened 6 hours ago · 26 traders'
    )
    // The size of the crowd is the people, not the people and the bots.
    const noBots = { ...crowd, traders: 22 }
    expect(scoreAiMarket(crowd, NOW).score).toBe(
      scoreAiMarket(noBots, NOW).score
    )
  })

  it('ranks a newer breaking market above an equal older one', () => {
    const today = scoreAiMarket(
      signals({ createdTime: NOW - 2 * HOUR_MS, tradersWeek: 40 }),
      NOW
    )
    const lastWeek = scoreAiMarket(
      signals({ createdTime: NOW - 6 * DAY_MS, tradersWeek: 40 }),
      NOW
    )
    expect(today.score).toBeGreaterThan(lastWeek.score)
  })

  it('reads a trader influx against the market’s own week', () => {
    const surging = signals({ tradersDay: 30, tradersPriorDaily: 6 })
    const steady = signals({ tradersDay: 30, tradersPriorDaily: 25 })
    expect(kinds(surging)).toEqual(['traders'])
    expect(scoreAiMarket(surging, NOW).reasons[0].text).toBe(
      '30 traders today, 5x the usual'
    )
    expect(kinds(steady)).toEqual([])
    expect(scoreAiMarket(surging, NOW).score).toBeGreaterThan(
      scoreAiMarket(steady, NOW).score
    )
  })

  it('averages a young market over the days it had before today', () => {
    expect(aiPriorDays(30 * DAY_MS)).toBe(7)
    expect(aiPriorDays(8 * DAY_MS)).toBe(7)
    // Two days old: one day before the last 24 hours, not two.
    expect(aiPriorDays(2 * DAY_MS)).toBe(1)
    expect(aiPriorDays(2.5 * DAY_MS)).toBe(1.5)
    // Under a day old there is nothing before today; the floor only keeps the
    // division defined.
    expect(aiPriorDays(6 * HOUR_MS)).toBe(0.25)
    expect(aiPriorDays(NaN)).toBe(0.25)

    // 20 traders yesterday and 20 today is steady, not "2x the usual".
    const age = 2 * DAY_MS
    const steady = signals({
      createdTime: NOW - age,
      tradersDay: 20,
      tradersPriorDaily: 20 / aiPriorDays(age),
    })
    expect(kinds(steady)).toEqual([])
  })

  it('ignores a ratio on tiny counts', () => {
    // 1 -> 5 traders is 5x, and still not news.
    expect(kinds(signals({ tradersDay: 5, tradersPriorDaily: 1 }))).toEqual([])
    expect(kinds(signals({ viewsDay: 12, viewsPriorDaily: 1 }))).toEqual([])
    expect(kinds(signals({ clicksDay: 3, clicksPriorDaily: 0 }))).toEqual([])
  })

  it('counts views and search/browse opens', () => {
    const s = signals({
      viewsDay: 300,
      viewsPriorDaily: 50,
      clicksDay: 14,
      clicksPriorDaily: 2,
    })
    expect(kinds(s).sort()).toEqual(['clicks', 'views'])
    const reasons = scoreAiMarket(s, NOW).reasons
    expect(reasons.map((r) => r.text)).toContain('6x the usual views today')
    expect(reasons.map((r) => r.text)).toContain(
      'Opened 14 times from search and Browse today'
    )
  })

  it('counts a price move only when several people made it', () => {
    expect(kinds(signals({ probChangeDay: 0.3, tradersDay: 1 }))).toEqual([])
    const moved = signals({ probChangeDay: -0.12, tradersDay: 6 })
    expect(kinds(moved)).toEqual(['move'])
    expect(scoreAiMarket(moved, NOW).reasons[0].text).toBe(
      'Down 12 points today'
    )
    const multi = signals({
      probChangeDay: 0.09,
      tradersDay: 6,
      moverLabel: 'Anthropic',
    })
    expect(scoreAiMarket(multi, NOW).reasons[0].text).toBe(
      '“Anthropic” up 9 points today'
    )
  })

  it('cuts a long answer name short', () => {
    const long = signals({
      probChangeDay: -0.36,
      tradersDay: 6,
      moverLabel:
        'Elliptic curve broken: a full-strength private key is recovered from its public key',
    })
    const text = scoreAiMarket(long, NOW).reasons[0].text
    expect(text).toBe(
      '“Elliptic curve broken: a full-strength…” down 36 points today'
    )
  })

  it('puts the strongest reason first', () => {
    const s = signals({
      createdTime: NOW - 3 * HOUR_MS,
      traders: 160,
      tradersWeek: 160,
      tradersDay: 160,
      probChangeDay: 0.09,
    })
    expect(kinds(s)[0]).toBe('breaking')
  })

  it('rises with more traders today, all else equal', () => {
    const scores = [0, 3, 10, 40].map(
      (tradersDay) => scoreAiMarket(signals({ tradersDay }), NOW).score
    )
    expect(scores).toEqual([...scores].sort((a, b) => a - b))
    expect(new Set(scores).size).toBe(scores.length)
  })

  it('stays finite on missing or broken numbers', () => {
    const broken = signals({
      tradersDay: NaN,
      tradersPriorDaily: Infinity,
      viewsDay: NaN,
      probChangeDay: NaN,
      traders: NaN,
      tradersWeek: NaN,
    })
    const scored = scoreAiMarket(broken, NOW)
    expect(Number.isFinite(scored.score)).toBe(true)
    expect(scored.reasons).toEqual([])
  })

  it('features a market a moderator pushed up', () => {
    const pinned = scoreAiMarket(signals({ modAdjustment: 0.5 }), NOW)
    expect(pinned.reasons[0]).toMatchObject({ kind: 'pinned' })
    expect(pinned.score).toBeGreaterThan(scoreAiMarket(signals(), NOW).score)
  })
})

describe('isAiHubEligible', () => {
  it('drops markets a moderator pushed down', () => {
    expect(isAiHubEligible(signals({ modAdjustment: -0.2 }), NOW)).toBe(false)
    expect(isAiHubEligible(signals(), NOW)).toBe(true)
  })

  it('drops markets closing within 12 hours', () => {
    const lead = AI_HUB_RULES.minCloseLeadMs
    expect(
      isAiHubEligible(signals({ closeTime: NOW + lead - 1000 }), NOW)
    ).toBe(false)
    expect(
      isAiHubEligible(signals({ closeTime: NOW + lead + 1000 }), NOW)
    ).toBe(true)
  })
})

describe('pickAiStories', () => {
  const ranked = ['a', 'b', 'c', 'd', 'e', 'f'].map((contractId) => ({
    contractId,
  }))
  // a, b, d and e are one story; c and f stand alone.
  const group = new Set(['a', 'b', 'd', 'e'])
  const similarity = (x: string, y: string) =>
    group.has(x) && group.has(y) ? 0.85 : 0.4

  it('files same-story markets under the first one', () => {
    const stories = pickAiStories(ranked, similarity, {
      maxStories: 5,
      maxRelated: 2,
    })
    expect(stories.map((s) => s.lead.contractId)).toEqual(['a', 'c', 'f'])
    // Only two related markets are kept; the third is dropped, not promoted.
    expect(stories[0].related.map((m) => m.contractId)).toEqual(['b', 'd'])
  })

  it('stops opening stories at the limit but still files related ones', () => {
    const stories = pickAiStories(ranked, similarity, {
      maxStories: 1,
      maxRelated: 5,
    })
    expect(stories).toHaveLength(1)
    expect(stories[0].related.map((m) => m.contractId)).toEqual(['b', 'd', 'e'])
  })

  it('treats a missing similarity as unrelated', () => {
    const stories = pickAiStories(ranked, () => undefined, {
      maxStories: 3,
      maxRelated: 2,
    })
    expect(stories.map((s) => s.lead.contractId)).toEqual(['a', 'b', 'c'])
  })
})

describe('formatAiOdds', () => {
  it('never prints a decimal at the tails', () => {
    expect(formatAiOdds(0.006)).toBe('<1%')
    expect(formatAiOdds(0.994)).toBe('>99%')
    expect(formatAiOdds(0.01)).toBe('1%')
    expect(formatAiOdds(0.424)).toBe('42%')
    expect(formatAiOdds(NaN)).toBe('<1%')
  })
})

const answers = (rows: [string, number, number?][]) =>
  rows.map(([text, prob, midpoint], index) => ({ text, prob, index, midpoint }))

// The shape of the site's largest AGI market: yearly buckets, top one open.
const numberMarket: YearMarket = {
  outcomeType: 'NUMBER',
  shouldAnswersSumToOne: true,
  answers: answers([
    ['2026-2027', 0.1],
    ['2027-2028', 0.2],
    ['2028-2029', 0.3],
    ['2029-2030', 0.4],
  ]),
}

describe('getYearDistribution', () => {
  it('reads a NUMBER market: each bucket is one year, the top one open', () => {
    const dist = getYearDistribution(numberMarket)
    expect(dist?.buckets).toEqual([
      { from: 2026, to: 2027, prob: 0.1 },
      { from: 2027, to: 2028, prob: 0.2 },
      { from: 2028, to: 2029, prob: 0.3 },
      { from: 2029, to: Infinity, prob: 0.4 },
    ])
    expect(dist?.never).toBe(0)
  })

  it('reads single years and "2035+"', () => {
    const dist = getYearDistribution({
      outcomeType: 'MULTI_NUMERIC',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2027', 0.5],
        ['2028', 0.25],
        ['2035+', 0.25],
      ]),
    })
    expect(dist?.buckets).toEqual([
      { from: 2027, to: 2028, prob: 0.5 },
      { from: 2028, to: 2029, prob: 0.25 },
      { from: 2035, to: Infinity, prob: 0.25 },
    ])
  })

  it('reads a DATE market: ranges include both years, and "never" is kept apart', () => {
    const dist = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2026', 0.1],
        ['2027', 0.3],
        ['2030-2035', 0.2],
        ['No AI bubble.', 0.4],
      ]),
    })
    expect(dist?.buckets).toEqual([
      { from: 2026, to: 2027, prob: 0.1 },
      { from: 2027, to: 2028, prob: 0.3 },
      { from: 2030, to: 2036, prob: 0.2 },
    ])
    expect(dist?.never).toBeCloseTo(0.4)
  })

  it('renormalises when the answers do not sum to exactly one', () => {
    const dist = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2027', 0.6],
        ['2028 or later', 0.6],
      ]),
    })
    expect(sum(dist?.buckets.map((b) => b.prob))).toBeCloseTo(1)
  })

  const day = (y: number, month: number, d: number) => Date.UTC(y, month - 1, d)

  it('gives quarters and years their own calendar edges when they are mixed', () => {
    // "When will the AI bubble crash?", as it stood on 4 Dec 2026: four
    // quarters, then whole years, each with its stored midpoint.
    const dist = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['Jan-Mar 2026', 0.0091, day(2026, 2, 14)],
        ['Apr-Jun 2026', 0.0147, day(2026, 5, 14)],
        ['Jul-Sep 2026', 0.0138, day(2026, 8, 14)],
        ['Oct-Dec 2026', 0.0458, day(2026, 11, 14)],
        ['2027', 0.5417, day(2027, 7, 2)],
        ['2028', 0.184, day(2028, 7, 2)],
        ['2029', 0.1015, day(2029, 7, 2)],
        ['2030', 0.089, day(2030, 7, 2)],
      ]),
    })!
    // Edges sit on the calendar by days gone by: 1 April is day 90 of 365.
    expect(dist.buckets.map((b) => [b.from, b.to])).toEqual([
      [2026, 2026 + 90 / 365],
      [2026 + 90 / 365, 2026 + 181 / 365],
      [2026 + 181 / 365, 2026 + 273 / 365],
      // The last quarter ends with the year, not half way to the middle of
      // the next one.
      [2026 + 273 / 365, 2027],
      [2027, 2028],
      [2028, 2029],
      [2029, 2030],
      [2030, 2031],
    ])
    const total = 0.9996
    // By the end of 2026: the four quarters and nothing of 2027.
    expect(yearCdf(dist, 2027)).toBeCloseTo(0.0834 / total, 10)
    expect(yearCdf(dist, 2028)).toBeCloseTo((0.0834 + 0.5417) / total, 10)
    expect(yearMass(dist, -Infinity, Infinity)).toBeCloseTo(1, 10)
  })

  it('reads months, with "or earlier" and "or later" at the ends', () => {
    // "When will OpenAI hold its IPO?", shortened.
    const dist = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['September 2026 or earlier', 0.1, day(2026, 6, 15)],
        ['October 2026', 0.1, day(2026, 10, 16)],
        ['November 2026', 0.1, day(2026, 11, 15)],
        ['December 2026', 0.1, day(2026, 12, 16)],
        ['January 2027', 0.1, day(2027, 1, 16)],
        ['February 2027 or later', 0.5, day(2027, 6, 15)],
      ]),
    })!
    // 1 October is day 273 of 365. "Or earlier" has no early edge of its own.
    expect(dist.buckets[0]).toMatchObject({
      to: 2026 + 273 / 365,
      openStart: true,
    })
    expect(dist.buckets[3]).toEqual({
      from: 2026 + 334 / 365,
      to: 2027,
      prob: 0.1,
    })
    expect(dist.buckets[4].from).toBe(2027)
    expect(dist.buckets[5]).toEqual({
      from: 2027 + 31 / 365,
      to: Infinity,
      prob: 0.5,
    })
    // All of 2026 and none of January.
    expect(yearCdf(dist, 2027)).toBeCloseTo(0.4, 10)
  })

  it('reads the other ways of writing a month or a quarter', () => {
    const span = (text: string, other = '2031') =>
      getYearDistribution({
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: answers([
          [text, 0.5],
          [other, 0.5],
        ]),
      })?.buckets.find((b) => b.from < 2031)
    // Days gone by at the start of each month of a 365-day year.
    const jul = 181 / 365
    const oct = 273 / 365
    expect(span('Oct. 2026')).toMatchObject({ from: 2026 + oct })
    expect(span('Sept 2026')).toMatchObject({ to: 2026 + oct })
    expect(span('Q3 2026')).toMatchObject({ from: 2026 + jul, to: 2026 + oct })
    expect(span('2026 Q4')).toMatchObject({ from: 2026 + oct, to: 2027 })
    expect(span('Q1-Q2 2027')).toMatchObject({ from: 2027, to: 2027 + jul })
    expect(span('H2 2026')).toMatchObject({ from: 2026 + jul, to: 2027 })
    expect(span('Nov 2026 to Feb 2027')).toMatchObject({
      from: 2026 + 304 / 365,
      to: 2027 + 59 / 365,
    })
    expect(span('January – March 2027')).toMatchObject({
      from: 2027,
      to: 2027 + 90 / 365,
    })
    expect(span('Before October 2026')).toMatchObject({ to: 2026 + oct })
    // February is a day longer in a leap year.
    expect(span('February 2028', '2031')).toMatchObject({
      from: 2028 + 31 / 366,
      to: 2028 + 60 / 366,
    })
    expect(
      getYearDistribution({
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: answers([
          ['2026', 0.5],
          ['After Q2 2027', 0.5],
        ]),
      })?.buckets[1]
    ).toEqual({ from: 2027 + 181 / 365, to: Infinity, prob: 0.5 })
  })

  it('starts an answer with no early edge where the one before it ends', () => {
    const dist = getYearDistribution({
      outcomeType: 'MULTI_NUMERIC',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2026', 0.1],
        ['By 2029', 0.6],
        ['2030 or later', 0.3],
      ]),
    })!
    // "By 2029" after "2026" is 2027, 2028 and 2029, not 2029 alone.
    expect(dist.buckets).toEqual([
      { from: 2026, to: 2027, prob: 0.1 },
      { from: 2027, to: 2030, prob: 0.6 },
      { from: 2030, to: Infinity, prob: 0.3 },
    ])
    expect(yearCdf(dist, 2029)).toBeCloseTo(0.1 + 0.4, 10)
  })

  it('leaves out a date market it cannot place on the calendar', () => {
    const market = (rows: [string, number, number?][]) =>
      getYearDistribution({
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: answers(rows),
      })
    // A day of the month: finer than this reads.
    expect(
      market([
        ['Before June 17 2026', 0.5, day(2026, 6, 1)],
        ['After June 17 2026', 0.5, day(2026, 9, 1)],
      ])
    ).toBeUndefined()
    // A season is not a month.
    expect(
      market([
        ['Early 2027', 0.5],
        ['Late 2027', 0.5],
      ])
    ).toBeUndefined()
    // One answer in ten that can't be read still leaves the market out.
    expect(
      market([
        ['October 2026', 0.3],
        ['November 2026', 0.3],
        ['Sometime after that', 0.4],
      ])
    ).toBeUndefined()
    // The words say October and the stored midpoint says March: the words
    // mean something else.
    expect(
      market([
        ['October 2026', 0.5, day(2027, 3, 15)],
        ['November 2026', 0.5, day(2026, 11, 15)],
      ])
    ).toBeUndefined()
    // Month names only count for date markets.
    expect(
      getYearDistribution({
        outcomeType: 'MULTI_NUMERIC',
        shouldAnswersSumToOne: true,
        answers: answers([
          ['October 2026', 0.5],
          ['November 2026', 0.5],
        ]),
      })
    ).toBeUndefined()
  })

  it('leaves out markets that are not about a year', () => {
    // A score, not a date.
    expect(
      getYearDistribution({
        outcomeType: 'MULTI_NUMERIC',
        shouldAnswersSumToOne: true,
        answers: answers([
          ['80-85', 0.5],
          ['85-90', 0.5],
        ]),
      })
    ).toBeUndefined()
    // Threshold-style: each answer is its own yes/no.
    expect(
      getYearDistribution({
        outcomeType: 'DATE',
        shouldAnswersSumToOne: false,
        answers: answers([
          ['Before July 1st, 2027', 0.3, Date.UTC(2027, 3, 1)],
          ['Before January 1st, 2028', 0.5, Date.UTC(2027, 9, 1)],
        ]),
      })
    ).toBeUndefined()
    expect(
      getYearDistribution({ outcomeType: 'BINARY', answers: [] })
    ).toBeUndefined()
    // Overlapping ranges would count the same year twice.
    expect(
      getYearDistribution({
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: answers([
          ['2027-2029', 0.5],
          ['2028-2030', 0.5],
        ]),
      })
    ).toBeUndefined()
  })
})

describe('answer ids', () => {
  const market: YearMarket = {
    outcomeType: 'MULTI_NUMERIC',
    shouldAnswersSumToOne: true,
    answers: [
      { id: 'early', text: 'Before 2027', prob: 0.1, index: 0 },
      { id: 'mid', text: 'Before 2030', prob: 0.4, index: 1 },
      { id: 'late', text: '2030 or later', prob: 0.3, index: 2 },
      { id: 'no', text: 'Never', prob: 0.2, index: 3 },
    ],
  }

  it('stay with each answer through reading and clipping', () => {
    const dist = getYearDistribution(market)!
    expect(dist.buckets).toEqual([
      { from: 2026, to: 2027, prob: 0.1, openStart: true, answerId: 'early' },
      // No early edge of its own: it starts where the answer before it ends.
      { from: 2027, to: 2030, prob: 0.4, answerId: 'mid' },
      { from: 2030, to: Infinity, prob: 0.3, answerId: 'late' },
    ])
    expect(dist.neverAnswerIds).toEqual(['no'])
    const clipped = clipYearDistribution(dist, NOW)
    expect(clipped.buckets.map((b) => b.answerId)).toEqual([
      'early',
      'mid',
      'late',
    ])
    expect(clipped.buckets[0].from).toBeCloseTo(toCalendarYear(NOW))
    expect(clipped.neverAnswerIds).toEqual(['no'])
  })

  it('are left off when the market gave none', () => {
    const dist = getYearDistribution({
      ...market,
      answers: market.answers?.map((a) => ({ ...a, id: undefined })),
    })!
    expect(dist.buckets.every((b) => !('answerId' in b))).toBe(true)
    expect(dist.neverAnswerIds).toBeUndefined()
  })
})

describe('clipYearDistribution', () => {
  it('reads a moment as a calendar year', () => {
    expect(toCalendarYear(Date.UTC(2027, 0, 1))).toBe(2027)
    expect(toCalendarYear(Date.UTC(2027, 6, 2, 12))).toBe(2027.5)
    // A leap year is longer, and its middle is half a day earlier.
    expect(toCalendarYear(Date.UTC(2028, 6, 2))).toBe(2028.5)
  })

  it('spreads an answer that began in the past over what is left of it', () => {
    // 4 Dec 2026: 27 days of 2026 to go.
    const present = toCalendarYear(NOW)
    expect(present).toBeCloseTo(2026.923, 3)
    const wide = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2025-2029', 0.98],
        ['2030-2034', 0.02],
      ]),
    })!
    // Unclipped, two of the answer's five years are "by the end of 2026".
    expect(yearCdf(wide, 2027)).toBeCloseTo(0.98 * (2 / 5), 10)
    const clipped = clipYearDistribution(wide, NOW)
    expect(clipped.buckets).toEqual([
      { from: present, to: 2030, prob: 0.98 },
      { from: 2030, to: 2035, prob: 0.02 },
    ])
    // Clipped, only the 27 days left of it are.
    expect(yearCdf(clipped, 2027)).toBeCloseTo(
      (0.98 * (2027 - present)) / (2030 - present),
      10
    )
    expect(yearCdf(clipped, 2027)).toBeLessThan(0.03)
    expect(yearQuantile(clipped, 0.1)).toBeGreaterThan(present)
    expect(yearMass(clipped, -Infinity, Infinity)).toBeCloseTo(1, 10)
  })

  it('leaves past and future answers as they are', () => {
    const dist = getYearDistribution({
      outcomeType: 'MULTI_NUMERIC',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2025', 0.1],
        ['2026', 0.2],
        ['2027', 0.3],
        ['2028+', 0.4],
      ]),
    })!
    const clipped = clipYearDistribution(dist, NOW)
    expect(clipped.buckets[0]).toEqual({ from: 2025, to: 2026, prob: 0.1 })
    expect(clipped.buckets[1].to).toBe(2027)
    expect(clipped.buckets[1].from).toBeCloseTo(2026.923, 3)
    expect(clipped.buckets.slice(2)).toEqual(dist.buckets.slice(2))
    // A year's own answer counts in full by the end of that year either way.
    expect(yearCdf(clipped, 2027)).toBeCloseTo(yearCdf(dist, 2027), 10)
    expect(clipYearDistribution(dist, NaN)).toEqual(dist)
  })

  it('starts an open-ended answer today when it began before today', () => {
    const dist = getYearDistribution({
      outcomeType: 'MULTI_NUMERIC',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2024', 0.5],
        ['2025+', 0.5],
      ]),
    })!
    const clipped = clipYearDistribution(dist, NOW)
    expect(clipped.buckets[1].from).toBeCloseTo(2026.923, 3)
    expect(clipped.buckets[1].to).toBe(Infinity)
    // None of the open-ended half is placed before today.
    expect(yearCdf(clipped, toCalendarYear(NOW))).toBeCloseTo(0.5, 10)
  })

  it('runs a first answer with no early edge from today to its end', () => {
    const present = toCalendarYear(NOW)
    const dist = getYearDistribution({
      outcomeType: 'MULTI_NUMERIC',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['Before 2030', 0.8],
        ['2030 or later', 0.2],
      ]),
    })!
    // On its own the answer only says "before 2030".
    expect(dist.buckets[0]).toEqual({
      from: 2029,
      to: 2030,
      prob: 0.8,
      openStart: true,
    })
    const clipped = clipYearDistribution(dist, NOW)
    expect(clipped.buckets[0]).toEqual({ from: present, to: 2030, prob: 0.8 })
    // Read on 4 Dec 2026, "before 2030" is the three years and a month left,
    // not 2029 alone: about half of it has arrived by the end of 2028.
    expect(yearCdf(clipped, 2029)).toBeCloseTo(
      (0.8 * (2029 - present)) / (2030 - present),
      10
    )
    expect(yearCdf(clipped, 2029)).toBeGreaterThan(0.5)
    expect(yearCdf(clipped, 2030)).toBeCloseTo(0.8, 10)
    expect(yearMass(clipped, -Infinity, Infinity)).toBeCloseTo(1, 10)
    // Once 2030 has begun the answer is in the past, and is left as it is.
    const later = clipYearDistribution(dist, Date.UTC(2030, 5, 1))
    expect(later.buckets[0]).toEqual(dist.buckets[0])
    // "2026 or earlier" on 4 Dec 2026 is what is left of 2026.
    const early = clipYearDistribution(
      getYearDistribution({
        outcomeType: 'MULTI_NUMERIC',
        shouldAnswersSumToOne: true,
        answers: answers([
          ['2026 or earlier', 0.2],
          ['2027', 0.8],
        ]),
      })!,
      NOW
    )
    expect(early.buckets[0]).toEqual({ from: present, to: 2027, prob: 0.2 })
  })

  it('reads one dated answer next to "never"', () => {
    const present = toCalendarYear(NOW)
    const dist = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['Before 2030', 0.8],
        ['Never', 0.2],
      ]),
    })!
    expect(dist.buckets).toEqual([
      { from: 2029, to: 2030, prob: 0.8, openStart: true },
    ])
    expect(dist.never).toBeCloseTo(0.2, 10)
    const clipped = clipYearDistribution(dist, NOW)
    expect(clipped.buckets).toEqual([{ from: present, to: 2030, prob: 0.8 }])
    expect(clipped.never).toBeCloseTo(0.2, 10)
    // Nothing is lost or counted twice: the dated share and "never" make one.
    expect(yearMass(clipped, -Infinity, Infinity) + clipped.never).toBeCloseTo(
      1,
      10
    )
    expect(yearCdf(clipped, 2030)).toBeCloseTo(0.8, 10)
    expect(yearCdf(clipped, 2100)).toBeCloseTo(0.8, 10)
    // The year with even odds sits inside the answer, and the chance by that
    // year is a half.
    const median = yearQuantile(clipped, 0.5)!
    expect(median).toBeCloseTo(present + (0.5 / 0.8) * (2030 - present), 10)
    expect(yearCdf(clipped, median)).toBeCloseTo(0.5, 10)
    // 9 in 10 is never reached: the last 20% is "never".
    expect(yearQuantile(clipped, 0.9)).toBeUndefined()
    const summary = summarizeYearMarket(clipped, [2027, 2029])
    expect(summary.never).toBeCloseTo(0.2, 10)
    expect(summary.high).toBeUndefined()
    expect(summary.byYear[1].prob).toBeCloseTo(0.8, 10)

    // A plain year next to "never" is read the same way.
    const plain = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['2028', 0.3],
        ['Never', 0.7],
      ]),
    })!
    expect(plain.buckets).toEqual([{ from: 2028, to: 2029, prob: 0.3 }])
    expect(plain.never).toBeCloseTo(0.7, 10)
    expect(yearQuantile(plain, 0.5)).toBeUndefined()

    // Answers that name no time at all are still not a timeline.
    expect(
      getYearDistribution({
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: answers([
          ['Never', 0.6],
          ['It will not happen', 0.4],
        ]),
      })
    ).toBeUndefined()
  })

  it('reads "never" only from an answer that rules the thing out for good', () => {
    const withAnswer = (text: string) =>
      getYearDistribution({
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: answers([
          ['2028', 0.2],
          [text, 0.8],
        ]),
      })
    // The whole answer says it does not happen at all.
    for (const text of [
      'Never',
      'never',
      '  Never!  ',
      'Never happens',
      'It never happens',
      'It will never happen',
      "It won't happen",
      'It won’t happen',
      "Won't happen.",
      'Will not happen',
      'Does not happen',
      'Cannot happen',
      'Not going to happen',
      "It's not going to happen",
      'No AI bubble.',
    ]) {
      const dist = withAnswer(text)
      expect(dist?.buckets).toEqual([{ from: 2028, to: 2029, prob: 0.2 }])
      expect(dist?.never).toBeCloseTo(0.8, 10)
    }
    // A "no" for a stretch of time is not "never": 80% on "Not this decade"
    // must not show as an 80% chance it never happens. The market is left out
    // instead.
    for (const text of [
      'Not this decade',
      'Not in my lifetime',
      'Not yet',
      'Not before the end of the decade',
      'Not by then',
      'Not anytime soon',
      'It will not happen this century',
      "It won't happen this summer",
      "It won't happen before the election",
      'Never in the next ten years',
      'Never under this administration',
      'No sooner than a decade from now',
    ]) {
      expect(withAnswer(text)).toBeUndefined()
    }
    // Nor is an answer that says nothing about when, even with a "no" in it.
    for (const text of [
      'No',
      'No idea',
      'No comment',
      'Cannot predict',
      "Can't say",
      'Never say never',
      'None of the above',
      'None',
      'Not sure',
      'Not applicable',
      'Nobody knows',
      'Unknown',
      'Something else never listed here',
    ]) {
      expect(withAnswer(text)).toBeUndefined()
    }
  })

  it('keeps a month that has ended out of today', () => {
    const dist = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['February 2027', 0.8],
        ['March 2027', 0.2],
      ]),
    })!
    // February ends where March begins, on day 59 of 365.
    expect(dist.buckets[0].to).toBe(2027 + 59 / 365)
    expect(dist.buckets[1].from).toBe(2027 + 59 / 365)
    // At midnight on 1 March, February is over: its odds stay in February.
    const first = Date.UTC(2027, 2, 1)
    expect(toCalendarYear(first)).toBe(2027 + 59 / 365)
    const onTheFirst = clipYearDistribution(dist, first)
    expect(onTheFirst.buckets).toEqual(dist.buckets)
    expect(yearCdf(onTheFirst, toCalendarYear(first))).toBeCloseTo(0.8, 10)
    // Half way through 10 March, March is cut to what is left of it.
    const tenth = Date.UTC(2027, 2, 10, 12)
    const midMarch = clipYearDistribution(dist, tenth)
    expect(midMarch.buckets[0]).toEqual(dist.buckets[0])
    expect(midMarch.buckets[1]).toEqual({
      from: toCalendarYear(tenth),
      to: 2027 + 90 / 365,
      prob: 0.2,
    })
    // The last day of February is still February.
    const lastDay = clipYearDistribution(dist, Date.UTC(2027, 1, 28, 12))
    expect(lastDay.buckets[0].from).toBe(2027 + 58.5 / 365)
    expect(lastDay.buckets[0].to).toBe(2027 + 59 / 365)
    // In a leap year February ends on day 60 of 366.
    const leap = getYearDistribution({
      outcomeType: 'DATE',
      shouldAnswersSumToOne: true,
      answers: answers([
        ['February 2028', 0.5],
        ['March 2028', 0.5],
      ]),
    })!
    expect(leap.buckets[0].to).toBe(toCalendarYear(Date.UTC(2028, 2, 1)))
    expect(leap.buckets[0].to).toBe(2028 + 60 / 366)
    const leapDay = clipYearDistribution(leap, Date.UTC(2028, 1, 29, 12))
    expect(leapDay.buckets[0].from).toBe(2028 + 59.5 / 366)
    expect(clipYearDistribution(leap, Date.UTC(2028, 2, 1)).buckets).toEqual(
      leap.buckets
    )
  })
})

describe('year maths', () => {
  const dist = getYearDistribution(numberMarket)!

  it('accounts for all of the odds', () => {
    expect(yearMass(dist, -Infinity, Infinity)).toBeCloseTo(1)
    expect(yearCdf(dist, 2026)).toBe(0)
    expect(yearCdf(dist, 2028)).toBeCloseTo(0.3)
    // Half way through a bucket takes half of it.
    expect(yearCdf(dist, 2028.5)).toBeCloseTo(0.45)
  })

  it('spreads "or later" forward with a fixed half-life', () => {
    // Eight years after the open bucket starts, half of its 40% has arrived.
    expect(yearMass(dist, 2029, 2037)).toBeCloseTo(0.2)
    expect(yearMass(dist, 2037, Infinity)).toBeCloseTo(0.2)
  })

  it('gives no date for a quantile that falls in "or later"', () => {
    expect(yearQuantile(dist, 0.5)).toBeCloseTo(2028 + 2 / 3)
    expect(yearQuantile(dist, 0.1)).toBeCloseTo(2027)
    expect(yearQuantile(dist, 0.9)).toBeUndefined()
    const summary = summarizeYearMarket(dist, [2027, 2028])
    expect(summary.laterFrom).toBe(2029)
    expect(summary.high).toBeUndefined()
    // "By 2027" means by the end of 2027.
    expect(summary.byYear).toEqual([
      { year: 2027, prob: expect.closeTo(0.3) },
      { year: 2028, prob: expect.closeTo(0.6) },
    ])
  })
})

describe('the lines', () => {
  it('reach human level when the drawing says they do', () => {
    expect(aiCurveCrossing('factorial', 1)).toBeCloseTo(1.5, 2)
    expect(aiCurveCrossing('exponential', 1)).toBeCloseTo(3.3, 2)
    expect(aiCurveCrossing('quadratic', 1)).toBeCloseTo(5.6, 2)
    expect(aiCurveCrossing('nlogn', 1)).toBeCloseTo(8.6, 2)
    expect(aiCurveCrossing('linear', 1)).toBeCloseTo(16, 2)
    expect(aiCurveCrossing('log', 1)).toBe(Infinity)
    expect(aiCurveCrossing('constant', 1)).toBe(Infinity)
  })

  it('never fall, and stay finite across the chart', () => {
    for (const { key } of AI_CURVES) {
      let previous = -Infinity
      for (let x = 0; x <= 40; x += 0.25) {
        const level = aiCurveLevel(key, x)
        expect(Number.isFinite(level)).toBe(true)
        expect(level).toBeGreaterThanOrEqual(previous)
        previous = level
      }
    }
  })

  it('split the time axis with no gaps or overlaps, at any level', () => {
    for (const level of [0.1, 0.17, 0.3, 0.6, 1, 2]) {
      const bands = aiCurveBands(level)
      expect(bands[0].from).toBe(-Infinity)
      expect(bands[bands.length - 1].to).toBe(Infinity)
      for (let i = 1; i < bands.length; i++) {
        expect(bands[i].from).toBe(bands[i - 1].to)
        expect(bands[i].to).toBeGreaterThanOrEqual(bands[i].from)
      }
      expect(bands.flatMap((b) => b.keys).sort()).toEqual(
        AI_CURVES.map((c) => c.key).sort()
      )
    }
  })

  it('give each line the years nearest its own date', () => {
    const bands = aiCurveBands(1)
    expect(bands.map((b) => b.keys)).toEqual([
      ['factorial'],
      ['exponential'],
      ['quadratic'],
      ['nlogn'],
      ['linear'],
      ['log', 'constant'],
    ])
    // Half way between 1.5 and 3.3 years after the start of 2027.
    expect(bands[0].to).toBeCloseTo(AI_CURVE_EPOCH + 2.4, 2)
    // Half again past the slowest line that gets there (16 years).
    expect(bands[4].to).toBeCloseTo(AI_CURVE_EPOCH + 24, 2)
  })

  // The site's largest AGI market on 4 December 2026: a NUMBER market with an
  // answer a year from "2024-2025" to "2049-2050", ids a2024 to a2049.
  const BIG_ODDS = [
    0, 0, 0.01, 0.15, 0.184, 0.2, 0.101, 0.088, 0.042, 0.037, 0.029, 0.024,
    0.019, 0.017, 0.014, 0.01, 0.009, 0.006, 0.005, 0.004, 0.004, 0.004, 0.003,
    0.003, 0.003, 0.033,
  ]
  const bigAnswers = range(2024, 2050).map((year, index) => ({
    id: `a${year}`,
    text: `${year}-${year + 1}`,
    prob: BIG_ODDS[index],
    index,
  }))
  const bigMarket: YearMarket = {
    outcomeType: 'NUMBER',
    shouldAnswersSumToOne: true,
    answers: bigAnswers,
  }
  const withIds = (
    outcomeType: YearMarket['outcomeType'],
    rows: [string, number][]
  ): YearMarket => ({
    outcomeType,
    shouldAnswersSumToOne: true,
    answers: rows.map(([text, prob], index) => ({
      id: text,
      text,
      prob,
      index,
    })),
  })
  const groupsOf = (market: YearMarket) =>
    aiCurveGroups(getYearDistribution(market)!, 1, NOW)
  const ids = (from: number, to: number) => range(from, to).map((y) => `a${y}`)

  it('cut a market into whole answers for each line', () => {
    const groups = groupsOf(bigMarket)!
    expect(groups).toEqual([
      // 2026 is under way, so the first group runs from today.
      {
        keys: ['factorial'],
        answerIds: ids(2026, 2029),
        to: 2029,
        never: false,
      },
      // The 2029 answer straddles the edge at 2029.4. Most of it is past the
      // edge, so all of it goes to the second line.
      {
        keys: ['exponential'],
        answerIds: ids(2029, 2031),
        from: 2029,
        to: 2031,
        never: false,
      },
      {
        keys: ['quadratic'],
        answerIds: ids(2031, 2034),
        from: 2031,
        to: 2034,
        never: false,
      },
      {
        keys: ['nlogn'],
        answerIds: ids(2034, 2039),
        from: 2034,
        to: 2039,
        never: false,
      },
      {
        keys: ['linear'],
        answerIds: ids(2039, 2049),
        from: 2039,
        to: 2049,
        never: false,
      },
      // A NUMBER market's top answer also holds "later than this".
      {
        keys: ['log', 'constant'],
        answerIds: ['a2049'],
        from: 2049,
        never: false,
      },
    ])
  })

  it('price a line as its answers added up, as the market shows them', () => {
    const odds = groupsOf(bigMarket)!.map((g) =>
      aiCurveGroupOdds(g, bigAnswers)
    )
    expect(odds[0]).toBeCloseTo(0.01 + 0.15 + 0.184)
    expect(odds[1]).toBeCloseTo(0.2 + 0.101)
    expect(odds[2]).toBeCloseTo(0.088 + 0.042 + 0.037)
    expect(odds[3]).toBeCloseTo(0.029 + 0.024 + 0.019 + 0.017 + 0.014)
    expect(odds[4]).toBeCloseTo(0.051)
    expect(odds[5]).toBeCloseTo(0.033)
    // Nothing is rescaled: together they are every answer still to come.
    expect(sum(odds)).toBeCloseTo(sum(BIG_ODDS))
    // Answers the group does not name, and odds that are not numbers, add
    // nothing.
    const group = { keys: [], answerIds: ['a', 'b'], never: false }
    expect(
      aiCurveGroupOdds(group, [
        { id: 'a', prob: 0.25 },
        { id: 'b', prob: NaN },
        { id: 'c', prob: 0.5 },
      ])
    ).toBe(0.25)
  })

  it('put every answer still to come in one group, and every line in one', () => {
    const markets = [
      bigMarket,
      withIds('MULTI_NUMERIC', [
        ...range(2025, 2035).map((y): [string, number] => [`${y}`, 0.08]),
        ['2035+', 0.2],
      ]),
      withIds(
        'NUMBER',
        range(2025, 2050, 5).map((y): [string, number] => [
          `${y}-${y + 5}`,
          0.2,
        ])
      ),
      withIds('MULTI_NUMERIC', [
        ['Before 2030', 0.5],
        ['2030 or later', 0.4],
        ['Never', 0.1],
      ]),
    ]
    for (const market of markets) {
      const dist = clipYearDistribution(getYearDistribution(market)!, NOW)
      const toCome = dist.buckets
        .filter((b) => b.to > toCalendarYear(NOW))
        .map((b) => b.answerId)
        .concat(dist.neverAnswerIds ?? [])
      const groups = aiCurveGroups(dist, 1, NOW)!
      expect(groups.flatMap((g) => g.answerIds).sort()).toEqual(toCome.sort())
      expect(groups.flatMap((g) => g.keys)).toEqual(AI_CURVES.map((c) => c.key))
      for (const g of groups) expect(g.answerIds.length).toBeGreaterThan(0)
    }
  })

  it('group lines the answers cannot tell apart', () => {
    // No answer past "2035+", so the three slowest lines share it.
    const yearly = groupsOf(
      withIds('MULTI_NUMERIC', [
        ...range(2025, 2035).map((y): [string, number] => [`${y}`, 0.08]),
        ['2035+', 0.2],
      ])
    )!
    expect(yearly.map((g) => g.keys)).toEqual([
      ['factorial'],
      ['exponential'],
      ['quadratic'],
      ['nlogn'],
      ['linear', 'log', 'constant'],
    ])
    expect(yearly[3]).toEqual({
      keys: ['nlogn'],
      answerIds: ['2034'],
      from: 2034,
      to: 2035,
      never: false,
    })
    expect(yearly[4]).toMatchObject({ answerIds: ['2035+'], from: 2035 })
    expect(yearly[4].to).toBeUndefined()

    // Five-year answers: "2030-2035" is mostly the third line's years and
    // covers all of the second line's, so those two share it.
    const fiveYearly = groupsOf(
      withIds(
        'NUMBER',
        range(2025, 2050, 5).map((y): [string, number] => [
          `${y}-${y + 5}`,
          0.2,
        ])
      )
    )!
    expect(fiveYearly.map((g) => [g.keys, g.answerIds])).toEqual([
      [['factorial'], ['2025-2030']],
      [['exponential', 'quadratic'], ['2030-2035']],
      [['nlogn'], ['2035-2040']],
      [['linear'], ['2040-2045']],
      [['log', 'constant'], ['2045-2050']],
    ])
  })

  it('give "never" to the lines that never get there', () => {
    const groups = groupsOf(
      withIds('MULTI_NUMERIC', [
        ['Before 2030', 0.5],
        ['2030 or later', 0.4],
        ['Never', 0.1],
      ])
    )!
    expect(groups).toEqual([
      {
        keys: ['factorial'],
        answerIds: ['Before 2030'],
        to: 2030,
        never: false,
      },
      {
        keys: ['exponential', 'quadratic', 'nlogn', 'linear'],
        answerIds: ['2030 or later'],
        from: 2030,
        never: false,
      },
      { keys: ['log', 'constant'], answerIds: ['Never'], never: true },
    ])
  })

  it('leave out a market that cannot price the lines', () => {
    // Answers without ids can't be bought.
    expect(groupsOf(numberMarket)).toBeUndefined()
    // No answer reaches the years of the slower lines.
    expect(
      groupsOf(
        withIds('MULTI_NUMERIC', [
          ['2027', 0.5],
          ['2028', 0.5],
        ])
      )
    ).toBeUndefined()
    expect(
      groupsOf(
        withIds('DATE', [
          ['2027', 0.4],
          ['2028', 0.4],
          ['Never', 0.2],
        ])
      )
    ).toBeUndefined()
    // One answer for everything says nothing about which line.
    expect(
      groupsOf(
        withIds('MULTI_NUMERIC', [
          ['2025', 0],
          ['2026 or later', 1],
        ])
      )
    ).toBeUndefined()
    // A "never" answer that came without its id.
    const dist = getYearDistribution(
      withIds('MULTI_NUMERIC', [
        ['Before 2030', 0.5],
        ['2030 or later', 0.4],
        ['Never', 0.1],
      ])
    )!
    expect(
      aiCurveGroups({ ...dist, neverAnswerIds: undefined }, 1, NOW)
    ).toBeUndefined()
    expect(aiCurveGroups(dist, 1, NaN)).toBeUndefined()
  })
})

describe('aiDeadlineYear', () => {
  const endOf = (year: number) => Date.UTC(year, 11, 31, 23, 59)
  const startOf = (year: number) => Date.UTC(year, 0, 1, 8)

  it('reads the year a question names', () => {
    expect(aiDeadlineYear('Will the AI bubble pop in 2026?', endOf(2026))).toBe(
      2026
    )
    expect(
      aiDeadlineYear(
        'Will LLM hallucinations be a fixed problem by the end of 2028?',
        endOf(2028)
      )
    ).toBe(2028)
    expect(
      aiDeadlineYear('Will an LLM beat a grandmaster by EOY 2028?', endOf(2028))
    ).toBe(2028)
  })

  it('puts "before" a year in the year before', () => {
    expect(aiDeadlineYear('Will we get AGI before 2030?', startOf(2030))).toBe(
      2029
    )
    expect(
      aiDeadlineYear(
        'Will a household robot be developed before January 1st, 2030?',
        startOf(2030)
      )
    ).toBe(2029)
    expect(aiDeadlineYear('AGI by the start of 2031?', startOf(2031))).toBe(
      2030
    )
    expect(
      aiDeadlineYear('An AI-made cure this decade (<2030)', startOf(2030))
    ).toBe(2029)
    // "Before the end of" a year is still that year.
    expect(aiDeadlineYear('AGI before the end of 2030?', endOf(2030))).toBe(
      2030
    )
  })

  it('reads the other ways of saying "before the year starts"', () => {
    expect(
      aiDeadlineYear('Will we get AGI before the year 2030?', startOf(2030))
    ).toBe(2029)
    expect(
      aiDeadlineYear('New frontier model before January 2027?', startOf(2027))
    ).toBe(2026)
    expect(
      aiDeadlineYear('New frontier model before Jan. 2027?', startOf(2027))
    ).toBe(2026)
    expect(
      aiDeadlineYear('New frontier model before 2027-01-01?', startOf(2027))
    ).toBe(2026)
    expect(
      aiDeadlineYear('New frontier model by 2027/1/1?', startOf(2027))
    ).toBe(2026)
    expect(
      aiDeadlineYear('New frontier model before 1/1/2027?', startOf(2027))
    ).toBe(2026)
    // Any later month or day is still the year it names.
    expect(
      aiDeadlineYear(
        'New frontier model before February 2027?',
        Date.UTC(2027, 1, 1)
      )
    ).toBe(2027)
    expect(
      aiDeadlineYear(
        'New frontier model before 2027-01-15?',
        Date.UTC(2027, 0, 20)
      )
    ).toBe(2027)
    expect(
      aiDeadlineYear(
        'New frontier model before 2027-11-01?',
        Date.UTC(2027, 10, 1)
      )
    ).toBe(2027)
  })

  it('settles "by January 2030" with the close date, like "by 2030"', () => {
    const question = 'Will there be a one-person unicorn by January 2030?'
    expect(aiDeadlineYear(question, startOf(2030))).toBe(2029)
    expect(aiDeadlineYear(question, Date.UTC(2030, 0, 31, 23))).toBe(2030)
  })

  it('settles a bare "by 2030" with the close date', () => {
    const question = 'Will there be a one-person unicorn by 2030?'
    expect(aiDeadlineYear(question, startOf(2030))).toBe(2029)
    expect(aiDeadlineYear(question, endOf(2030))).toBe(2030)
  })

  it('keeps the year of a full date', () => {
    expect(
      aiDeadlineYear(
        'New frontier model before 2027-06-30?',
        Date.UTC(2027, 5, 30)
      )
    ).toBe(2027)
    expect(
      aiDeadlineYear(
        'New frontier model before June 30, 2027?',
        Date.UTC(2027, 5, 30)
      )
    ).toBe(2027)
  })

  it('accepts a second mention that agrees', () => {
    expect(
      aiDeadlineYear(
        '[ACX 2026] Will an AI-made song reach the top 20 before 2027?',
        startOf(2027)
      )
    ).toBe(2026)
  })

  it('leaves out questions it cannot place', () => {
    // No year.
    expect(
      aiDeadlineYear('Will ChatGPT be seen as an "iPhone moment"?', endOf(2028))
    ).toBeUndefined()
    // Two different years.
    expect(
      aiDeadlineYear(
        'Will superintelligence exist by 2030? [resolves N/A in 2027]',
        endOf(2026)
      )
    ).toBeUndefined()
    // Closes long before the year it names.
    expect(
      aiDeadlineYear('Will superintelligence exist by 2030?', endOf(2026))
    ).toBeUndefined()
    // No close date.
    expect(aiDeadlineYear('AGI in 2027?', NaN)).toBeUndefined()
  })
})

describe('what changes, and when', () => {
  // A market of the series: a set of yes/no answers, one per year.
  const seriesMarket = (
    probs: number[],
    years: number[] = AI_SERIES_YEARS
  ): YearMarket => ({
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: false,
    answers: years.map((year, index) => ({
      id: `a${index}`,
      text: String(year),
      prob: probs[index],
      index,
    })),
  })
  const OPENING = [0.01, 0.02, 0.03, 0.05, 0.08, 0.13, 0.2, 0.26, 0.31]
  const probsOf = (odds: { prob: number }[] | undefined) =>
    odds?.map((p) => p.prob)

  describe('aiWorldYears', () => {
    it('is the years of the series that are not over', () => {
      expect(aiWorldYears(NOW)).toEqual(AI_SERIES_YEARS)
      // The year under way still counts: its answer is still open.
      expect(aiWorldYears(Date.UTC(2030, 6, 1))).toEqual([
        2030, 2032, 2035, 2040, 2045, 2050,
      ])
      expect(aiWorldYears(Date.UTC(2031, 0, 1))).toEqual([
        2032, 2035, 2040, 2045, 2050,
      ])
      expect(aiWorldYears(Date.UTC(2051, 0, 1))).toEqual([])
      expect(aiWorldYears(NaN)).toEqual([])
    })

    it('keeps the years in order, none twice', () => {
      expect(AI_SERIES_YEARS).toEqual(sortBy(uniq(AI_SERIES_YEARS)))
      expect(AI_SERIES_YEARS.every((y) => Number.isInteger(y))).toBe(true)
    })
  })

  describe('aiSeriesOdds', () => {
    it("reads each year's answer as the chance by the end of that year", () => {
      const odds = aiSeriesOdds(seriesMarket(OPENING), AI_SERIES_YEARS)
      expect(odds).toEqual(
        AI_SERIES_YEARS.map((year, i) => ({ year, prob: OPENING[i] }))
      )
      // Only the years asked for, whatever order the answers are in.
      const shuffled = seriesMarket(OPENING)
      shuffled.answers = [...(shuffled.answers ?? [])].reverse()
      expect(aiSeriesOdds(shuffled, [2030, 2040])).toEqual([
        { year: 2030, prob: 0.05 },
        { year: 2040, prob: 0.2 },
      ])
    })

    it('reads the answer by its own words only', () => {
      const market = seriesMarket([0.1, 0.4], [2030, 2040])
      market.answers?.forEach((a) => (a.text = ` ${a.text} `))
      expect(probsOf(aiSeriesOdds(market, [2030, 2040]))).toEqual([0.1, 0.4])
      // "2040 or later" is not the answer for 2040.
      const later = seriesMarket([0.1, 0.4], [2030, 2040])
      later.answers?.forEach((a) => {
        if (a.text === '2040') a.text = '2040 or later'
      })
      expect(aiSeriesOdds(later, [2030, 2040])).toBeUndefined()
    })

    it('never fills a year in from its neighbours', () => {
      const market = seriesMarket([0.1, 0.4], [2030, 2040])
      expect(aiSeriesOdds(market, [2030, 2035, 2040])).toBeUndefined()
      expect(aiSeriesOdds(market, [2030, 2040])).toBeDefined()
      expect(aiSeriesOdds(market, [])).toBeUndefined()
    })

    it('does not guess between two answers for one year', () => {
      const market = seriesMarket([0.1, 0.4, 0.6], [2030, 2040, 2040])
      expect(aiSeriesOdds(market, [2030, 2040])).toBeUndefined()
      // The year with one answer can still be read on its own.
      expect(probsOf(aiSeriesOdds(market, [2030]))).toEqual([0.1])
    })

    it('reads only a set of separate yes/no answers', () => {
      const market = seriesMarket([0.1, 0.4], [2030, 2040])
      const years = [2030, 2040]
      expect(
        aiSeriesOdds({ ...market, shouldAnswersSumToOne: true }, years)
      ).toBeUndefined()
      expect(
        aiSeriesOdds({ ...market, shouldAnswersSumToOne: undefined }, years)
      ).toBeUndefined()
      expect(
        aiSeriesOdds({ ...market, outcomeType: 'DATE' }, years)
      ).toBeUndefined()
      expect(
        aiSeriesOdds({ ...market, answers: undefined }, years)
      ).toBeUndefined()
    })

    it('reads a resolved answer as what happened, not as a price', () => {
      const market = seriesMarket(
        [0.3, 0.3, 0.3, 0.3],
        [2027, 2028, 2029, 2030]
      )
      const [a, b, c, d] = market.answers ?? []
      a.resolution = 'NO'
      b.resolution = 'YES'
      c.resolution = 'MKT'
      c.resolutionProbability = 0.25
      expect(probsOf(aiSeriesOdds(market, [2027, 2028, 2029, 2030]))).toEqual([
        0, 1, 0.25, 0.3,
      ])
      // A cancelled answer says nothing, so the line can't be drawn.
      d.resolution = 'CANCEL'
      expect(aiSeriesOdds(market, [2027, 2028, 2029, 2030])).toBeUndefined()
      expect(aiSeriesOdds(market, [2027, 2028, 2029])).toBeDefined()
    })

    it('keeps every chance between 0 and 1, and drops a broken one', () => {
      expect(
        probsOf(
          aiSeriesOdds(seriesMarket([-0.2, 1.4], [2030, 2040]), [2030, 2040])
        )
      ).toEqual([0, 1])
      expect(
        aiSeriesOdds(seriesMarket([0.2, NaN], [2030, 2040]), [2030, 2040])
      ).toBeUndefined()
      expect(
        aiSeriesOdds(seriesMarket([0.2, Infinity], [2030, 2040]), [2030, 2040])
      ).toBeUndefined()
    })
  })

  describe('aiWorldLineOdds', () => {
    const SERIES_ID = AI_SERIES_MARKET_IDS.hunger
    // The same answers under a series id and under any other id.
    const setUnder = (id: string) => ({ ...seriesMarket(OPENING), id })

    it('reads a market of the series by its answers', () => {
      expect(
        aiWorldLineOdds(setUnder(SERIES_ID), AI_SERIES_YEARS, NOW)
      ).toEqual(AI_SERIES_YEARS.map((year, i) => ({ year, prob: OPENING[i] })))
    })

    it('reads any other "what year" market by adding its answers up', () => {
      // 10% in 2027, 20% in 2028, 30% in 2029 and 2030 together, 40% later.
      const market: YearMarket & { id: string } = {
        id: 'aDateMarket',
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: [
          { text: '2027', prob: 0.1, index: 0 },
          { text: '2028', prob: 0.2, index: 1 },
          { text: '2029-2030', prob: 0.3, index: 2 },
          { text: '2031 or later', prob: 0.4, index: 3 },
        ],
      }
      const odds = aiWorldLineOdds(market, [2027, 2028, 2029, 2030], NOW)
      expect(odds?.map((p) => p.year)).toEqual([2027, 2028, 2029, 2030])
      const probs = probsOf(odds) ?? []
      expect(probs[0]).toBeCloseTo(0.1, 9)
      expect(probs[1]).toBeCloseTo(0.3, 9)
      // Half of the two-year answer by the end of its first year.
      expect(probs[2]).toBeCloseTo(0.45, 9)
      expect(probs[3]).toBeCloseTo(0.6, 9)
    })

    it('goes by which market it is, not by what it looks like', () => {
      const years = [2027, 2028, 2029, 2030]
      // A date market reads fine under any other id...
      const dated: YearMarket = {
        outcomeType: 'DATE',
        shouldAnswersSumToOne: true,
        answers: [
          { text: '2027-2030', prob: 0.2, index: 0 },
          { text: '2031-2040', prob: 0.3, index: 1 },
          { text: '2041 or later', prob: 0.5, index: 2 },
        ],
      }
      expect(
        aiWorldLineOdds({ ...dated, id: 'aDateMarket' }, years, NOW)
      ).toBeDefined()
      // ...and not at all under a series id: 20% over four years is not what
      // "by the end of 2027" would mean there.
      for (const id of Object.values(AI_SERIES_MARKET_IDS))
        expect(aiWorldLineOdds({ ...dated, id }, years, NOW)).toBeUndefined()
      // A set of year answers under any other id is not the series' either.
      expect(
        aiWorldLineOdds(setUnder('someOtherSet'), AI_SERIES_YEARS, NOW)
      ).toBeUndefined()
    })

    it('reads nothing else', () => {
      for (const id of [SERIES_ID, 'aBinaryMarket'])
        expect(
          aiWorldLineOdds({ outcomeType: 'BINARY', id }, AI_SERIES_YEARS, NOW)
        ).toBeUndefined()
      expect(aiWorldLineOdds(setUnder(SERIES_ID), [], NOW)).toBeUndefined()
    })
  })

  describe('pickAiWorldLines', () => {
    const [OFFICIAL] = AI_SERIES_CREATOR_IDS
    const opts = { now: NOW, minTraders: 15 }
    const own = (key: AiSeriesKey, overrides: Partial<AiWorldMarket> = {}) => ({
      ...seriesMarket(OPENING),
      id: AI_SERIES_MARKET_IDS[key],
      creatorId: OFFICIAL,
      traders: 40,
      ...overrides,
    })
    // A date market that can stand in for a line.
    const dateMarket = (
      id: string,
      overrides: Partial<AiWorldMarket> = {}
    ) => ({
      outcomeType: 'DATE' as const,
      shouldAnswersSumToOne: true,
      answers: [
        { text: '2027-2030', prob: 0.2, index: 0 },
        { text: '2031-2040', prob: 0.3, index: 1 },
        { text: '2041 or later', prob: 0.5, index: 2 },
      ],
      id,
      creatorId: 'someone',
      traders: 40,
      ...overrides,
    })
    const standInFor = (key: AiSeriesKey) =>
      AI_WORLD_LINES.find((l) => l.key === key)?.marketIds.find(
        (id) => id !== AI_SERIES_MARKET_IDS[key]
      )

    it('draws a line from its own market, by that market’s answers', () => {
      const lines = pickAiWorldLines([own('hunger')], opts)
      expect(lines.map((l) => l.key)).toEqual(['hunger'])
      expect(lines[0].label).toBe('Hunger halves')
      expect(lines[0].market.id).toBe(AI_SERIES_MARKET_IDS.hunger)
      expect(probsOf(lines[0].byYear)).toEqual(OPENING)
    })

    it('leaves a line off until its market has enough traders', () => {
      expect(pickAiWorldLines([own('hunger', { traders: 14 })], opts)).toEqual(
        []
      )
      expect(
        pickAiWorldLines([own('hunger', { traders: 15 })], opts)
      ).toHaveLength(1)
      expect(pickAiWorldLines([own('hunger', { traders: NaN })], opts)).toEqual(
        []
      )
    })

    it('ignores a market someone else opened under a series id', () => {
      expect(
        pickAiWorldLines([own('hunger', { creatorId: 'squatter' })], opts)
      ).toEqual([])
    })

    it('leaves a line off when its market cannot be read', () => {
      // An answer is missing.
      const short = own('hunger')
      short.answers = short.answers?.slice(1)
      expect(pickAiWorldLines([short], opts)).toEqual([])
      // Not a set.
      expect(
        pickAiWorldLines([own('hunger', { shouldAnswersSumToOne: true })], opts)
      ).toEqual([])
    })

    it('reads a market under a series id as a set of year answers or not at all', () => {
      // Opened by the series' own account, well traded, and a date market
      // that would read fine anywhere else: 20% spread over 2027 to 2030.
      for (const key of Object.keys(AI_SERIES_MARKET_IDS) as AiSeriesKey[]) {
        const dated = dateMarket(AI_SERIES_MARKET_IDS[key], {
          creatorId: OFFICIAL,
        })
        expect(pickAiWorldLines([dated], opts)).toEqual([])
      }
      // The same market under a stand-in's id does draw, so it is the id that
      // decides and not something else about the market.
      const standIn = standInFor('encryption')
      if (standIn === undefined) return
      expect(
        pickAiWorldLines([dateMarket(standIn, { creatorId: OFFICIAL })], opts)
      ).toHaveLength(1)
    })

    it('lists the lines in the page’s order, each once', () => {
      const keys: AiSeriesKey[] = ['hunger', 'smoking', 'economy', 'climate']
      const lines = pickAiWorldLines(
        keys.map((key) => own(key)),
        opts
      )
      expect(lines.map((l) => l.key)).toEqual(
        AI_WORLD_LINES.map((l) => l.key).filter((k) =>
          (keys as string[]).includes(k)
        )
      )
      expect(pickAiWorldLines([], opts)).toEqual([])
    })

    it('uses a stand-in until the series’ own market is ready', () => {
      const standIn = standInFor('encryption')
      // Only the live site has stand-ins.
      if (standIn === undefined) return
      const ownMarket = own('encryption')
      const other = dateMarket(standIn)

      const before = pickAiWorldLines([other], opts)
      expect(before.map((l) => l.market.id)).toEqual([standIn])
      expect(before[0].key).toBe('encryption')
      // 20% over 2027 to 2030: a quarter of it a year.
      expect(before[0].byYear[0]).toEqual({ year: 2027, prob: 0.05 })

      // Own market open but thin, or opened by someone else: still the stand-in.
      for (const thin of [
        { ...ownMarket, traders: 3 },
        { ...ownMarket, creatorId: 'squatter' },
      ]) {
        expect(
          pickAiWorldLines([thin, other], opts).map((l) => l.market.id)
        ).toEqual([standIn])
      }
      // Ready: the series' own market takes over.
      expect(
        pickAiWorldLines([other, ownMarket], opts).map((l) => l.market.id)
      ).toEqual([AI_SERIES_MARKET_IDS.encryption])
    })

    it('names a line after its stand-in when the stand-in asks about less', () => {
      for (const { key, label, marketIds, labelByMarketId } of AI_WORLD_LINES) {
        for (const id of marketIds) {
          // Opened by the series' own account, so that nothing but the
          // market's shape can keep it off.
          const [line] = pickAiWorldLines(
            [dateMarket(id, { creatorId: OFFICIAL })],
            opts
          )
          // A series id is only read as the series' own set of years.
          if (key !== 'agi' && id === AI_SERIES_MARKET_IDS[key]) {
            expect(line).toBeUndefined()
            expect(labelByMarketId?.[id]).toBeUndefined()
            continue
          }
          expect(line.key).toBe(key)
          expect(line.label).toBe(labelByMarketId?.[id] ?? label)
        }
      }
      // The series' own market always draws under the line's own name.
      expect(pickAiWorldLines([own('jobs')], opts)[0].label).toBe(
        'Work dries up'
      )
      const standIn = standInFor('jobs')
      // Only the live site has stand-ins.
      if (standIn === undefined) return
      // A market about software engineers is not a market about all work.
      expect(pickAiWorldLines([dateMarket(standIn)], opts)[0].label).toBe(
        'Software jobs dry up'
      )
    })

    it('never reads a stand-in as a set of year answers', () => {
      const standIn = standInFor('encryption')
      if (standIn === undefined) return
      const set = { ...own('encryption'), id: standIn, creatorId: OFFICIAL }
      expect(pickAiWorldLines([set], opts)).toEqual([])
    })

    it('draws AGI from the first "what year AGI" market there is', () => {
      const [first, second] = AI_AGI_MARKET_IDS
      if (first === undefined || second === undefined) return
      const lines = pickAiWorldLines(
        [dateMarket(second), dateMarket(first)],
        opts
      )
      expect(lines.map((l) => [l.key, l.market.id])).toEqual([['agi', first]])
      expect(
        pickAiWorldLines([dateMarket(second)], opts).map((l) => l.market.id)
      ).toEqual([second])
    })
  })

  describe('the series ids', () => {
    const ids = Object.values(AI_SERIES_MARKET_IDS)

    it('are ids a market can be created with', () => {
      for (const id of ids) {
        expect(id).toHaveLength(10)
        expect(randomStringRegex.test(id)).toBe(true)
      }
      expect(uniq(ids)).toHaveLength(ids.length)
    })

    it('belong to one line each', () => {
      const all = AI_WORLD_LINES.flatMap((l) => l.marketIds)
      expect(uniq(all)).toHaveLength(all.length)
      expect(uniq(AI_WORLD_LINES.map((l) => l.key))).toHaveLength(
        AI_WORLD_LINES.length
      )
      // Eight colours, eight lines.
      expect(AI_WORLD_LINES.length).toBeLessThanOrEqual(8)
    })
  })

  describe('aiEvenOddsYear', () => {
    const odds = (...points: [number, number][]) =>
      points.map(([year, prob]) => ({ year, prob }))

    it('is the first year by whose end the chance is one half', () => {
      // 20% by 2030 and 60% by 2035: 8 points a year, so 50% comes 3.75 years
      // after the end of 2030, which is some way into 2034.
      expect(aiEvenOddsYear(odds([2030, 0.2], [2035, 0.6]))).toBe(2034)
      // 25% by 2030 and 75% by 2032: exactly at the end of 2031.
      expect(aiEvenOddsYear(odds([2030, 0.25], [2032, 0.75]))).toBe(2031)
      // Reached exactly at one of the chart's years.
      expect(aiEvenOddsYear(odds([2030, 0.2], [2035, 0.5]))).toBe(2035)
      expect(aiEvenOddsYear(odds([2030, 0.5], [2035, 0.9]))).toBe(2030)
      expect(aiEvenOddsYear(odds([2030, 0.7], [2035, 0.9]))).toBe(2030)
    })

    it('says nothing when even odds are not reached', () => {
      expect(aiEvenOddsYear(odds([2030, 0.2], [2050, 0.49]))).toBeUndefined()
      expect(aiEvenOddsYear([])).toBeUndefined()
      expect(aiEvenOddsYear(odds([2030, NaN], [2050, NaN]))).toBeUndefined()
    })

    it('always lands after the year before and no later than the year reached', () => {
      for (const before of range(0, 50, 7)) {
        for (const here of range(50, 101, 7)) {
          for (const gap of [1, 2, 3, 5]) {
            const year = aiEvenOddsYear(
              odds([2030, before / 100], [2030 + gap, here / 100])
            )
            expect(year).toBeGreaterThan(2030)
            expect(year).toBeLessThanOrEqual(2030 + gap)
          }
        }
      }
    })

    it('takes the first crossing when prices are out of order', () => {
      expect(aiEvenOddsYear(odds([2027, 0.6], [2028, 0.4], [2029, 0.8]))).toBe(
        2027
      )
    })
  })

  describe('aiWorldExpectedCount', () => {
    it('adds the chances up, year by year', () => {
      const a = {
        byYear: [
          { year: 2030, prob: 0.2 },
          { year: 2040, prob: 0.5 },
        ],
      }
      const b = {
        byYear: [
          { year: 2030, prob: 0.1 },
          { year: 2040, prob: 0.9 },
        ],
      }
      const counts = aiWorldExpectedCount([a, b])
      expect(counts.map((c) => c.year)).toEqual([2030, 2040])
      expect(counts[0].count).toBeCloseTo(0.3, 9)
      expect(counts[1].count).toBeCloseTo(1.4, 9)
    })

    it('counts a missing or broken chance as nothing', () => {
      const a = {
        byYear: [
          { year: 2030, prob: 0.2 },
          { year: 2040, prob: NaN },
        ],
      }
      const b = { byYear: [{ year: 2030, prob: -1 }] }
      expect(aiWorldExpectedCount([a, b])).toEqual([
        { year: 2030, count: 0.2 },
        { year: 2040, count: 0 },
      ])
      expect(aiWorldExpectedCount([])).toEqual([])
    })

    it('is never more than the number of lines', () => {
      const lines = range(5).map((n) => ({
        byYear: AI_SERIES_YEARS.map((year, i) => ({
          year,
          prob: Math.min(1, (n + 1) * 0.03 * (i + 1)),
        })),
      }))
      for (const { count } of aiWorldExpectedCount(lines)) {
        expect(count).toBeGreaterThanOrEqual(0)
        expect(count).toBeLessThanOrEqual(lines.length)
      }
    })
  })
})
