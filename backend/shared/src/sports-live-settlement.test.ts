// The 10s live football poller (pollAndStoreLiveScores) resolves finished
// matches in the same pass as the 15-minute sports-resolve backstop. A market
// whose settlement throws is mana not paid out, so it ERRORs by contract ID,
// saying whether the resolution had committed, rather than ending in a quiet,
// successful tick. The database, the provider and the resolution are stubbed.
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  isProd: () => false,
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  revalidateStaticProps: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/users', () => ({ broadcastUserUpdates: jest.fn() }))
jest.mock('shared/sports-goal-annotations', () => ({
  annotateScoreChanges: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('shared/resolve-market-helpers', () => ({
  resolveMarketHelper: jest.fn(),
}))
jest.mock('shared/tiptap', () => ({}))
jest.mock('shared/supabase/contracts', () => ({}))
jest.mock('shared/txn/run-txn', () => ({}))
jest.mock('shared/supabase/liquidity', () => ({}))
jest.mock('shared/update-group-contracts-internal', () => ({}))
jest.mock('shared/websockets/helpers', () => ({}))
jest.mock('shared/complete-quest-internal', () => ({}))
jest.mock('shared/notifications/create-new-contract-notif', () => ({}))
jest.mock('shared/notifications/create-new-contract-comment-notif', () => ({}))
jest.mock('shared/helpers/embeddings', () => ({}))
jest.mock('shared/publish-sports-live-score', () => ({
  publishSportsLiveScore: jest.fn().mockResolvedValue(undefined),
}))

import { FDMatch, WORLD_CUP_2026 } from 'common/sports'
import { User } from 'common/user'
import { log } from './monitoring/log'
import { resolveMarketHelper } from './resolve-market-helpers'
import { pollAndStoreLiveScores } from './sports-markets'
import { createSupabaseDirectClient } from './supabase/init'
import { getUser } from './utils'

const config = WORLD_CUP_2026
const match = (id: number) =>
  ({
    id,
    status: 'FINISHED',
    utcDate: '2026-07-01T18:00:00Z',
    homeTeam: { name: 'Brazil' },
    awayTeam: { name: 'Argentina' },
    score: {
      winner: 'HOME_TEAM',
      duration: 'REGULAR',
      fullTime: { home: 2, away: 1 },
    },
  } as unknown as FDMatch)
const market = (id: string, eventId: string) => ({
  id,
  question: `Who wins ${id}?`,
  sportsEventId: eventId,
  answers: [
    { id: `${id}-home`, text: 'Brazil' },
    { id: `${id}-away`, text: 'Argentina' },
  ],
})

let error: jest.SpyInstance
// Each market's stored resolution, as the race check reads it, with its
// payout split when it has one.
let stored: Record<string, string | null> = {}
let storedSplits: Record<string, Record<string, number>> = {}
// The two markets' IDs: the alert tracker is the module's, so a test that
// needs a market with no history uses new ones.
let ids = ['m1', 'm2']
// A clock that moves 5s a read, and only forward, so the football-data
// throttle's 3.5s gap between calls never waits.
let clock = Date.now()
beforeEach(() => {
  stored = {}
  storedSplits = {}
  ids = ['m1', 'm2']
  jest.spyOn(Date, 'now').mockImplementation(() => (clock += 5_000))
  jest.clearAllMocks()
  error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
  jest.spyOn(log, 'warn').mockImplementation(() => undefined)
  jest.spyOn(log, 'info').mockImplementation(() => undefined)
  jest.mocked(getUser).mockResolvedValue({ id: 'sports' } as User)
  const markets = () => [market(ids[0], 'fd-1'), market(ids[1], 'fd-2')]
  const pg = {
    oneOrNone: jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('count(*)')) return { count: '1' }
      if (sql.includes('select resolution,'))
        return {
          resolution: stored[params[0] as string] ?? null,
          resolutions: storedSplits[params[0] as string] ?? null,
        }
      const found = markets().find((m) => m.id === params[0])
      return found
        ? {
            data: {
              ...found,
              mechanism: 'cpmm-multi-2',
              outcomeType: 'MULTIPLE_CHOICE',
            },
            importance_score: null,
          }
        : null
    }),
    manyOrNone: jest.fn(async (sql: string) =>
      sql.includes('select data from contracts')
        ? markets().map((data) => ({ data }))
        : []
    ),
    none: jest.fn().mockResolvedValue(undefined),
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => ({ matches: [match(1), match(2)] }),
  } as Response)
})
afterEach(() => jest.restoreAllMocks())

it('ERRORs for each finished market that fails to settle, saying whether its resolution committed (round 4)', async () => {
  jest
    .mocked(resolveMarketHelper)
    // m1: a deadlock rolled its payout back.
    .mockImplementationOnce(async () => {
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
    })
    // m2: paid, then a step after the commit failed.
    .mockImplementationOnce(async (_c, _r, _u, _args, onState) => {
      onState?.('started')
      onState?.('committed')
      throw new Error('revalidation timed out')
    })
  const result = await pollAndStoreLiveScores(config, 'key')
  expect(result).toEqual({ updated: 0, resolved: 0, polled: true })
  const lines = error.mock.calls.map((c) => c[0] as string)
  expect(lines).toHaveLength(2)
  expect(lines[0]).toContain(
    `[sports-resolve] WC: m1 ("Who wins m1?") finished but didn't settle (it failed before its resolution committed; the next run tries again): deadlock detected`
  )
  expect(lines[1]).toContain(
    `[sports-resolve] WC: m2 ("Who wins m2?") resolved, but a step after its resolution committed failed: revalidation timed out`
  )
  expect(error.mock.calls[0][1]).toMatchObject({ contractId: 'm1' })
  expect(error.mock.calls[1][1]).toMatchObject({ contractId: 'm2' })
})

it('stays quiet when every finished market settles', async () => {
  jest.mocked(resolveMarketHelper).mockResolvedValue({
    contract: {} as never,
  })
  const result = await pollAndStoreLiveScores(config, 'key')
  expect(result.resolved).toBe(2)
  expect(error).not.toHaveBeenCalled()
})

describe('the live poller and the backstop racing on one market (round 5)', () => {
  it('reads the market the other path settled, to the same winner, as settled', async () => {
    stored = { m1: 'm1-home', m2: 'm2-home' }
    jest
      .mocked(resolveMarketHelper)
      // m1: the other path committed first.
      .mockImplementationOnce(async (_c, _r, _u, _args, onState) => {
        onState?.('started')
        throw new Error('Contract is already resolved')
      })
      // m2: the locked read lost a serialization race instead.
      .mockImplementationOnce(async () => {
        throw Object.assign(
          new Error('could not serialize access due to concurrent update'),
          { code: '40001' }
        )
      })
    const result = await pollAndStoreLiveScores(config, 'key')
    expect(result.resolved).toBe(2)
    expect(error).not.toHaveBeenCalled()
  })

  it('ERRORs when the market is resolved to another outcome', async () => {
    stored = { m1: 'm1-away' }
    jest
      .mocked(resolveMarketHelper)
      .mockImplementationOnce(async () => {
        throw new Error('Contract is already resolved')
      })
      .mockResolvedValueOnce({ contract: {} as never })
    const result = await pollAndStoreLiveScores(config, 'key')
    expect(result.resolved).toBe(1)
    const lines = error.mock.calls.map((c) => c[0] as string)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(
      `[sports-resolve] WC: m1 ("Who wins m1?") is already resolved to Argentina, by the other path or by hand, but this run read the final as Brazil`
    )
    expect(error.mock.calls[0][1]).toMatchObject({ contractId: 'm1' })
  })
})

describe('an outcome conflict after a failure on the same market (round 6)', () => {
  it('emails both: the failure, then the conflict at once', async () => {
    ids = ['f1', 'f2']
    jest
      .mocked(resolveMarketHelper)
      // First run: f1's deadlock rolls its payout back.
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      })
      .mockResolvedValueOnce({ contract: {} as never })
      // Next run, inside the hour: f1 is resolved to the other team.
      .mockImplementationOnce(async () => {
        throw new Error('Contract is already resolved')
      })
      .mockResolvedValueOnce({ contract: {} as never })
    await pollAndStoreLiveScores(config, 'key')
    stored = { f1: 'f1-away' }
    await pollAndStoreLiveScores(config, 'key')
    const lines = error.mock.calls.map((c) => c[0] as string)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain(
      `[sports-resolve] WC: f1 ("Who wins f1?") finished but didn't settle (it failed before its resolution committed; the next run tries again): deadlock detected`
    )
    expect(lines[1]).toContain(
      `[sports-resolve] WC: f1 ("Who wins f1?") is already resolved to Argentina, by the other path or by hand, but this run read the final as Brazil`
    )
  })
})

describe('a market resolved to a payout split (round 6)', () => {
  it('reads CHOOSE_MULTIPLE with all of it on the winner as settled', async () => {
    ids = ['s1', 's2']
    stored = { s1: 'CHOOSE_MULTIPLE', s2: 'MKT' }
    storedSplits = {
      s1: { 's1-home': 100 },
      s2: { 's2-home': 1, 's2-away': 0 },
    }
    jest.mocked(resolveMarketHelper).mockImplementation(async () => {
      throw new Error('Contract is already resolved')
    })
    const result = await pollAndStoreLiveScores(config, 'key')
    expect(result.resolved).toBe(2)
    expect(error).not.toHaveBeenCalled()
  })

  it('ERRORs on a split that pays anyone else', async () => {
    ids = ['d1', 'd2']
    stored = { d1: 'CHOOSE_MULTIPLE', d2: 'CHOOSE_MULTIPLE' }
    storedSplits = {
      d1: { 'd1-home': 50, 'd1-away': 50 },
      d2: { 'd2-away': 100 },
    }
    jest.mocked(resolveMarketHelper).mockImplementation(async () => {
      throw new Error('Contract is already resolved')
    })
    const result = await pollAndStoreLiveScores(config, 'key')
    expect(result.resolved).toBe(0)
    const lines = error.mock.calls.map((c) => c[0] as string)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain(
      `[sports-resolve] WC: d1 ("Who wins d1?") is already resolved to CHOOSE_MULTIPLE (Brazil 50%, Argentina 50%), by the other path or by hand, but this run read the final as Brazil`
    )
    expect(lines[1]).toContain(
      `[sports-resolve] WC: d2 ("Who wins d2?") is already resolved to CHOOSE_MULTIPLE (Argentina 100%), by the other path or by hand, but this run read the final as Brazil`
    )
  })
})

describe('a split’s shares in a conflict email (round 7)', () => {
  it('shows every positive share', async () => {
    ids = ['p1', 'p2']
    stored = { p1: 'CHOOSE_MULTIPLE', p2: 'MKT' }
    storedSplits = {
      p1: { 'p1-home': 99.9, 'p1-away': 0.1 },
      p2: { 'p2-home': 99.96, 'p2-away': 0.04 },
    }
    jest.mocked(resolveMarketHelper).mockImplementation(async () => {
      throw new Error('Contract is already resolved')
    })
    await pollAndStoreLiveScores(config, 'key')
    const lines = error.mock.calls.map((c) => c[0] as string)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain(
      `p1 ("Who wins p1?") is already resolved to CHOOSE_MULTIPLE (Brazil 99.9%, Argentina 0.1%),`
    )
    expect(lines[1]).toContain(
      `p2 ("Who wins p2?") is already resolved to MKT (Brazil >99.9%, Argentina <0.1%),`
    )
  })
})

it('never shows 100% beside another paid answer, however small (round 8)', async () => {
  ids = ['q1', 'q2']
  // The sum rounds to 100: the winner's share is exactly 100 in floating point.
  stored = { q1: 'MKT', q2: 'q2-home' }
  storedSplits = { q1: { 'q1-home': 100, 'q1-away': 1e-15 } }
  jest.mocked(resolveMarketHelper).mockImplementation(async () => {
    throw new Error('Contract is already resolved')
  })
  await pollAndStoreLiveScores(config, 'key')
  const lines = error.mock.calls.map((c) => c[0] as string)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(
    `q1 ("Who wins q1?") is already resolved to MKT (Brazil >99.9%, Argentina <0.1%),`
  )
})
