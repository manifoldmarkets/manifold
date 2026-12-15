import { SEARCH_TOPICS_TO_SUBTOPICS } from 'common/topics'
import { HOME_TAB_GROUP_IDS, HOME_TABS } from './home-config'
import { HOME_TAB_KEYS } from './home-types'
import {
  featuredDecisions,
  HomeCandidate,
  isHomeMove,
  isPersonalQuestion,
  isSameStory,
  pickFeatured,
  pickMovers,
  pickTab,
  SimilarityLookup,
} from './select-home'
import { personalQuestionCases } from './select-home.fixtures'

const market = (
  id: string,
  fields: Partial<HomeCandidate> = {}
): HomeCandidate => ({
  id,
  tradersToday: 10,
  tradersTotal: 30,
  pushedUp: false,
  importanceScore: 0,
  dailyScore: 0,
  dayChange: 0.05,
  freshnessScore: 0,
  outcomeType: 'BINARY',
  tabKeys: ['politics'],
  ...fields,
})
const ids = (markets: HomeCandidate[]) => markets.map((c) => c.id)
const unrelated: SimilarityLookup = () => undefined
const stories =
  (...pairs: string[]): SimilarityLookup =>
  (a, b) =>
    pairs.includes([a, b].sort().join('-')) ? 0.7 : undefined
const many = Array.from({ length: 16 }, (_, i) =>
  market(String(i).padStart(2, '0'), { outcomeType: 'PERP' })
)

it.each(personalQuestionCases)(
  'classifies "%s" as personal = %s',
  (question, personal) => {
    expect(isPersonalQuestion(question)).toBe(personal)
  }
)

describe('same story', () => {
  it('matches at 0.70 and above only', () => {
    expect(isSameStory('a', 'b', () => 0.69999)).toBe(false)
    expect(isSameStory('a', 'b', () => 0.7)).toBe(true)
    expect(isSameStory('a', 'b', () => 0.9)).toBe(true)
  })

  it('never matches missing embeddings or non-finite scores', () => {
    expect(isSameStory('a', 'b', unrelated)).toBe(false)
    expect(isSameStory('a', 'b', () => NaN)).toBe(false)
    expect(isSameStory('a', 'b', () => Infinity)).toBe(false)
  })
})

describe('featured', () => {
  it('requires both minimums, including for pushed markets, before filling', () => {
    const candidates = [
      market('too few today', {
        tradersToday: 9,
        importanceScore: 100,
        pushedUp: true,
      }),
      market('too few total', {
        tradersToday: 20,
        tradersTotal: 29,
        pushedUp: true,
      }),
      market('boundary'),
      market('b'),
      market('a'),
    ]
    expect(ids(pickFeatured(candidates, unrelated))).toEqual([
      'a',
      'b',
      'boundary',
    ])
  })

  it('puts pushes first, then orders by people today, importance and id', () => {
    const candidates = [
      market('popular', { tradersToday: 80, importanceScore: 99 }),
      market('b', { tradersToday: 81 }),
      market('a', { tradersToday: 81 }),
      market('more important', { tradersToday: 81, importanceScore: 1 }),
      market('pushed', { pushedUp: true }),
    ]
    expect(ids(pickFeatured(candidates, unrelated))).toEqual([
      'pushed',
      'more important',
      'a',
    ])
    expect(candidates[0].id).toBe('popular')
  })

  it('leaves perpetuals out, even as fill, unless a mod pushed one up', () => {
    const candidates = [
      market('perp', { outcomeType: 'PERP', tradersToday: 90 }),
      market('quiet perp', {
        outcomeType: 'PERP',
        tradersToday: 0,
        importanceScore: 9,
      }),
      market('pushed perp', { outcomeType: 'PERP', pushedUp: true }),
      market('binary', { tradersToday: 20 }),
      market('fill', { tradersToday: 0 }),
    ]
    expect(ids(pickFeatured(candidates, unrelated))).toEqual([
      'pushed perp',
      'binary',
      'fill',
    ])
    expect(
      featuredDecisions(candidates, unrelated).find(
        (d) => d.market.id === 'perp'
      )?.reason
    ).toBe('perpetual')
  })

  it('continues past duplicates and compares only with accepted stories', () => {
    const candidates = ['a', 'b', 'c', 'd', 'e'].map((id) => market(id))
    expect(ids(pickFeatured(candidates, stories('a-b', 'b-c', 'c-d')))).toEqual(
      ['a', 'c', 'e']
    )
  })

  it('fills by importance and checks stories against primary and other fill picks', () => {
    const candidates = [
      market('a'),
      market('b', { tradersToday: 12, tradersTotal: 29, pushedUp: true }),
      market('c', { tradersToday: 0, importanceScore: 10 }),
      market('d', { tradersToday: 1, importanceScore: 8 }),
      market('e', { tradersToday: 2, importanceScore: 5 }),
      market('f', { tradersToday: 3, importanceScore: 1 }),
    ]
    expect(ids(pickFeatured(candidates, stories('a-c', 'd-e')))).toEqual([
      'a',
      'd',
      'f',
    ])
  })

  it('returns fewer picks when every remaining market matches', () => {
    expect(
      ids(
        pickFeatured(
          [market('a'), market('b'), market('c', { tradersToday: 9 })],
          () => 1
        )
      )
    ).toEqual(['a'])
    expect(pickFeatured([], unrelated)).toEqual([])
  })

  it('reports skips in order, with the blocking pick and any second pass', () => {
    const walk = featuredDecisions(
      [
        {
          ...market('hidden', { pushedUp: true }),
          ineligibleReason: 'hidden topic',
        },
        {
          ...market('personal', { tradersToday: 1, importanceScore: 100 }),
          ineligibleReason: 'personal question',
        },
        market('a'),
        market('b'),
        market('c', { tradersToday: 9 }),
      ],
      stories('a-b')
    )
    expect(
      walk.map(({ market, reason, fill }) => [market.id, reason, fill])
    ).toEqual([
      ['hidden', 'hidden topic', false],
      ['a', undefined, false],
      ['b', 'same story as a', false],
      ['c', 'below threshold', false],
      ['personal', 'personal question', false],
      ['c', undefined, true],
    ])
  })
})

describe('moving today', () => {
  it.each([0.35 - 0.3, 0.3 - 0.35])(
    'accepts a five-point change of %s',
    (change) => {
      expect(isHomeMove(change)).toBe(true)
    }
  )

  it('requires a finite move of at least five points in either direction', () => {
    const changes = [0, undefined, NaN, Infinity, 0.0499, -0.0499, 0.05, -0.05]
    const candidates = changes.map((dayChange, i) =>
      market(String(i), { dayChange, dailyScore: 100 - i })
    )
    expect(ids(pickMovers(candidates, [], unrelated))).toEqual(['6', '7'])
  })

  it('requires ten total, excludes featured ids even with no embeddings and ranks by daily score', () => {
    const featured = market('top', { dailyScore: 100 })
    const candidates = [
      featured,
      market('small', { tradersTotal: 9, dailyScore: 90 }),
      market('popular', {
        tradersToday: 80,
        dailyScore: 1,
        importanceScore: 50,
      }),
      market('boundary', { tradersToday: 0, tradersTotal: 10, dailyScore: 5 }),
    ]
    expect(ids(pickMovers(candidates, [featured], unrelated))).toEqual([
      'boundary',
      'popular',
    ])
  })

  it('skips stories matching featured and other movers and stops at four', () => {
    expect(
      ids(pickMovers(many, [market('f')], stories('00-f', '01-02')))
    ).toEqual(['01', '03', '04', '05'])
  })
})

describe('tabs', () => {
  it('uses the specified order, labels and hub links', () => {
    expect(HOME_TAB_KEYS.map((key) => HOME_TABS[key])).toEqual([
      { label: 'Trending' },
      { label: 'Sports', hubHref: '/sports' },
      { label: 'AI' },
      { label: 'Politics', hubHref: '/election' },
      { label: 'Culture' },
      { label: 'Tech & Science' },
      { label: 'Business' },
      { label: 'Perpetuals', hubHref: '/perps' },
    ])
  })

  it('uses every group, splitting technology and leaving out Fun', () => {
    const groups = (topic: string, include = (_name: string) => true) =>
      SEARCH_TOPICS_TO_SUBTOPICS[topic]
        .filter(({ name }) => include(name))
        .flatMap((s) => s.groupIds)
    const tech = '💻 Technology'
    expect(HOME_TAB_GROUP_IDS.sports).toEqual(groups('🏟️ Sports'))
    expect(HOME_TAB_GROUP_IDS.politics).toEqual(groups('🗳️ Politics'))
    expect(HOME_TAB_GROUP_IDS.culture).toEqual(groups('🎬 Culture'))
    expect(HOME_TAB_GROUP_IDS.ai).toEqual(groups(tech, (name) => name === 'AI'))
    expect(HOME_TAB_GROUP_IDS.business).toEqual([
      ...groups('💵 Business'),
      ...groups(tech, (name) => name.includes('Crypto')),
    ])
    expect(HOME_TAB_GROUP_IDS['tech-science']).toEqual([
      ...new Set(
        groups(tech, (name) => name !== 'AI' && !name.includes('Crypto'))
      ),
    ])
    const all = Object.values(HOME_TAB_GROUP_IDS).flat()
    expect(groups('🤪 Fun').some((id) => all.includes(id))).toBe(false)
  })

  it.each(['trending', 'politics'] as const)(
    'requires ten total traders in both passes of %s',
    (key) => {
      const candidates = [
        market('thin', { tradersToday: 3, tradersTotal: 9 }),
        market('fresh', {
          tradersToday: 6,
          tradersTotal: 10,
          freshnessScore: 9,
        }),
        market('active', {
          tradersToday: 3,
          tradersTotal: 10,
          importanceScore: 5,
        }),
        market('small', { tradersToday: 2, tradersTotal: 9 }),
        market('quiet', {
          tradersToday: 2,
          tradersTotal: 10,
          importanceScore: 70,
        }),
      ]
      expect(ids(pickTab(key, candidates, [], [], unrelated))).toEqual([
        'active',
        'fresh',
        'quiet',
      ])
    }
  )

  it('ranks each pass by importance and skips repeats across both passes', () => {
    const candidates = [
      market('fresh', {
        tradersToday: 8,
        freshnessScore: 9,
        importanceScore: 5,
      }),
      market('important', {
        tradersToday: 3,
        freshnessScore: 1,
        importanceScore: 8,
      }),
      market('duplicate', { freshnessScore: 8, importanceScore: 7 }),
      market('old', {
        tradersToday: 2,
        freshnessScore: 99,
        importanceScore: 10,
      }),
      market('slow', { tradersToday: 0, importanceScore: 20 }),
      market('copy', { tradersToday: 2, importanceScore: 30 }),
      market('again', { tradersToday: 1, importanceScore: 12 }),
      market('outside', { tabKeys: ['ai'], importanceScore: 100 }),
    ]
    const similar = stories('duplicate-important', 'copy-fresh', 'again-slow')
    expect(ids(pickTab('politics', candidates, [], [], similar))).toEqual([
      'important',
      'fresh',
      'slow',
      'old',
    ])
  })

  it('excludes first-screen ids only for Trending and allows multiple topic memberships', () => {
    const featured = market('f', { tabKeys: ['politics', 'ai'] })
    const mover = market('m')
    const other = market('other', { tabKeys: [] })
    const tab = (key: 'trending' | 'politics' | 'ai') =>
      ids(
        pickTab(
          key,
          [featured, mover, other],
          [featured],
          [mover],
          stories('f-other')
        )
      )
    expect(tab('trending')).toEqual(['other'])
    expect(tab('politics')).toEqual(['f', 'm'])
    expect(tab('ai')).toEqual(['f'])
  })

  it('ranks all perps by traders and importance, skipping similar perps', () => {
    const perp = (id: string, tradersToday: number, importanceScore: number) =>
      market(id, {
        outcomeType: 'PERP',
        tabKeys: [],
        tradersToday,
        tradersTotal: 2,
        importanceScore,
      })
    expect(
      ids(
        pickTab(
          'perpetuals',
          [
            market('ordinary', { tabKeys: ['perpetuals'] }),
            perp('a', 0, 100),
            perp('b', 1, 1),
            perp('c', 1, 2),
            perp('d', 2, 0),
          ],
          [],
          [],
          stories('b-c')
        )
      )
    ).toEqual(['d', 'c', 'a'])
  })

  it.each(['politics', 'trending', 'perpetuals'] as const)(
    'stops %s at 12 after skips',
    (key) => {
      const picked = pickTab(key, many, [], [], stories('00-01'))
      expect(picked).toHaveLength(12)
      expect(picked[11].id).toBe('12')
    }
  )
})
