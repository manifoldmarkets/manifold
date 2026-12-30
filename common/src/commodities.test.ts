import { aiBoardHistory, aiBoardHistoryAt } from './ai-board'
import { formatAiOdds } from './ai-hub'
import {
  CommodityMarket,
  commodityPoint,
  commoditySeries,
  weeklyMovers,
  sideOdds,
  commodityHeadlines,
  comparableLevels,
  defaultLevel,
  levelLabel,
  matchCommodityMarkets,
} from './commodities'

const question =
  'Will hafnium unwrought metal price exceed 4000 USD/kg on June 30, 2027?'
const row = (id: string, q = question): CommodityMarket => ({
  id,
  question: q,
  prob: 0.4912,
  traders: 3,
})

describe('commodity series', () => {
  it.each([
    [question, 'Jun 30, 2027', 4000, '$/kg'],
    [
      'Will the US Section 232 tariff rate on refined copper cathode from Chile exceed 9.5% on December 31, 2028?',
      'Dec 31, 2028',
      9.5,
      '%',
    ],
    [
      'Will the LME copper cash settlement average over the 30 days ending April 30, 2027 exceed 13225 USD/t?',
      'Apr 30, 2027',
      13225,
      '$/t',
    ],
    [
      'Will China polysilicon production for 2026 exceed 1500 kt?',
      '2026',
      1500,
      'kt',
    ],
    [
      'Will global peak oil production occur before 2031?',
      'Before 2031',
      0,
      '',
    ],
    [
      'Will natural flake graphite concentrate (FOB China, +80 mesh) spot price exceed 400 USD/t on December 31, 2026?',
      'Dec 31, 2026',
      400,
      '$/t',
    ],
  ])('reads %s', (q, date, level, unit) => {
    expect(commodityPoint(row('x', String(q)))).toMatchObject({
      date,
      level,
      unit,
    })
  })

  it.each([
    'prefix ' + question,
    question + ' extra',
    question.replace('kg', 't'),
    question.replace('4000', '4e3'),
    question.replace('June 30', 'February 29'),
    question.replace('?', ''),
    question.replace('exceed', 'reach'),
  ])('rejects %s', (q) => {
    expect(commodityPoint(row('x', q))).toBeUndefined()
  })

  it('keeps only unique cells in order and never smooths the prices', () => {
    const low = { ...row('low', question.replace('4000', '2000')), prob: 0.1 }
    const high = row('high', question.replace('4000', '6500'))
    const later = row('later', question.replace('June 30', 'December 31'))
    const rows = [
      later,
      high,
      low,
      row('a'),
      row('b'),
      { ...row('none'), prob: undefined },
    ]
    const [s] = commoditySeries(rows)
    expect(s.levels).toEqual([2000, 4000, 6500])
    expect(s.cells.map((c) => c.market)).toEqual([low, high, later])
    expect(rows).toHaveLength(6)
    expect(commoditySeries([low])).toEqual([])
  })
  it('separates similarly worded contracts and never puts choices in a series', () => {
    const q =
      'Will the US Section 232 tariff rate on imported refined copper cathode exceed 9.5% on December 31, 2027?'
    expect(
      commoditySeries([
        row('a', q),
        row(
          'b',
          q
            .replace(
              'imported refined copper cathode',
              'refined copper cathode from Chile'
            )
            .replace('2027', '2028')
        ),
      ])
    ).toEqual([])
    expect(commodityPoint({ ...row('c'), prob: undefined })).toBeUndefined()
  })
  it('ranks by absolute change and keeps thin, falling markets', () => {
    const prices = [
      { ...row('a'), week: 5, traders: 90 },
      { ...row('b'), week: -6, traders: 1 },
      { ...row('c'), week: NaN },
      row('d'),
    ]
    expect(weeklyMovers(prices).map((m) => m.id)).toEqual(['b', 'a'])
  })
  it('keeps the bounds and distinguishes pre-creation from the opening price', () => {
    const h = aiBoardHistory(
      [1, 2, 3, 4],
      { createdTime: 2 },
      [null, null, 0.0099, 0.9901],
      0.5
    )
    expect(aiBoardHistoryAt(h, 0)).toBeUndefined()
    expect([1, 2, 3].map((i) => formatAiOdds(aiBoardHistoryAt(h, i)!))).toEqual(
      ['50%', '<1%', '>99%']
    )
  })
})

describe('commodity explorer', () => {
  it('compares the same level, preferring the most dates then the middle level', () => {
    const q = (level: number, year: number) =>
      row(
        level + '-' + year,
        question.replace('4000', String(level)).replace('2027', String(year))
      )
    const prices = [2000, 4000, 6500].flatMap((l) => [q(l, 2027), q(l, 2028)])
    const [full] = commoditySeries(prices)
    expect(comparableLevels(full)).toEqual([2000, 4000, 6500])
    expect(defaultLevel(full)).toBe(4000)
    const [longer] = commoditySeries([...prices, q(6500, 2029)])
    expect(defaultLevel(longer)).toBe(6500)
    const [sparse] = commoditySeries([q(2000, 2027), q(4000, 2028)])
    expect(defaultLevel(sparse)).toBeUndefined()
  })
  it('keeps zero as the sentinel for dates without levels', () => {
    const [peak] = commoditySeries(
      [2027, 2029].map((y) =>
        row(
          String(y),
          'Will global peak oil production occur before ' + y + '?'
        )
      )
    )
    expect(defaultLevel(peak)).toBe(0)
    expect(levelLabel(9.5, '%')).toBe('9.5%')
    expect(levelLabel(4000, '$/kg')).toBe('$4,000/kg')
    expect(levelLabel(25, 'thousand kg')).toBe('25 thousand kg')
  })
  it('never gives edited or ambiguous markets a headline', () => {
    const gold = row('a', 'Gold above $6k in 2026?')
    expect(commodityHeadlines([gold])[0].market).toBe(gold)
    expect(commodityHeadlines([gold, { ...gold, id: 'b' }])).toEqual([])
    expect(
      commodityHeadlines([{ ...gold, question: gold.question + ' or later' }])
    ).toEqual([])
  })
  it('matches shorthand names, numbers and multiple terms without grouping unknown questions', () => {
    const sm = row(
      'sm',
      'Will Sm metal (Western) spot price exceed 100 USD/kg on December 31, 2026?'
    )
    const list = [row('hf'), sm, row('other', 'Araxá exceeds 2,000?')]
    expect(matchCommodityMarkets(list, 'samarium 2026')).toEqual([sm])
    expect(matchCommodityMarkets(list, 'hafnium $4,000')).toEqual([list[0]])
    expect(matchCommodityMarkets(list, 'araxa 2000')).toEqual([list[2]])
    expect(matchCommodityMarkets(list, ' ')).toBe(list)
  })
})
it.each([
  [0.125, '13%', '87%'],
  [0, '<1%', '>99%'],
  [0.99, '99%', '1%'],
  [0.999, '>99%', '<1%'],
  [0.01, '1%', '99%'],
] as const)('shows complementary prices for %s', (prob, yes, no) => {
  expect(sideOdds(prob, 'YES')).toBe(yes)
  expect(sideOdds(prob, 'NO')).toBe(no)
})
