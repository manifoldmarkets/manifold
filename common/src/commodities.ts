import { escapeRegExp, groupBy, sortBy, uniq } from 'lodash'

export const COMMODITIES_PATH = '/commodities'

export const COMMODITY_TOPICS = [
  'metals',
  'mining',
  'commodities',
  'oil',
  'gas-prices',
  'precious-metals',
  'gold',
  'lithium',
  'copper',
  'silver',
]

// Reviewed exceptions to topic tagging. They still pass every public-market check.
export const COMMODITY_ADDITIONS = [
  // Canadian aluminium and steel tariffs
  '0NZQInypI2',
  'I6tQI8gztE',
  'LQIAduu9SN',
  'LlALPgnShC',
  'NRRZsqyyAz',
  'Q9lcZ2Ph6c',
  'UOqP8uhnnQ',
  'ntgL5nRLdq',
  'pOlStRupOh',
  'q2q5AzNpnn',
  '5hOulPgESq',
  'CI026uq5sQ',
  'CSlO9snlEz',
  'u2L2cSzItL',
  // White Mesa, Wacker, Yichun, Resolution Copper and Wagerup
  'CRUIqd85lN',
  'EILSh2QC8U',
  'ELqIRA6N8l',
  'NchnQLhpyE',
  'O9sQp5cERA',
  'RPU2POORgp',
  'RpPd25U6A2',
  'SNSzCzdtlA',
  'dQcRnUp66q',
  'l55s8SOhUt',
  'qzslPhPuqq',
  'zRLOcNcC9L',
  'PlQQ60gnZ0',
  'U9szZPLCCP',
  'dRQUyQssQq',
  'lqZI99htI0',
  'AtC6zLZ2Rl',
  'R9uu02sCPA',
  'lnlzSuOCUA',
]

export const COMMODITY_EXCLUSIONS = [
  '00tn8hzE6d', // Tourist attraction at a gas crater
  // Airport, wedding, chess, emoji, cave, general living conditions, game item.
  'P268qAslEl',
  'npldsEZlCt',
  'QvwOcpI9i7hNbpuqTWcH',
  'QE5gLrpbp1uXxEvegraC',
  'q5EUdZS0SN',
  'N6AsIllhRq',
  'Z8shEELq0Q',
]

export type CommodityMarket = {
  id: string
  question: string
  traders: number
  prob?: number
  // Signed percentage points over seven days. Omitted for markets less than a week old.
  week?: number
  history?: string
}

export type CommoditiesData = {
  asOf: number
  markets: CommodityMarket[]
  times: number[]
  // Markets with the largest increase in opens from Browse and search.
  trending: string[]
}

// Only literal whole questions with these slots. One grid per template, one
// cell per contract. Changing a unit, place, window or qualifier breaks a match.
const templates = [
  [
    'Hafnium · unwrought',
    '$/kg',
    'Will hafnium unwrought metal price exceed # USD/kg on @?',
  ],
  [
    'Copper · Chilean cathode tariff',
    '%',
    'Will the US Section 232 tariff rate on refined copper cathode from Chile exceed #% on @?',
  ],
  [
    'Copper · imported cathode tariff',
    '%',
    'Will the US Section 232 tariff rate on imported refined copper cathode exceed #% on @?',
  ],
  [
    'Copper · LME 30-day average',
    '$/t',
    'Will the LME copper cash settlement average over the 30 days ending @ exceed # USD/t?',
  ],
  [
    'Tin · LME 30-day average',
    '$/t',
    'Will the LME tin cash settlement average over the 30 days ending @ exceed # USD/t?',
  ],
  [
    'Rhenium · Rotterdam APR',
    '$/kg',
    'Will APR (ammonium perrhenate) Rotterdam price exceed # USD/kg on @?',
  ],
  [
    'Rhenium · global output',
    'thousand kg',
    'Will global primary rhenium production exceed # thousand kg in the year ending December YYYY?',
  ],
  [
    'Rhenium · US consumption',
    'thousand kg',
    'Will US rhenium apparent consumption exceed # thousand kg in the year ending December YYYY?',
  ],
  [
    'Rhenium · Chinese imports',
    'thousand kg',
    'Will China rhenium imports exceed # thousand kg in the year ending December YYYY?',
  ],
  [
    'Rhenium · US net import reliance',
    '%',
    'Will US rhenium net import reliance exceed #% in the year ending December YYYY?',
  ],
  [
    'Aluminum · Canadian tariff',
    '%',
    'Will the US Section 232 tariff rate on Canadian primary aluminum exceed #% on @?',
  ],
  [
    'Steel · US import tariff',
    '%',
    'Will US Section 232 base tariff rate on steel mill product imports exceed # percent on @?',
  ],
  [
    'Samarium · Western metal',
    '$/kg',
    'Will Sm metal (Western) spot price exceed # USD/kg on @?',
  ],
  [
    'Samarium · Rotterdam oxide',
    '$/kg',
    'Will Sm2O3 Western (CIF Rotterdam) spot price exceed # USD/kg on @?',
  ],
  [
    'Samarium · Western magnets',
    '$/kg',
    'Will Sm2Co17 sintered magnet (Western) commercial price exceed # USD/kg on @?',
  ],
  [
    'Samarium oxide · White Mesa',
    'tonnes',
    'Will Energy Fuels White Mesa Sm2O3 production exceed # tonnes in YYYY?',
  ],
  [
    'Zirconium · Chinese sponge',
    '$/kg',
    'Will China ex-works zirconium sponge spot price exceed # USD/kg on @?',
  ],
  [
    'Zirconium · Chinese oxychloride',
    '$/t',
    'Will China ZOC (zirconium oxychloride) price exceed # USD/t on @?',
  ],
  [
    'Graphite · natural flake',
    '$/t',
    'Will natural flake graphite concentrate (FOB China, +80 mesh) spot price exceed # USD/t on @?',
  ],
  [
    'Graphite · coated spherical',
    '$/t',
    'Will China coated spherical graphite (battery grade) exceed # USD/t on @?',
  ],
  [
    'Graphite · synthetic anode',
    '$/t',
    'Will synthetic graphite active anode material (AAM) China spot price exceed # USD/t on @?',
  ],
  [
    'Graphite · Chinese output',
    'kt',
    'Will China natural graphite mine production for YYYY exceed # kt?',
  ],
  [
    'Petroleum needle coke · China',
    '$/t',
    'Will premium petroleum needle coke spot price (China) exceed # USD/t on @?',
  ],
  [
    'Polysilicon · China',
    'kt',
    'Will China polysilicon production for YYYY exceed # kt?',
  ],
  [
    'Polysilicon · Wacker Chemie',
    'kt',
    'Will Wacker Chemie polysilicon production for YYYY exceed # kt?',
  ],
  [
    'Uranium · Cameco realized price',
    '$/lb',
    'Will Cameco YYYY realized uranium price exceed # USD/lb?',
  ],
  [
    'Oil · global peak production',
    '',
    'Will global peak oil production occur before YYYY?',
  ],
  [
    'US gasoline · regular',
    '$/gal',
    'Will the US average regular gasoline price exceed # USD/gal on @?',
  ],
  [
    'Oil · WTI spot',
    '$/barrel',
    'Will the WTI Cushing spot price exceed # USD/barrel on @?',
  ],
] as const

const months =
  'January February March April May June July August September October November December'.split(
    ' '
  )
const patterns = templates.map(([label, unit, template]) => ({
  label,
  unit,
  match: new RegExp(
    '^' +
      escapeRegExp(template)
        .replace('#', '(?<level>[1-9][0-9]{0,8}(?:\\.[0-9]{1,4})?)')
        .replace(
          '@',
          '(?<month>' +
            months.join('|') +
            ') (?<day>[1-9]|[12][0-9]|3[01]), YYYY'
        )
        .replace('YYYY', '(?<year>20[0-9]{2})') +
      '$'
  ),
}))

export function commodityPoint(market: CommodityMarket) {
  if (market.prob === undefined) return
  for (const { label, unit, match } of patterns) {
    const groups = match.exec(market.question)?.groups
    if (!groups) continue
    const { month, day, year, level } = groups
    const time = Date.UTC(
      Number(year),
      month ? months.indexOf(month) : 0,
      Number(day ?? 1)
    )
    if (day && new Date(time).getUTCDate() !== Number(day)) return
    const date = month
      ? month.slice(0, 3) + ' ' + day + ', ' + year
      : unit
      ? year
      : 'Before ' + year
    return { market, label, unit, time, date, level: Number(level ?? 0) }
  }
  return undefined
}

export function commoditySeries(markets: CommodityMarket[]) {
  const byLabel = groupBy(
    markets.flatMap((m) => commodityPoint(m) ?? []),
    (p) => p.label
  )
  return templates.flatMap(([label, unit]) => {
    const points = sortBy(byLabel[label] ?? [], ['time', 'level'])
    // Ambiguous cells stay in the full list, never pick a winner by accident.
    const cells = Object.values(
      groupBy(points, (p) => p.time + '-' + p.level)
    ).flatMap((group) => (group.length === 1 ? group : []))
    if (cells.length < 2) return []
    return [
      {
        label,
        unit,
        cells,
        dates: uniq(cells.map((p) => p.date)),
        levels: sortBy(uniq(cells.map((p) => p.level))),
      },
    ]
  })
}
export type CommoditySeries = ReturnType<typeof commoditySeries>[number]

export const weeklyMovers = (markets: CommodityMarket[]) =>
  sortBy(
    markets.filter(
      (m) =>
        m.prob !== undefined &&
        m.week !== undefined &&
        Number.isFinite(m.week) &&
        Math.abs(m.week) >= 1
    ),
    (m) => -Math.abs(m.week ?? 0),
    (m) => -m.traders,
    (m) => m.id
  )
