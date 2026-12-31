import { homeSelection, quote } from './prices'
import { canPreview, previewPolicy } from './preview-access'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Contract } from 'common/contract'
import { WEEK_MS } from 'common/util/time'
import { DEFAULT_FILTERS, MAIN_LENSES, MORE_SORTS } from '../browse-v2/lens-bar'
import {
  BrowseRequest,
  channels,
  historyPoints,
  liquidityOf,
  marketParams,
  publicMarket,
  readPage,
  searchPage,
  showMarket,
  statusOf,
} from './public-feed'
const now = Date.UTC(2026, 11, 30)
const q: BrowseRequest = {
  filters: DEFAULT_FILTERS,
  lens: 'best',
  term: '',
  topic: '',
  favorites: ['AI', 'Science'],
}
const row = {
  id: 'a',
  visibility: 'public',
  token: 'MANA',
  createdTime: now - 1,
  closeTime: now + 100,
  question: 'Will this happen?',
  groupSlugs: ['ai'],
  outcomeType: 'BINARY',
  totalLiquidity: 1000,
} as Contract

test('topic shortcuts have group IDs and For you only scopes followed topics', () => {
  for (const ids of Object.values(channels))
    assert.match(ids, /^[A-Za-z0-9_,-]+$/)
  assert.equal(
    marketParams({ ...q, lens: 'for-you' }).gids,
    channels.AI + ',' + channels.Science
  )
  assert.equal(
    marketParams({ ...q, topic: 'Commodities' }).gids,
    channels.Commodities
  )
  assert.equal(marketParams(q).gids, undefined)
})
test('Browse sort, type, status and liquidity map to the app API without enrollment', () => {
  for (const l of MAIN_LENSES)
    assert.equal(marketParams({ ...q, lens: l.key }).sort, l.sort)
  for (const l of MORE_SORTS)
    assert.equal(marketParams({ ...q, lens: l.key }).sort, l.key)
  const params = marketParams({
    ...q,
    lens: 'new',
    filters: { status: 'closing-week', liquidity: 1000, contractType: 'POLL' },
  })
  assert.equal(params.sportsDiscovery, 'new')
  assert.equal(params.filter, 'closing-week')
  assert.equal(params.liquidity, 1000)
  assert.equal(params.contractType, 'POLL')
  assert.equal(
    marketParams({ ...q, lens: 'new', term: 'x' }).sportsDiscovery,
    undefined
  )
  assert.equal('discoveryVariant' in params, false)
  assert.equal('enableSemanticSearch' in params, false)
})
test('private, malformed and excluded rows never become visible, including in saved results', () => {
  assert.ok(publicMarket(row))
  for (const fields of [
    { visibility: 'unlisted' },
    { outcomeType: 'POLL', options: [] },
    { outcomeType: 'POLL', creatorId: 'creator' },
    { visibility: 'private' },
    { deleted: true },
    { token: 'CASH' },
    { groupSlugs: ['nsfw'] },
    { groupSlugs: ['test'] },
    { question: ' ' },
    { closeTime: Infinity },
    { id: '?' },
  ]) {
    assert.ok(!publicMarket({ ...row, ...fields } as Contract))
  }
})
test('expiry and explicit status operate independently of hub folding', () => {
  assert.equal(statusOf(row, now), 'Open')
  assert.equal(showMarket(row, q, now + 100), false)
  assert.equal(
    statusOf({ ...row, isResolved: true } as Contract, now),
    'Resolved'
  )
  assert.ok(
    showMarket(
      row,
      { ...q, filters: { ...DEFAULT_FILTERS, status: 'closed' } },
      now + 100
    )
  )
  const perp = { ...row, outcomeType: 'PERP' } as Contract
  assert.ok(!showMarket(perp, q, now))
  assert.ok(
    showMarket(
      perp,
      { ...q, filters: { ...DEFAULT_FILTERS, showHubMarkets: true } },
      now
    )
  )
  assert.ok(
    showMarket(
      perp,
      { ...q, filters: { ...DEFAULT_FILTERS, contractType: 'PERP' } },
      now
    )
  )
})
test('liquidity uses per-answer values and the established perp pool', () => {
  assert.equal(liquidityOf(row), 1000)
  assert.equal(
    liquidityOf({ ...row, totalLiquidity: NaN } as Contract),
    undefined
  )
  assert.equal(
    liquidityOf({
      ...row,
      mechanism: 'cpmm-multi-2',
      answers: [{}, {}],
    } as Contract),
    500
  )
  assert.equal(
    liquidityOf({
      ...row,
      mechanism: 'perp',
      poolLong: 55,
      poolShort: 65,
    } as Contract),
    120
  )
})
test('history excludes invalid prices and sorts only observed points', () => {
  const p = (delta: number, probAfter: number) => ({
    createdTime: now + delta,
    probAfter,
  })
  assert.deepEqual(
    historyPoints(
      [
        p(-1, 0.1),
        p(1, 0.2),
        p(-100, 0.5),
        p(-WEEK_MS - 1, 0.4),
        null,
        p(-2, 1.3),
        p(-3, NaN),
      ],
      now
    ),
    [
      { time: now - 100, price: 0.5 },
      { time: now - 1, price: 0.1 },
    ]
  )
})
test('public, DEV, saved and cursor requests stay anonymous and preserve ordering', async (t) => {
  const responses = [
    Array.from({ length: 36 }, (_, i) => ({
      ...row,
      id: 'r' + i,
      sportsDiscoveryFiltered: i === 35,
    })),
    [
      { ...row, id: 'a' },
      { ...row, id: 'b' },
      { ...row, id: 'c', visibility: 'unlisted' },
    ],
  ]
  const urls: URL[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(init.credentials, 'omit')
    assert.equal(init.referrerPolicy, 'no-referrer')
    assert.equal(init.method ?? 'GET', 'GET')
    urls.push(url)
    return Response.json(responses.shift())
  })
  const signal = new AbortController().signal
  const first = await readPage(
    'public',
    marketParams({ ...q, lens: 'new' }),
    { offset: 0 },
    signal
  )
  assert.equal(first.next?.sportsDiscoveryCursor, row.createdTime + ':r35')
  assert.equal(urls[0].hostname, 'api.manifold.markets')
  const saved = await readPage('dev', marketParams(q), { offset: 0 }, signal, [
    'b',
    'a',
    'c',
  ])
  assert.deepEqual(
    saved.items.map((m) => m.id),
    ['b', 'a']
  )
  assert.deepEqual(urls[1].searchParams.getAll('ids[]'), ['b', 'a', 'c'])
  assert.equal(urls[1].hostname, 'api.dev.manifold.markets')
})

test('Home uses credible binary prices, ranks eligible leads and separates movers', () => {
  const sample = (id: string, traders: number, day: number) =>
    ({
      ...row,
      id,
      mechanism: 'cpmm-1',
      closeTime: now + WEEK_MS,
      createdTime: now - WEEK_MS,
      uniqueBettorCount: 350,
      uniqueBettorCountDay: traders,
      pool: { YES: 50, NO: 50 },
      p: 0.5,
      probChanges: { day, week: 0, month: 0 },
    } as Contract)
  const quiet = sample('quiet', 4, 0)
  const popular = sample('popular', 60, 0.1)
  const mover = sample('mover', 25, -0.3)
  const invalid = { ...popular, id: 'broken', p: NaN } as Contract
  assert.equal(quote(invalid, now), undefined)
  assert.equal(quote(mover, now)?.change, -30)
  const { lead, movers, explore } = homeSelection(
    [quiet, mover, invalid, popular],
    now
  )
  assert.equal(lead, popular)
  assert.deepEqual(movers, [mover])
  assert.deepEqual(explore, [quiet, invalid])
  assert.equal(homeSelection([quiet], now).lead, quiet)
  assert.equal(homeSelection([invalid], now).lead, undefined)
})
test('the Vercel production target cannot opt into the preview', () => {
  const initial = process.env.VERCEL_ENV
  try {
    process.env.VERCEL_ENV = 'production'
    assert.equal(canPreview(), false)
    process.env.VERCEL_ENV = 'preview'
    assert.equal(canPreview(), true)
  } finally {
    if (initial === undefined) delete process.env.VERCEL_ENV
    else process.env.VERCEL_ENV = initial
  }
})

test('a query uses relevance, retains explicit scopes and leaves For you', () => {
  const userSearch = marketParams({ ...q, lens: 'for-you', term: 'AI' })
  assert.equal(userSearch.sort, 'score')
  assert.equal(userSearch.gids, undefined)
  assert.equal(
    marketParams({ ...q, lens: 'new', topic: 'AI', term: 'models' }).gids,
    channels.AI
  )
  assert.equal('enableSemanticSearch' in userSearch, false)
})

test('category reads use the selected host, native pagination and public results', async (t) => {
  const urls: URL[] = []
  const pages = [
    [{ id: '1', username: 'Alice', name: 'Alice', bio: '', lastBetTime: 1 }],
    {
      lite: [
        { id: '2', slug: 'economics', name: 'Economics', totalMembers: 13 },
      ],
    },
    [
      { id: '3', slug: 'welcome', visibility: 'public', title: 'Welcome' },
      { id: '4', visibility: 'unlisted' },
    ],
    { lite: null },
  ]
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    urls.push(url)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.referrerPolicy, 'no-referrer')
    assert.equal(init.method ?? 'GET', 'GET')
    assert.equal(init.redirect, 'error')
    return Response.json(pages.shift())
  })
  const signal = new AbortController().signal
  const users = await searchPage('dev', 'users', 'a', 20, signal)
  const topics = await searchPage('public', 'topics', 'econ', 40, signal)
  const posts = await searchPage('public', 'posts', 'welcome', 0, signal)
  assert.equal(users[0].path, '/Alice')
  assert.equal(urls[0].hostname, 'api.dev.manifold.markets')
  assert.equal(urls[0].searchParams.get('page'), '1')
  assert.equal(topics[0].path, '/topic/economics')
  assert.equal(urls[1].searchParams.get('offset'), '40')
  assert.equal(urls[1].searchParams.get('type'), 'lite')
  assert.equal(posts[0].path, '/post/welcome')
  assert.equal(posts[1].excluded, true)
  assert.equal(urls[2].pathname, '/v0/get-posts')
  await assert.rejects(searchPage('dev', 'topics', 'x', 0, signal))
})

test('preview documents restrict external connections to specific read paths', () => {
  const policy = previewPolicy()
  assert.ok(policy.includes("form-action 'none'"))
  assert.ok(policy.includes('https://api.dev.manifold.markets/search-users'))
  assert.ok(policy.includes('https://api.manifold.markets/v0/bets'))
  for (const item of policy.split(';')[0].split(' ').slice(2)) {
    const path = new URL(item).pathname
    if (new URL(item).protocol.startsWith('ws')) {
      assert.equal(path, '/ws')
      continue
    }
    assert.ok(
      [
        '/v0/bets',
        '/users/by-id/balance',
        '/v0/get-posts',
        '/search-groups',
        '/search-users',
        '/search-markets-full',
        '/markets-by-ids',
        '/v0/bet-points',
      ].includes(path)
    )
  }
})
