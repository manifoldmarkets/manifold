import { aiBoardHistory, aiBoardHistoryAt } from './ai-board'
import { formatAiOdds } from './ai-hub'
import {
  CommodityMarket,
  commodityPoint,
  commoditySeries,
  weeklyMovers,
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
