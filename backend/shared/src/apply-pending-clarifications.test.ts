// The scheduler job that applies a creator's clarification to their market an
// hour after it was suggested, if they did not apply or dismiss it themselves.

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('shared/apply-clarification', () => ({
  applyClarificationToContract: jest.fn(),
}))

import { BanType } from 'common/user'
import { applyPendingClarifications } from 'scheduler/jobs/apply-pending-clarifications'
import { applyClarificationToContract } from 'shared/apply-clarification'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getContract } from 'shared/utils'

const CREATOR = 'creator-1'
const pending = (id: number, contract_id: string) => ({
  id,
  contract_id,
  comment_id: `comment-${id}`,
  data: { markdown: `clarification ${id}` },
  older_than_7_days: false,
})

// Who created each market, and each creator's standing.
let creators: Record<string, string>
let accounts: Record<
  string,
  { data?: Record<string, unknown>; bans?: BanType[] } | 'missing'
>
let rows: ReturnType<typeof pending>[]
let marked: { id: number; as: 'applied' | 'cancelled' }[]

const pg = {
  manyOrNone: jest.fn(async () => rows),
  result: jest.fn().mockResolvedValue({ rowCount: 1 }),
  none: jest.fn(async (query: string, [id]: [number]) => {
    marked.push({
      id,
      as: query.includes('applied_time') ? 'applied' : 'cancelled',
    })
  }),
  multi: jest.fn(async (query: string, [uid]: [string]) => {
    if (!query.includes('from user_bans')) throw new Error('Unexpected query')
    const account = accounts[uid] ?? {}
    if (account === 'missing') return [[], []]
    return [
      [
        {
          id: uid,
          name: 'Creator',
          username: 'creator',
          data: account.data ?? {},
        },
      ],
      (account.bans ?? []).map((ban_type, id) => ({
        id,
        user_id: uid,
        ban_type,
        reason: null,
        created_at: new Date().toISOString(),
        created_by: 'mod',
        end_time: null,
        ended_by: null,
        ended_at: null,
      })),
    ]
  }),
}

beforeEach(() => {
  jest.clearAllMocks()
  creators = { c1: CREATOR }
  accounts = {}
  rows = [pending(1, 'c1')]
  marked = []
  jest.mocked(createSupabaseDirectClient).mockReturnValue(pg as never)
  jest
    .mocked(getContract)
    .mockImplementation(async (_pg, id) =>
      creators[id]
        ? ({ id, slug: `slug-${id}`, creatorId: creators[id] } as never)
        : undefined
    )
})

it('applies a clarification for a creator in good standing', async () => {
  await applyPendingClarifications()
  expect(applyClarificationToContract).toHaveBeenCalledWith(
    pg,
    expect.objectContaining({ id: 'c1' }),
    'comment-1',
    'clarification 1'
  )
  expect(marked).toEqual([{ id: 1, as: 'applied' }])
  // It asked about the market's creator.
  expect(pg.multi).toHaveBeenCalledWith(expect.any(String), [CREATOR])
})

it.each([
  ['banned from market control', { bans: ['marketControl' as const] }],
  ['deleted', { data: { userDeleted: true } }],
  ['missing', 'missing' as const],
])(
  'leaves a recent clarification pending when its creator is %s',
  async (_what, account) => {
    accounts = { [CREATOR]: account }
    await applyPendingClarifications()
    expect(applyClarificationToContract).not.toHaveBeenCalled()
    expect(pg.none).not.toHaveBeenCalled()
    expect(pg.result).not.toHaveBeenCalled()
  }
)

it('applies the same pending clarification once the ban ends', async () => {
  accounts = { [CREATOR]: { bans: ['marketControl'] } }
  await applyPendingClarifications()
  expect(applyClarificationToContract).not.toHaveBeenCalled()
  expect(pg.none).not.toHaveBeenCalled()
  expect(pg.result).not.toHaveBeenCalled()

  accounts = {}
  await applyPendingClarifications()
  expect(applyClarificationToContract).toHaveBeenCalledWith(
    pg,
    expect.objectContaining({ id: 'c1' }),
    'comment-1',
    'clarification 1'
  )
  expect(marked).toEqual([{ id: 1, as: 'applied' }])
})

it('cancels a blocked clarification older than 7 days only while pending', async () => {
  accounts = { [CREATOR]: { bans: ['marketControl'] } }
  rows[0].older_than_7_days = true
  await applyPendingClarifications()
  expect(pg.manyOrNone).toHaveBeenCalledWith(
    expect.stringContaining(
      "created_time < now() - interval '7 days' as older_than_7_days"
    ),
    []
  )
  expect(pg.result).toHaveBeenCalledWith(
    expect.stringMatching(
      /set cancelled_time = now\(\)\s+where id = \$1 and applied_time is null and cancelled_time is null/
    ),
    [1]
  )
  expect(applyClarificationToContract).not.toHaveBeenCalled()
  expect(pg.none).not.toHaveBeenCalled()
})

it('still applies one for a creator whose bans do not cover editing a market', async () => {
  accounts = {
    [CREATOR]: {
      bans: ['posting', 'trading', 'purchase', 'modAlert'],
      data: { isBannedFromPosting: true },
    },
  }
  await applyPendingClarifications()
  expect(applyClarificationToContract).toHaveBeenCalledTimes(1)
  expect(marked).toEqual([{ id: 1, as: 'applied' }])
})

it('judges each market by its own creator', async () => {
  creators = { c1: CREATOR, c2: 'creator-2', c3: 'creator-3' }
  accounts = { 'creator-2': { bans: ['marketControl'] } }
  rows = [
    pending(1, 'c1'),
    pending(2, 'c2'),
    pending(3, 'c3'),
    pending(4, 'gone'),
  ]
  await applyPendingClarifications()
  expect(marked).toEqual([
    { id: 1, as: 'applied' },
    { id: 3, as: 'applied' },
    // No such market: cancelled, as before.
    { id: 4, as: 'cancelled' },
  ])
  expect(applyClarificationToContract).toHaveBeenCalledTimes(2)
})
