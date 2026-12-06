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
beforeEach(() => {
  jest.clearAllMocks()
  error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
  jest.spyOn(log, 'warn').mockImplementation(() => undefined)
  jest.spyOn(log, 'info').mockImplementation(() => undefined)
  jest.mocked(getUser).mockResolvedValue({ id: 'sports' } as User)
  const markets = [market('m1', 'fd-1'), market('m2', 'fd-2')]
  const pg = {
    oneOrNone: jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('count(*)')) return { count: '1' }
      const found = markets.find((m) => m.id === params[0])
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
        ? markets.map((data) => ({ data }))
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
    userUpdates: [],
  })
  const result = await pollAndStoreLiveScores(config, 'key')
  expect(result.resolved).toBe(2)
  expect(error).not.toHaveBeenCalled()
})
