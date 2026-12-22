jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({ log: { error: jest.fn() } }))
// These two modules use BigInt literals, which this Jest target can't compile.
jest.mock('common/perps/open-weight-models', () => ({
  basePermaslug: (slug: string) => slug.split(':', 1)[0],
  isCompositeSlug: (slug: string) => slug.startsWith('openrouter/'),
  isValidPermaslug: (slug: string) => /^[^/:\s]+\/[^/:\s]+$/.test(slug),
  OPEN_WEIGHT_MODELS: { 'known-lab/known-model': { open: true } },
  UNCLASSIFIED_GRACE_WINDOW_MS: 2 * 24 * 60 * 60 * 1000,
}))
jest.mock('common/perps/lab-share', () => ({
  DEFAULT_LAB_SHARE_CLASSIFICATIONS: {
    chinese: { deepseek: { evidence: 'seed' } },
    nonChinese: {},
    chineseModels: {},
    nonChineseModels: {},
  },
  authorOfPermaslug: (slug: string) => slug.split('/', 1)[0],
}))

import { AdminTodo } from 'common/admin-todo'
import { charities } from 'common/charity'
import { ENV_CONFIG } from 'common/envs/constants'
import { DAY_MS, HOUR_MS, MINUTE_MS } from 'common/util/time'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'
import { adminGetTodo, loadAdminTodo } from './admin-get-todo'
import { requiresSignedInSession } from './helpers/endpoint'

const NOW = Date.UTC(2026, 11, 22, 12)
const ago = (ms: number) => new Date(NOW - ms).toISOString()

type Rows = Record<string, unknown>[]
type Tables = Partial<
  Record<
    | 'shop_orders'
    | 'sweepstakes_prize_claims c\n'
    | 'sweepstakes s'
    | 'sweepstakes\n'
    | 'charity_giveaways'
    | 'contracts'
    | 'model_classifications'
    | 'openrouter_lab_classifications',
    Rows | Error
  >
>

// Answers each query by the table it reads first.
const fakePg = (tables: Tables) => {
  const queries: string[] = []
  const read = async (sql: string) => {
    queries.push(sql)
    const key = Object.keys(tables).find((t) => sql.includes(`from ${t}`))
    const rows = key ? tables[key as keyof Tables] : []
    if (rows instanceof Error) throw rows
    return rows ?? []
  }
  const pg = {
    manyOrNone: read,
    map: async (sql: string, _: unknown, fn: (row: any) => unknown) =>
      (await read(sql)).map(fn),
  }
  return { pg: pg as any, queries }
}

const load = (tables: Tables) => loadAdminTodo(fakePg(tables).pg, NOW)
const ids = (todo: AdminTodo) => todo.items.map((i) => i.id)

const order = (extra = {}) => ({
  item_id: 'merch-discontinued',
  status: 'PENDING_FULFILLMENT',
  created_time: ago(HOUR_MS),
  printful_order_id: '1',
  metadata: null,
  username: 'buyer',
  ...extra,
})

const perp = (extra = {}) => ({
  data: {
    question: 'BTC',
    slug: 'btc',
    creatorUsername: 'maker',
    oracleFeedId: 'btc-usd',
    oraclePrice: 1,
    oraclePriceTime: NOW - MINUTE_MS,
    maxOraclePriceAgeMs: 5 * MINUTE_MS,
    ...extra,
  },
})

const originalMode = process.env.PERP_TRADING_MODE
beforeEach(() => {
  process.env.PERP_TRADING_MODE = 'enabled'
  jest.clearAllMocks()
})
afterAll(() => {
  if (originalMode === undefined) delete process.env.PERP_TRADING_MODE
  else process.env.PERP_TRADING_MODE = originalMode
})

describe('access', () => {
  const call = (uid: string) =>
    (adminGetTodo as any)({}, { uid, creds: { kind: 'jwt' } })

  it('refuses a non-admin before reading anything', async () => {
    await expect(call('someone')).rejects.toMatchObject({ code: 403 })
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  })

  it('answers an admin, and never an API key', async () => {
    jest.mocked(createSupabaseDirectClient).mockReturnValue(fakePg({}).pg)
    await expect(call(ENV_CONFIG.adminIds[0])).resolves.toMatchObject({
      items: [],
    })
    expect(requiresSignedInSession('admin-get-todo')).toBe(true)
  })
})

it('only reads', async () => {
  const { pg, queries } = fakePg({})
  await loadAdminTodo(pg, NOW)
  expect(queries.length).toBeGreaterThan(0)
  for (const sql of queries) expect(sql.trim()).toMatch(/^select /)
})

it('is empty and complete when nothing is waiting', async () => {
  expect(await load({ contracts: [perp()] })).toEqual({
    items: [],
    openCount: 0,
    failedSources: [],
    generatedAt: NOW,
  })
})

it('names a source that fails and still lists the others', async () => {
  const todo = await load({
    shop_orders: new Error('timeout'),
    charity_giveaways: [
      { name: 'G1', prize_amount_usd: '100', close_time: ago(DAY_MS) },
    ],
  })
  expect(todo.failedSources).toEqual(['merch orders'])
  expect(ids(todo)).toEqual(['charity-giveaways-undrawn'])
  expect(log.error).toHaveBeenCalledTimes(1)
})

it('puts overdue first and leaves waiting items out of the count', async () => {
  const todo = await load({
    shop_orders: [order()],
    'sweepstakes s': [{ sweepstakes_num: 1, rank: 1, username: 'w' }],
    charity_giveaways: [
      { name: 'G1', prize_amount_usd: '100', close_time: ago(DAY_MS) },
    ],
  })
  expect(todo.items.map((i) => i.severity)).toEqual([
    'overdue',
    'todo',
    'waiting',
  ])
  expect(todo.openCount).toBe(2)
})

describe('merch', () => {
  it('is late after two days, and counts orders it does not list', async () => {
    const { items } = await load({
      shop_orders: [
        order({ created_time: ago(3 * DAY_MS), printful_order_id: null }),
        ...Array.from({ length: 9 }, () => order()),
      ],
    })
    expect(items[0]).toMatchObject({ severity: 'overdue', count: 10 })
    expect(items[0].entries).toHaveLength(6)
    expect(items[0].detail).toContain('1 order without a Printful id')
  })
})

describe('prize drawings', () => {
  it('separates closed drawings from open unannounced ones', async () => {
    const drawing = (close: number, announced: boolean) => ({
      name: 'D',
      close_time: ago(close),
      announcement_sent: announced,
    })
    const todo = await load({
      'sweepstakes\n': [
        drawing(DAY_MS, false),
        drawing(-DAY_MS, false),
        drawing(-DAY_MS, true),
      ],
    })
    expect(todo.items).toMatchObject([
      { id: 'prize-drawings-undrawn', count: 1 },
      { id: 'prize-drawings-unannounced', count: 1 },
    ])
  })

  it('totals what winners are owed', async () => {
    const claim = {
      sweepstakes_num: 3,
      rank: 1,
      prize_amount_usdc: '150',
      created_time: ago(2 * DAY_MS),
      username: 'w',
    }
    const { items } = await load({
      'sweepstakes_prize_claims c\n': [claim, claim],
    })
    expect(items).toMatchObject([
      { severity: 'overdue', title: '$300 owed to 2 prize winners' },
    ])
  })
})

it('reminds about paying a drawn giveaway without counting it', async () => {
  const giveaway = (winning_ticket_id: string | null, charity_id?: string) => ({
    name: 'G1',
    prize_amount_usd: '1000',
    close_time: ago(DAY_MS),
    winning_ticket_id,
    charity_id,
  })
  const todo = await load({
    charity_giveaways: [
      giveaway(null),
      giveaway('t1', charities[0].id),
      giveaway('t2', 'delisted-charity'),
    ],
  })
  expect(todo.items).toMatchObject([
    { id: 'charity-giveaways-undrawn', severity: 'overdue', count: 1 },
    { id: 'charity-giveaways-payment', severity: 'check', count: 2 },
  ])
  expect(todo.items[1].entries.map((e) => e.label)).toEqual([
    `${charities[0].name}: $1,000`,
    'delisted-charity: $1,000',
  ])
  expect(todo.openCount).toBe(1)
})

describe('perps', () => {
  it('lists solvency halts, stale prices and failed provider checks', async () => {
    const { items } = await load({
      contracts: [
        perp(),
        perp({ solvencyHaltTime: NOW - HOUR_MS, solvencyHaltReason: 'short' }),
        perp({ oraclePriceTime: NOW - HOUR_MS }),
        perp({
          oracleFeedHealth: {
            checkedAt: NOW,
            status: 'unavailable',
            reason: 'Provider down',
          },
        }),
      ],
    })
    expect(items).toHaveLength(1)
    expect(items[0].count).toBe(3)
    expect(items[0].entries.map((e) => e.sublabel)).toEqual([
      'Solvency halt for 1h: short',
      expect.stringContaining('price 1h old'),
      expect.stringContaining('Provider down'),
    ])
    expect(items[0].entries[0].href).toBe('/maker/btc')
  })

  it('reports an incident trading mode', async () => {
    process.env.PERP_TRADING_MODE = 'halted'
    expect(ids(await load({}))).toEqual(['perp-trading-mode'])
  })

  it('asks only for ranked models the index is waiting on', async () => {
    const model = (permaslug: string, age: number) => ({
      permaslug,
      first_ranked_at: ago(age),
    })
    const { items } = await load({
      model_classifications: [
        model('openrouter/auto', 9 * DAY_MS),
        model('known-lab/known-model', 9 * DAY_MS),
        model('new-lab/new-model', DAY_MS),
      ],
    })
    expect(items).toMatchObject([{ severity: 'todo', count: 1 }])
  })

  it('asks about ranked publishers the page can decide', async () => {
    const lab = (subject_slug: string, rankedAgo: number | null) => ({
      subject_type: 'author',
      subject_slug,
      first_ranked_at: rankedAgo == null ? null : ago(rankedAgo),
    })
    const { items } = await load({
      openrouter_lab_classifications: [
        lab('new-lab', 3 * DAY_MS),
        lab('newer-lab', HOUR_MS),
        lab('unranked-lab', null),
        // Already settled by the audited seed list, so the page hides it.
        lab('deepseek', 9 * DAY_MS),
      ],
    })
    expect(items).toMatchObject([
      { id: 'openrouter-chinese-labs', severity: 'overdue', count: 2 },
    ])
    expect(items[0].entries.map((e) => e.label)).toEqual([
      'new-lab',
      'newer-lab',
    ])
  })
})
