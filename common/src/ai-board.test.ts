import { sum, uniq } from 'lodash'
import {
  AI_BOARD_BANDS,
  AI_BOARD_ITEMS,
  AI_BOARD_MIN_ANSWER_TRADERS,
  AI_BOARD_MIN_TRADERS,
  AI_BOARD_SET_IDS,
  AI_BOARD_SET_ITEMS,
  AI_BOARD_SET_WHEN,
  AI_BOARD_THEMES,
  AiBoardAnswer,
  AiBoardItemConfig,
  AiBoardMarket,
  AiHubBoardItem,
  aiBoardBand,
  aiBoardColumns,
  aiBoardCounts,
  aiBoardEnoughTraders,
  aiBoardFrameTimes,
  aiBoardFrameYearsAgo,
  aiBoardHistory,
  aiBoardHistoryAt,
  aiBoardItems,
  aiBoardMonthLabel,
  aiBoardRound,
  aiBoardTrail,
  aiBoardViewAt,
  readAiBoardItem,
} from './ai-board'
import {
  AI_AGI_MARKET_IDS,
  AI_SERIES_CREATOR_IDS,
  AI_SERIES_MARKET_IDS,
  formatAiOdds,
} from './ai-hub'
import { randomStringRegex } from './util/random'

const DAY = 24 * 60 * 60 * 1000
const utc = (year: number, month: number, day = 1) =>
  Date.UTC(year, month - 1, day)
const NOW = utc(2026, 12, 6)
const TIMES = aiBoardFrameTimes(NOW)
const frameOf = (year: number, month: number) => {
  const frame = TIMES.indexOf(utc(year, month))
  if (frame < 0) throw new Error(`no frame for ${year}-${month}`)
  return frame
}

const PICKED: AiBoardItemConfig = {
  key: 'test-picked',
  label: 'Do a thing',
  when: 'by 2030',
  theme: 'science',
  marketId: 'picked0001',
}
const SET_ITEM: AiBoardItemConfig = {
  key: 'test-set',
  label: 'Do another thing',
  when: AI_BOARD_SET_WHEN,
  theme: 'medicine',
  marketId: AI_BOARD_SET_IDS.medicine,
  answer: 'A cancer vaccine is approved',
}

const binary = (over: Partial<AiBoardMarket> = {}): AiBoardMarket => ({
  id: PICKED.marketId,
  slug: 'do-a-thing',
  question: 'Will AI do a thing by 2030?',
  creatorId: 'someone',
  creatorUsername: 'someone',
  createdTime: utc(2023, 5, 10),
  closeTime: utc(2030, 1, 1),
  visibility: 'public',
  deleted: false,
  token: 'MANA',
  outcomeType: 'BINARY',
  mechanism: 'cpmm-1',
  traders: 40,
  prob: 0.62,
  ...over,
})

const answer = (over: Partial<AiBoardAnswer> = {}): AiBoardAnswer => ({
  id: 'answer0001',
  text: SET_ITEM.answer ?? '',
  prob: 0.2,
  traders: 9,
  ...over,
})
const setMarket = (over: Partial<AiBoardMarket> = {}): AiBoardMarket => ({
  id: AI_BOARD_SET_IDS.medicine,
  slug: 'which-medical-firsts',
  question: 'Which of these will happen by the end of 2030?',
  creatorId: AI_SERIES_CREATOR_IDS[0],
  creatorUsername: 'ManifoldAI',
  createdTime: utc(2026, 12, 10),
  closeTime: utc(2031, 1, 1),
  visibility: 'public',
  deleted: false,
  token: 'MANA',
  outcomeType: 'MULTIPLE_CHOICE',
  mechanism: 'cpmm-multi-2',
  traders: 30,
  shouldAnswersSumToOne: false,
  answers: [answer(), answer({ id: 'answer0002', text: 'Something else' })],
  ...over,
})

const item = (over: Partial<AiHubBoardItem> = {}): AiHubBoardItem => ({
  key: 'k',
  label: 'Do a thing',
  when: 'by 2030',
  theme: 'science',
  contractId: 'c',
  question: 'Will AI do a thing by 2030?',
  slug: 'do-a-thing',
  creatorUsername: 'someone',
  traders: 40,
  createdTime: utc(2023, 5, 10),
  status: 'open',
  prob: 0.62,
  ...over,
})

describe('the list', () => {
  const prod = aiBoardItems('PROD')

  it('names every item once and prices it from its own market', () => {
    expect(uniq(prod.map((c) => c.key))).toHaveLength(prod.length)
    const picked = prod.filter((c) => c.answer === undefined)
    expect(picked.length).toBeGreaterThanOrEqual(60)
    expect(uniq(picked.map((c) => c.marketId))).toHaveLength(picked.length)
    for (const c of prod) expect(c.key).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  })

  it('keeps labels short, and says when', () => {
    const themes = AI_BOARD_THEMES.map((t) => t.key)
    for (const c of prod) {
      expect(c.label.length).toBeGreaterThan(3)
      expect(c.label.length).toBeLessThanOrEqual(56)
      expect(c.label).toBe(c.label.trim())
      // Verb first, no full stop: it reads as a line of a to-do list.
      expect(c.label).toMatch(/^[A-Z]/)
      expect(c.label).not.toMatch(/[.?!]$/)
      expect(c.when).toMatch(/^(by|before|in) /)
      expect(themes).toContain(c.theme)
    }
  })

  it('gives every theme something to show', () => {
    for (const { key } of AI_BOARD_THEMES)
      expect(prod.filter((c) => c.theme === key).length).toBeGreaterThan(2)
  })

  it('keeps the picked markets and the sets apart', () => {
    const setIds = Object.values(AI_BOARD_SET_IDS)
    expect(uniq(setIds)).toHaveLength(setIds.length)
    for (const id of setIds) {
      expect(id).toMatch(randomStringRegex)
      expect(id).toHaveLength(10)
    }
    // No id does two jobs on the page.
    const taken = [...Object.values(AI_SERIES_MARKET_IDS), ...AI_AGI_MARKET_IDS]
    for (const id of setIds) expect(taken).not.toContain(id)
    for (const c of prod)
      expect(setIds.includes(c.marketId)).toBe(c.answer !== undefined)
  })

  it('names each answer of a set once', () => {
    for (const set of Object.keys(AI_BOARD_SET_IDS)) {
      const answers = AI_BOARD_SET_ITEMS.filter((i) => i.set === set).map((i) =>
        i.answer.normalize('NFKC').trim().toLowerCase()
      )
      expect(uniq(answers)).toHaveLength(answers.length)
    }
    for (const i of AI_BOARD_SET_ITEMS) expect(i.answer).toBe(i.answer.trim())
  })

  it('reads only the sets off the live site', () => {
    const dev = aiBoardItems('DEV')
    expect(dev.every((c) => c.answer !== undefined)).toBe(true)
    expect(dev).toHaveLength(AI_BOARD_SET_ITEMS.length)
    // The tests run as the live site.
    expect(AI_BOARD_ITEMS).toEqual(prod)
  })
})

describe('readAiBoardItem: a picked yes/no market', () => {
  it('shows the odds of an open market with enough traders', () => {
    expect(readAiBoardItem(PICKED, binary())).toEqual({
      key: 'test-picked',
      label: 'Do a thing',
      when: 'by 2030',
      theme: 'science',
      contractId: PICKED.marketId,
      question: 'Will AI do a thing by 2030?',
      slug: 'do-a-thing',
      creatorUsername: 'someone',
      traders: 40,
      createdTime: utc(2023, 5, 10),
      closeTime: utc(2030, 1, 1),
      status: 'open',
      prob: 0.62,
    })
  })

  it('rounds the odds to a hundredth of a percent', () => {
    const at = (prob: number) => readAiBoardItem(PICKED, binary({ prob }))?.prob
    expect(at(0.123456789)).toBe(0.1235)
    expect(at(0.99996)).toBe(1)
    expect(at(0.00004)).toBe(0)
    expect(at(0.5)).toBe(0.5)
  })

  it('never rounds the odds across a line the page draws', () => {
    const at = (prob: number) => readAiBoardItem(PICKED, binary({ prob }))?.prob
    // Just under "likely", just under a toss-up, under 1% and over 99%.
    expect(at(0.69996)).toBe(0.6999)
    expect(at(0.29996)).toBe(0.2999)
    expect(at(0.009996)).toBe(0.0099)
    expect(at(0.99004)).toBe(0.9901)
    // And on the line it stays on the line.
    expect(at(0.7)).toBe(0.7)
    expect(at(0.3)).toBe(0.3)
    expect(at(0.01)).toBe(0.01)
    expect(at(0.99)).toBe(0.99)
  })

  it('shows no odds below the trader floor', () => {
    const at = (traders: number) => readAiBoardItem(PICKED, binary({ traders }))
    expect(at(AI_BOARD_MIN_TRADERS)?.status).toBe('open')
    const thin = at(AI_BOARD_MIN_TRADERS - 1)
    expect(thin?.status).toBe('waiting')
    expect(thin?.prob).toBeUndefined()
    expect(at(NaN)?.status).toBe('waiting')
  })

  it('reads YES as done and NO as missed, with the day', () => {
    const resolutionTime = utc(2025, 7, 21)
    const yes = readAiBoardItem(
      PICKED,
      binary({ resolution: 'YES', resolutionTime, prob: 0.99 })
    )
    expect(yes?.status).toBe('done')
    expect(yes?.resolvedTime).toBe(resolutionTime)
    expect(yes?.prob).toBeUndefined()
    const no = readAiBoardItem(
      PICKED,
      binary({ resolution: 'NO', resolutionTime, traders: 3 })
    )
    expect(no?.status).toBe('missed')
    expect(no?.resolvedTime).toBe(resolutionTime)
  })

  it('drops a market resolved any other way', () => {
    const resolutionTime = utc(2025, 7, 21)
    for (const resolution of ['CANCEL', 'MKT', 'yes', ''])
      expect(
        readAiBoardItem(PICKED, binary({ resolution, resolutionTime }))
      ).toBeUndefined()
    // Resolved, with no day to put on it.
    expect(
      readAiBoardItem(PICKED, binary({ resolution: 'YES' }))
    ).toBeUndefined()
    expect(
      readAiBoardItem(
        PICKED,
        binary({ resolution: 'YES', resolutionTime: NaN })
      )
    ).toBeUndefined()
  })

  it('drops a market that cannot be shown', () => {
    expect(readAiBoardItem(PICKED, undefined)).toBeUndefined()
    const bad: Partial<AiBoardMarket>[] = [
      { id: 'another001' },
      { deleted: true },
      { visibility: 'unlisted' },
      { visibility: 'private' },
      { token: 'CASH' },
      { outcomeType: 'MULTIPLE_CHOICE' },
      { outcomeType: 'PSEUDO_NUMERIC' },
      { mechanism: 'cpmm-multi-1' },
      { mechanism: 'none' },
      { createdTime: NaN },
      { prob: undefined },
      { prob: NaN },
      { prob: 1.2 },
      { prob: -0.1 },
    ]
    for (const over of bad)
      expect(readAiBoardItem(PICKED, binary(over))).toBeUndefined()
  })

  it('never reads a picked item from an answer, or a set id as yes/no', () => {
    expect(
      readAiBoardItem({ ...PICKED, answer: 'Yes' }, binary())
    ).toBeUndefined()
    const { answer: _, ...noAnswer } = SET_ITEM
    expect(
      readAiBoardItem(noAnswer, binary({ id: SET_ITEM.marketId }))
    ).toBeUndefined()
  })

  it('leaves out a close time that is not one', () => {
    const read = readAiBoardItem(PICKED, binary({ closeTime: undefined }))
    expect(read && 'closeTime' in read).toBe(false)
  })
})

describe('readAiBoardItem: an answer of a set', () => {
  it('shows the answer once the market and the answer have traders', () => {
    const read = readAiBoardItem(SET_ITEM, setMarket())
    expect(read).toMatchObject({
      key: 'test-set',
      contractId: AI_BOARD_SET_IDS.medicine,
      answerId: 'answer0001',
      answerText: 'A cancer vaccine is approved',
      status: 'open',
      prob: 0.2,
      when: AI_BOARD_SET_WHEN,
    })
    // A picked market has no answer to name.
    const picked = readAiBoardItem(PICKED, binary())
    expect(picked && 'answerId' in picked).toBe(false)
    expect(picked && 'answerText' in picked).toBe(false)
  })

  it('asks the same floors of a price whether it is today’s or a past one', () => {
    expect(aiBoardEnoughTraders(AI_BOARD_MIN_TRADERS)).toBe(true)
    expect(aiBoardEnoughTraders(AI_BOARD_MIN_TRADERS - 1)).toBe(false)
    expect(
      aiBoardEnoughTraders(AI_BOARD_MIN_TRADERS, AI_BOARD_MIN_ANSWER_TRADERS)
    ).toBe(true)
    expect(
      aiBoardEnoughTraders(
        AI_BOARD_MIN_TRADERS,
        AI_BOARD_MIN_ANSWER_TRADERS - 1
      )
    ).toBe(false)
    expect(
      aiBoardEnoughTraders(
        AI_BOARD_MIN_TRADERS - 1,
        AI_BOARD_MIN_ANSWER_TRADERS
      )
    ).toBe(false)
    expect(aiBoardEnoughTraders(NaN)).toBe(false)
  })

  it('waits for both floors', () => {
    const at = (traders: number, answerTraders: number) =>
      readAiBoardItem(
        SET_ITEM,
        setMarket({ traders, answers: [answer({ traders: answerTraders })] })
      )?.status
    expect(at(AI_BOARD_MIN_TRADERS, AI_BOARD_MIN_ANSWER_TRADERS)).toBe('open')
    expect(at(AI_BOARD_MIN_TRADERS - 1, 14)).toBe('waiting')
    expect(at(200, AI_BOARD_MIN_ANSWER_TRADERS - 1)).toBe('waiting')
    expect(at(200, NaN)).toBe('waiting')
  })

  it('reads only a house account, in the shape of a set', () => {
    const bad: Partial<AiBoardMarket>[] = [
      { creatorId: 'someone' },
      { shouldAnswersSumToOne: true },
      { shouldAnswersSumToOne: undefined },
      { outcomeType: 'BINARY', mechanism: 'cpmm-1', prob: 0.5 },
      { outcomeType: 'MULTIPLE_CHOICE', mechanism: 'cpmm-1' },
      { outcomeType: 'DATE' },
      { visibility: 'unlisted' },
      { token: 'CASH' },
      { answers: undefined },
      { answers: [] },
    ]
    for (const over of bad)
      expect(readAiBoardItem(SET_ITEM, setMarket(over))).toBeUndefined()
    // Both kinds of independent multiple choice are a set.
    for (const mechanism of ['cpmm-multi-1', 'cpmm-multi-2'])
      expect(readAiBoardItem(SET_ITEM, setMarket({ mechanism }))?.status).toBe(
        'open'
      )
    // A creator list of its own, as the dev site has.
    expect(
      readAiBoardItem(SET_ITEM, setMarket({ creatorId: 'dev-house' }), [
        'dev-house',
      ])?.status
    ).toBe('open')
  })

  it('finds its answer by its words, and only if there is exactly one', () => {
    const text = SET_ITEM.answer ?? ''
    const withAnswers = (answers: AiBoardAnswer[]) =>
      readAiBoardItem(SET_ITEM, setMarket({ answers }))
    expect(withAnswers([answer({ text: `  ${text} ` })])?.answerId).toBe(
      'answer0001'
    )
    // A no-break space where a space was typed.
    expect(
      withAnswers([answer({ text: text.replace(' ', ' ') })])?.answerId
    ).toBe('answer0001')
    expect(withAnswers([answer({ text: text.toUpperCase() })])).toBeUndefined()
    expect(withAnswers([answer({ text: `${text}!` })])).toBeUndefined()
    expect(
      withAnswers([answer(), answer({ id: 'answer0009' })])
    ).toBeUndefined()
  })

  it('reads the answer, not the market, for how it ended', () => {
    const resolutionTime = utc(2028, 3, 2)
    const withAnswer = (over: Partial<AiBoardAnswer>) =>
      readAiBoardItem(SET_ITEM, setMarket({ answers: [answer(over)] }))
    const yes = withAnswer({ resolution: 'YES', resolutionTime })
    expect(yes?.status).toBe('done')
    expect(yes?.resolvedTime).toBe(resolutionTime)
    expect(withAnswer({ resolution: 'NO', resolutionTime })?.status).toBe(
      'missed'
    )
    expect(withAnswer({ resolution: 'CANCEL', resolutionTime })).toBeUndefined()
    expect(withAnswer({ resolution: 'YES' })).toBeUndefined()
    expect(withAnswer({ prob: undefined })).toBeUndefined()
    // The whole set was cancelled with this answer still open.
    expect(
      readAiBoardItem(
        SET_ITEM,
        setMarket({ resolution: 'CANCEL', resolutionTime })
      )
    ).toBeUndefined()
  })

  it('dates an answer added later from the day it was added', () => {
    const opened = utc(2026, 12, 10)
    const added = utc(2027, 12, 1)
    const withAnswer = (createdTime: number | undefined) =>
      readAiBoardItem(
        SET_ITEM,
        setMarket({ createdTime: opened, answers: [answer({ createdTime })] })
      )
    expect(withAnswer(added)?.createdTime).toBe(added)
    // There from the start, stamped a moment before the market, or with no
    // time at all: as old as the market.
    expect(withAnswer(opened)?.createdTime).toBe(opened)
    expect(withAnswer(opened - 1000)?.createdTime).toBe(opened)
    expect(withAnswer(undefined)?.createdTime).toBe(opened)
    expect(withAnswer(NaN)?.createdTime).toBe(opened)

    // Wound back to before it was added, it had not been asked, and the
    // price it opened at does not reach back there.
    const late = withAnswer(added)
    if (!late) throw new Error('no item')
    const times = [utc(2027, 1, 1), utc(2027, 11, 1), utc(2028, 1, 1)]
    const history = aiBoardHistory(times, late, [null, null, null], 0.25)
    expect(aiBoardHistoryAt(history, 0)).toBeUndefined()
    expect(aiBoardHistoryAt(history, 1)).toBeUndefined()
    expect(aiBoardHistoryAt(history, 2)).toBe(0.25)
    expect(aiBoardViewAt({ ...late, history }, times, 0)).toEqual({
      kind: 'unasked',
    })
    expect(aiBoardViewAt({ ...late, history }, times, 1)).toEqual({
      kind: 'unasked',
    })
  })
})

describe('the slider', () => {
  it('stops at the start of every month since January 2023', () => {
    expect(TIMES[0]).toBe(utc(2023, 1))
    expect(TIMES[TIMES.length - 1]).toBe(utc(2026, 12))
    expect(TIMES).toHaveLength(48)
    TIMES.forEach((t, i) => {
      const date = new Date(t)
      expect(date.getUTCDate()).toBe(1)
      expect(date.getUTCHours()).toBe(0)
      expect(date.getUTCFullYear()).toBe(2023 + Math.floor(i / 12))
      expect(date.getUTCMonth()).toBe(i % 12)
    })
  })

  it('adds a month the moment it starts, and never one ahead', () => {
    expect(aiBoardFrameTimes(utc(2027, 1) - 1)).toHaveLength(48)
    expect(aiBoardFrameTimes(utc(2027, 1))).toHaveLength(49)
    expect(aiBoardFrameTimes(utc(2023, 1))).toEqual([utc(2023, 1)])
    expect(aiBoardFrameTimes(utc(2022, 12, 31))).toEqual([])
    expect(aiBoardFrameTimes(NaN)).toEqual([])
  })

  it('jumps back whole years', () => {
    expect(aiBoardFrameYearsAgo(TIMES, 1)).toBe(frameOf(2025, 12))
    expect(aiBoardFrameYearsAgo(TIMES, 2)).toBe(frameOf(2024, 12))
    expect(aiBoardFrameYearsAgo(TIMES, 3)).toBe(frameOf(2023, 12))
    expect(aiBoardFrameYearsAgo(TIMES, 4)).toBeUndefined()
    expect(aiBoardFrameYearsAgo([], 1)).toBeUndefined()
    // Half a year is six whole months; a third of one is not a month.
    expect(aiBoardFrameYearsAgo(TIMES, 0.5)).toBe(frameOf(2026, 6))
    expect(aiBoardFrameYearsAgo(TIMES, 0.3)).toBeUndefined()
  })

  it('names a month by the UTC calendar', () => {
    expect(aiBoardMonthLabel(utc(2025, 7, 21))).toBe('July 2025')
    expect(aiBoardMonthLabel(utc(2026, 1) - 1)).toBe('December 2025')
    expect(aiBoardMonthLabel(utc(2023, 1))).toBe('January 2023')
    expect(aiBoardMonthLabel(NaN)).toBe('')
  })
})

describe('aiBoardHistory', () => {
  const created = utc(2023, 5, 10)
  // The odds a packed history holds at each of the board's times.
  const read = (history: string, times = TIMES) =>
    times.map((_, frame) => aiBoardHistoryAt(history, frame))

  it('has nothing before the market opened', () => {
    const history = read(
      aiBoardHistory(
        TIMES,
        { createdTime: created },
        TIMES.map(() => 0.4),
        0.5
      )
    )
    expect(history.slice(0, frameOf(2023, 6))).toEqual(
      TIMES.slice(0, frameOf(2023, 6)).map(() => undefined)
    )
    expect(history[frameOf(2023, 6)]).toBe(0.4)
  })

  it('stands at the opening price until the first trade', () => {
    const probs = TIMES.map((t) => (t >= utc(2023, 9) ? 0.337 : null))
    const history = read(
      aiBoardHistory(TIMES, { createdTime: created }, probs, 0.5)
    )
    expect(history[frameOf(2023, 6)]).toBe(0.5)
    expect(history[frameOf(2023, 8)]).toBe(0.5)
    expect(history[frameOf(2023, 9)]).toBe(0.337)
    // With no opening price given there is nothing to stand at.
    const bare = read(aiBoardHistory(TIMES, { createdTime: created }, probs))
    expect(bare[frameOf(2023, 8)]).toBeUndefined()
    expect(bare[frameOf(2023, 9)]).toBe(0.337)
  })

  it('has nothing from the day it resolved', () => {
    const resolvedTime = utc(2025, 7, 21)
    const history = read(
      aiBoardHistory(
        TIMES,
        { createdTime: created, resolvedTime },
        TIMES.map(() => 0.9)
      )
    )
    expect(history[frameOf(2025, 7)]).toBe(0.9)
    expect(history[frameOf(2025, 8)]).toBeUndefined()
    expect(history[TIMES.length - 1]).toBeUndefined()
    // Resolved on the first of a month: that month already shows the end.
    const onTheFirst = read(
      aiBoardHistory(
        TIMES,
        { createdTime: created, resolvedTime: utc(2025, 8) },
        TIMES.map(() => 0.9)
      )
    )
    expect(onTheFirst[frameOf(2025, 8)]).toBeUndefined()
    expect(onTheFirst[frameOf(2025, 7)]).toBe(0.9)
  })

  it('keeps only prices that are prices', () => {
    const six = [1, 2, 3, 4, 5, 6]
    const history = aiBoardHistory(
      six,
      { createdTime: 0 },
      [NaN, 1.4, -0.2, undefined, 0, 1],
      Infinity
    )
    expect(read(history, six)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      1,
    ])
    expect(
      read(aiBoardHistory([1, 2], { createdTime: 0 }, [], 0.25), [1, 2])
    ).toEqual([0.25, 0.25])
  })

  it('packs two characters a month, to a tenth of a percent', () => {
    const history = aiBoardHistory(
      [1, 2, 3, 4, 5],
      { createdTime: 2 },
      [0.5, 0, 0.0004, 0.9996, 0.12345]
    )
    expect(history).toBe('..0000rs3f')
    expect(history).toHaveLength(10)
    expect(read(history, [1, 2, 3, 4, 5])).toEqual([undefined, 0, 0, 1, 0.123])
    // Every price there is survives the trip.
    for (let thousandths = 0; thousandths <= 1000; thousandths++) {
      const packed = aiBoardHistory([1], { createdTime: 0 }, [
        thousandths / 1000,
      ])
      expect(packed).toHaveLength(2)
      expect(aiBoardHistoryAt(packed, 0)).toBe(thousandths / 1000)
    }
  })

  it('never moves a price across a line the page draws', () => {
    const packed = (prob: number) =>
      aiBoardHistoryAt(aiBoardHistory([1], { createdTime: 0 }, [prob]), 0)
    expect(packed(0.6999)).toBe(0.699)
    expect(packed(0.2999)).toBe(0.299)
    expect(packed(0.0099)).toBe(0.009)
    expect(packed(0.9901)).toBe(0.991)
    expect(aiBoardRound(0.6999, 1000)).toBe(699)
    expect(aiBoardRound(0.7, 1000)).toBe(700)

    // Every price reads the same after the trip: the same column, and "<1%"
    // or ">99%" exactly when it did before.
    const says = (prob: number) => {
      const odds = formatAiOdds(prob)
      return [
        aiBoardBand({ kind: 'open', prob }),
        odds === '<1%' || odds === '>99%' ? odds : '',
      ]
    }
    for (let n = 0; n <= 20_000; n++) {
      const prob = n / 20_000
      const back = packed(prob)
      if (back === undefined) throw new Error(`no price for ${prob}`)
      expect([prob, says(back)]).toEqual([prob, says(prob)])
      expect(Math.abs(back - prob)).toBeLessThanOrEqual(0.001)
      // Today's odds, rounded finer, keep to the same rule.
      const today = aiBoardRound(prob, 1e4) / 1e4
      expect([prob, says(today)]).toEqual([prob, says(prob)])
    }
  })

  it('reads nothing from a history that is not one', () => {
    expect(aiBoardHistoryAt(undefined, 0)).toBeUndefined()
    expect(aiBoardHistoryAt('', 0)).toBeUndefined()
    expect(aiBoardHistoryAt('0a', 1)).toBeUndefined()
    expect(aiBoardHistoryAt('0a', -1)).toBeUndefined()
    expect(aiBoardHistoryAt('0a', 0.5)).toBeUndefined()
    expect(aiBoardHistoryAt('0', 0)).toBeUndefined()
    // Past 100%, or not digits at all.
    expect(aiBoardHistoryAt('zz', 0)).toBeUndefined()
    expect(aiBoardHistoryAt('rt', 0)).toBeUndefined()
    expect(aiBoardHistoryAt('A1', 0)).toBeUndefined()
    expect(aiBoardHistoryAt(' 1', 0)).toBeUndefined()
    expect(aiBoardHistoryAt('-1', 0)).toBeUndefined()
  })
})

describe('aiBoardViewAt', () => {
  const history = aiBoardHistory(
    TIMES,
    { createdTime: utc(2023, 5, 10) },
    TIMES.map((t) => (t < utc(2024, 1) ? 0.25 : 0.6))
  )

  it('shows today when no frame is given', () => {
    expect(aiBoardViewAt(item(), TIMES)).toEqual({ kind: 'open', prob: 0.62 })
    expect(aiBoardViewAt(item({ status: 'waiting' }), TIMES)).toEqual({
      kind: 'waiting',
    })
    expect(
      aiBoardViewAt(item({ status: 'done', resolvedTime: NOW - DAY }), TIMES)
    ).toEqual({ kind: 'done' })
    expect(
      aiBoardViewAt(item({ status: 'missed', resolvedTime: NOW - DAY }), TIMES)
    ).toEqual({ kind: 'missed' })
    // Open with no price is not shown as 0%.
    expect(aiBoardViewAt(item({ prob: undefined }), TIMES)).toEqual({
      kind: 'waiting',
    })
    // A frame the board does not have.
    expect(aiBoardViewAt(item({ history }), TIMES, 999)).toEqual({
      kind: 'open',
      prob: 0.62,
    })
  })

  it('is not asked before its market opened', () => {
    const open = item({ history })
    expect(aiBoardViewAt(open, TIMES, frameOf(2023, 5))).toEqual({
      kind: 'unasked',
    })
    expect(aiBoardViewAt(open, TIMES, 0)).toEqual({ kind: 'unasked' })
    expect(aiBoardViewAt(open, TIMES, frameOf(2023, 6))).toEqual({
      kind: 'open',
      prob: 0.25,
    })
    expect(aiBoardViewAt(open, TIMES, frameOf(2026, 12))).toEqual({
      kind: 'open',
      prob: 0.6,
    })
  })

  it('shows a finished item as it stood before it finished', () => {
    const resolvedTime = utc(2025, 7, 21)
    const done = item({
      status: 'done',
      prob: undefined,
      resolvedTime,
      history: aiBoardHistory(
        TIMES,
        { createdTime: utc(2023, 5, 10), resolvedTime },
        TIMES.map(() => 0.8)
      ),
    })
    expect(aiBoardViewAt(done, TIMES, frameOf(2025, 7))).toEqual({
      kind: 'open',
      prob: 0.8,
    })
    expect(aiBoardViewAt(done, TIMES, frameOf(2025, 8))).toEqual({
      kind: 'done',
    })
    expect(aiBoardViewAt(done, TIMES, frameOf(2023, 2))).toEqual({
      kind: 'unasked',
    })
    const missed = { ...done, status: 'missed' as const }
    expect(aiBoardViewAt(missed, TIMES, frameOf(2026, 1))).toEqual({
      kind: 'missed',
    })
  })

  it('has no odds where it has no history', () => {
    expect(aiBoardViewAt(item(), TIMES, frameOf(2024, 6))).toEqual({
      kind: 'waiting',
    })
    expect(
      aiBoardViewAt(item({ history: '' }), TIMES, frameOf(2024, 6))
    ).toEqual({ kind: 'waiting' })
    // An item with no odds today shows none in the past, whatever it holds.
    expect(
      aiBoardViewAt(
        item({ status: 'waiting', history }),
        TIMES,
        frameOf(2024, 6)
      )
    ).toEqual({ kind: 'waiting' })
  })

  it('shows a finished item with no history as it ended, with no odds before', () => {
    // A market with too few traders gets no history, resolved or not.
    const thin = item({
      status: 'done',
      prob: undefined,
      resolvedTime: utc(2025, 7, 21),
      history: undefined,
    })
    expect(aiBoardViewAt(thin, TIMES, frameOf(2025, 7))).toEqual({
      kind: 'waiting',
    })
    expect(aiBoardViewAt(thin, TIMES, frameOf(2025, 8))).toEqual({
      kind: 'done',
    })
    expect(aiBoardViewAt(thin, TIMES)).toEqual({ kind: 'done' })
    expect(aiBoardTrail(thin, TIMES, NOW)).toEqual([
      { time: utc(2025, 7, 21), prob: 1 },
    ])
  })

  it('never shows a stored price outside 0 to 1', () => {
    // "zz" would be 129.5%.
    const odd = item({ history: TIMES.map(() => 'zz').join('') })
    expect(aiBoardViewAt(odd, TIMES, frameOf(2024, 6))).toEqual({
      kind: 'waiting',
    })
  })
})

describe('bands', () => {
  it('splits open items at 70% and 30%', () => {
    const band = (prob: number) => aiBoardBand({ kind: 'open', prob })
    expect(band(1)).toBe('likely')
    expect(band(0.7)).toBe('likely')
    expect(band(0.6999)).toBe('tossup')
    expect(band(0.5)).toBe('tossup')
    expect(band(0.3)).toBe('tossup')
    expect(band(0.2999)).toBe('longshot')
    expect(band(0)).toBe('longshot')
  })

  it('names every other state after itself', () => {
    for (const kind of ['done', 'missed', 'waiting', 'unasked'] as const)
      expect(aiBoardBand({ kind })).toBe(kind)
  })

  it('orders each band the way it reads best', () => {
    const items = [
      item({ key: 'long', prob: 0.07 }),
      item({ key: 'long-2', prob: 0.2 }),
      item({ key: 'missed-old', status: 'missed', resolvedTime: utc(2024, 1) }),
      item({ key: 'toss', prob: 0.5 }),
      item({ key: 'waiting', status: 'waiting', prob: undefined }),
      item({ key: 'done-old', status: 'done', resolvedTime: utc(2024, 10) }),
      item({ key: 'likely', prob: 0.96 }),
      item({ key: 'done-new', status: 'done', resolvedTime: utc(2026, 8) }),
      item({ key: 'likely-2', prob: 0.71 }),
      item({
        key: 'missed-new',
        status: 'missed',
        resolvedTime: utc(2026, 11),
      }),
      item({ key: 'toss-2', prob: 0.3 }),
    ]
    const keys = (entries: { item: AiHubBoardItem }[]) =>
      entries.map((e) => e.item.key)
    const columns = aiBoardColumns(items, TIMES)
    // The newest first.
    expect(keys(columns.done)).toEqual(['done-new', 'done-old'])
    expect(keys(columns.missed)).toEqual(['missed-new', 'missed-old'])
    // The surest first.
    expect(keys(columns.likely)).toEqual(['likely', 'likely-2'])
    expect(keys(columns.tossup)).toEqual(['toss', 'toss-2'])
    // The wildest first.
    expect(keys(columns.longshot)).toEqual(['long', 'long-2'])
    expect(keys(columns.waiting)).toEqual(['waiting'])
    expect(columns.unasked).toEqual([])
    expect(columns.likely[0].view).toEqual({ kind: 'open', prob: 0.96 })
    // The same columns whatever order the items came in.
    expect(aiBoardColumns([...items].reverse(), TIMES)).toEqual(columns)
  })

  it('breaks a tie on odds by traders, then by name', () => {
    const items = [
      item({ key: 'b', prob: 0.5, traders: 20 }),
      item({ key: 'a', prob: 0.5, traders: 20 }),
      item({ key: 'c', prob: 0.5, traders: 90 }),
    ]
    expect(aiBoardColumns(items, TIMES).tossup.map((e) => e.item.key)).toEqual([
      'c',
      'a',
      'b',
    ])
  })

  it('moves an item between bands as the slider moves', () => {
    const created = utc(2024, 3, 3)
    const resolvedTime = utc(2026, 8, 2)
    const probs = TIMES.map((t) =>
      t < utc(2025, 1) ? 0.12 : t < utc(2026, 1) ? 0.45 : 0.9
    )
    const done = item({
      key: 'mover',
      status: 'done',
      prob: undefined,
      createdTime: created,
      resolvedTime,
      history: aiBoardHistory(
        TIMES,
        { createdTime: created, resolvedTime },
        probs
      ),
    })
    const later = item({ key: 'later', createdTime: utc(2026, 11, 20) })
    const bandAt = (frame?: number) => {
      const columns = aiBoardColumns([done, later], TIMES, frame)
      return AI_BOARD_BANDS.find((band) =>
        columns[band].some((e) => e.item.key === 'mover')
      )
    }
    expect(bandAt(frameOf(2024, 1))).toBe('unasked')
    expect(bandAt(frameOf(2024, 6))).toBe('longshot')
    expect(bandAt(frameOf(2025, 6))).toBe('tossup')
    expect(bandAt(frameOf(2026, 6))).toBe('likely')
    expect(bandAt(frameOf(2026, 9))).toBe('done')
    expect(bandAt()).toBe('done')
    // The ones not asked yet, the next to be asked first.
    expect(
      aiBoardColumns([later, done], TIMES, frameOf(2023, 6)).unasked.map(
        (e) => e.item.key
      )
    ).toEqual(['mover', 'later'])
  })

  it('counts every item once at every moment', () => {
    const resolvedTime = utc(2025, 7, 21)
    const flat = (prob: number, createdTime: number, end?: number) =>
      aiBoardHistory(
        TIMES,
        { createdTime, resolvedTime: end },
        TIMES.map(() => prob)
      )
    const items = [
      item({
        key: 'done',
        status: 'done',
        prob: undefined,
        resolvedTime,
        createdTime: utc(2023, 1, 1),
        history: flat(0.2, utc(2023, 1, 1), resolvedTime),
      }),
      item({
        key: 'likely',
        prob: 0.9,
        createdTime: utc(2024, 3, 3),
        history: flat(0.5, utc(2024, 3, 3)),
      }),
      item({
        key: 'new',
        prob: 0.1,
        createdTime: utc(2026, 11, 20),
        history: flat(0.1, utc(2026, 11, 20)),
      }),
      item({ key: 'waiting', status: 'waiting', prob: undefined }),
    ]
    expect(aiBoardCounts(items, TIMES)).toEqual({
      done: 1,
      likely: 1,
      tossup: 0,
      longshot: 1,
      waiting: 1,
      missed: 0,
      unasked: 0,
    })
    expect(aiBoardCounts(items, TIMES, frameOf(2024, 1))).toEqual({
      done: 0,
      likely: 0,
      tossup: 0,
      longshot: 1,
      waiting: 1,
      missed: 0,
      unasked: 2,
    })
    expect(aiBoardCounts(items, TIMES, frameOf(2025, 8))).toEqual({
      done: 1,
      likely: 0,
      tossup: 1,
      longshot: 0,
      waiting: 1,
      missed: 0,
      unasked: 1,
    })
    TIMES.forEach((_, frame) =>
      expect(sum(Object.values(aiBoardCounts(items, TIMES, frame)))).toBe(
        items.length
      )
    )
    expect(aiBoardCounts([], TIMES).done).toBe(0)
  })

  it('lists every band once', () => {
    expect(uniq(AI_BOARD_BANDS)).toHaveLength(7)
    const columns = aiBoardColumns([], TIMES)
    expect(Object.keys(columns).sort()).toEqual([...AI_BOARD_BANDS].sort())
  })
})

describe('aiBoardTrail', () => {
  it('runs from the first month with odds to today', () => {
    const created = utc(2026, 9, 15)
    const open = item({
      createdTime: created,
      history: aiBoardHistory(
        TIMES,
        { createdTime: created },
        TIMES.map(() => 0.4)
      ),
    })
    expect(aiBoardTrail(open, TIMES, NOW)).toEqual([
      { time: utc(2026, 10), prob: 0.4 },
      { time: utc(2026, 11), prob: 0.4 },
      { time: utc(2026, 12), prob: 0.4 },
      { time: NOW, prob: 0.62 },
    ])
  })

  it('ends a finished item where it finished', () => {
    const created = utc(2026, 9, 15)
    const resolvedTime = utc(2026, 11, 6)
    const history = aiBoardHistory(
      TIMES,
      { createdTime: created, resolvedTime },
      TIMES.map(() => 0.4)
    )
    const done = item({
      status: 'done',
      prob: undefined,
      createdTime: created,
      resolvedTime,
      history,
    })
    expect(aiBoardTrail(done, TIMES, NOW)).toEqual([
      { time: utc(2026, 10), prob: 0.4 },
      { time: utc(2026, 11), prob: 0.4 },
      { time: resolvedTime, prob: 1 },
    ])
    expect(
      aiBoardTrail({ ...done, status: 'missed' }, TIMES, NOW).pop()
    ).toEqual({ time: resolvedTime, prob: 0 })
  })

  it('is empty for an item with no odds', () => {
    expect(
      aiBoardTrail(item({ status: 'waiting', prob: undefined }), TIMES, NOW)
    ).toEqual([])
    // Without the past, only today.
    expect(aiBoardTrail(item(), [], NOW)).toEqual([{ time: NOW, prob: 0.62 }])
  })
})
