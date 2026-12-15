jest.mock('./helpers/require-profile', () => ({ requireProfile: jest.fn() }))
jest.mock('common/bdl/rollout', () => ({
  isSportsBdlEnabled: jest.fn(() => true),
}))
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { createSupabaseDirectClient } from 'shared/supabase/init'
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => 'pg'),
}))
jest.mock('shared/bdl/major-settings', () => ({
  creationSettings: jest.fn(),
  saveCreationSetting: jest.fn(),
}))
jest.mock('shared/bdl/manual-creation', () => ({
  runManualCreation: jest.fn(),
  LeagueSwitchedOffError: class extends Error {},
}))
jest.mock('shared/utils', () => ({
  isProd: jest.fn(() => true),
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  LOCAL_ONLY: true,
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (id: string) => id === 'admin',
}))

import type { Request, Response } from 'express'
import { typedEndpoint } from './helpers/endpoint'
import { API } from 'common/api/schema'
import {
  LeagueSwitchedOffError,
  runManualCreation,
} from 'shared/bdl/manual-creation'
import {
  creationSettings,
  saveCreationSetting,
} from 'shared/bdl/major-settings'
import { isProd, log } from 'shared/utils'
import {
  adminSportsCreationSettings,
  adminCreateBdlMarkets,
  adminSetSportsCreationBudget,
} from './admin-sports-bdl'

type Call = (props: unknown, auth: { uid: string }) => Promise<unknown>
const [read, create, save] = [
  adminSportsCreationSettings,
  adminCreateBdlMarkets,
  adminSetSportsCreationBudget,
] as unknown as Call[]
const admin = { uid: 'admin' }
const date = '2027-04-01'
const leagueSettings = {
  league: 'nba',
  cap: 1000,
  baseAnte: 100,
  startsOn: date,
  groupSlugs: ['nba', 'nba'],
}
const result = {
  league: 'nba' as const,
  created: 0,
  wouldCreate: 1,
  skipped: 0,
  errors: 0,
  log: [
    {
      league: 'nba' as const,
      eventId: 'bdl:nba:44',
      question: 'Visitors at Hosts',
      status: 'dry-run' as const,
      reason: null,
      ante: 100,
      startTime: 1_800_000_000_000,
    },
  ],
}
const schema = API['admin-sports-create-bdl-markets'].props
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(isProd).mockReturnValue(true)
  jest.mocked(runManualCreation).mockResolvedValue(result)
})
it('rejects all three anonymous HTTP requests before invoking admin, storage or provider operations', async () => {
  const req = { get: () => undefined } as unknown as Request
  const res = {} as Response
  const endpoints = [
    typedEndpoint(
      'admin-sports-creation-settings',
      adminSportsCreationSettings
    ),
    typedEndpoint(
      'admin-sports-set-creation-budget',
      adminSetSportsCreationBudget
    ),
    typedEndpoint('admin-sports-create-bdl-markets', adminCreateBdlMarkets),
  ]
  for (const handle of endpoints) {
    const next = jest.fn()
    await handle(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 401 }))
  }
  expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  expect(creationSettings).not.toHaveBeenCalled()
  expect(saveCreationSetting).not.toHaveBeenCalled()
  expect(runManualCreation).not.toHaveBeenCalled()
})
it.each([read, create, save])(
  'requires an administrator before database or provider work',
  async (fn) => {
    await expect(fn({}, { uid: 'trader' })).rejects.toMatchObject({ code: 403 })
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
    expect(creationSettings).not.toHaveBeenCalled()
    expect(runManualCreation).not.toHaveBeenCalled()
    expect(saveCreationSetting).not.toHaveBeenCalled()
  }
)
it('persists league and shared caps as separate scopes with the operator identity', async () => {
  await save(leagueSettings, admin)
  expect(saveCreationSetting).toHaveBeenCalledWith(
    'pg',
    {
      scope: 'nba',
      cap: 1000,
      baseAnte: 100,
      startsOn: date,
      groupSlugs: ['nba'],
    },
    'admin',
    null
  )
  await save({ scope: 'wave:2', cap: 0 }, admin)
  expect(saveCreationSetting).toHaveBeenCalledWith(
    'pg',
    {
      scope: 'wave:2',
      cap: 0,
      baseAnte: null,
      startsOn: null,
      groupSlugs: null,
    },
    'admin',
    null
  )
  jest.mocked(creationSettings).mockResolvedValue([])
  await expect(read({}, admin)).resolves.toEqual({ settings: [] })
})
it('previews and creates through the shared league runner on the API provider budget', async () => {
  await expect(
    create(schema.parse({ league: 'nba', dryRun: true }), admin)
  ).resolves.toEqual(result)
  expect(runManualCreation).toHaveBeenLastCalledWith({
    league: 'nba',
    dryRun: true,
    keys: undefined,
    role: 'api',
  })
  // A preview writes nothing, so it is not logged as a creation.
  expect(log).not.toHaveBeenCalled()
  jest.mocked(isProd).mockReturnValue(false)
  const selected = schema.parse({
    league: 'mma',
    dryRun: false,
    keys: ['bdl:mma:7:1-2'],
    maxAnte: 100,
  })
  await create(selected, admin)
  expect(runManualCreation).toHaveBeenLastCalledWith({
    league: 'mma',
    dryRun: false,
    keys: ['bdl:mma:7:1-2'],
    maxAnte: 100,
    role: 'dev',
  })
  expect(log).toHaveBeenCalledWith(
    '[sports-bdl-admin] manual creation',
    expect.objectContaining({ league: 'mma', maxAnte: 100, userId: 'admin' })
  )
})
it('answers 409 when "create now" is asked of a league that is off', async () => {
  jest
    .mocked(runManualCreation)
    .mockRejectedValueOnce(new LeagueSwitchedOffError('pga'))
  await expect(
    create(schema.parse({ league: 'pga', dryRun: false }), admin)
  ).rejects.toMatchObject({ code: 409 })
})
it.each([
  { startsOn: '2027-02-30' },
  { groupSlugs: ['a,b'] },
  { groupSlugs: [] },
  { baseAnte: 0 },
  { cap: -1 },
  { cap: 2147483648 },
])('rejects invalid budget inputs %p', (invalid) => {
  expect(
    API['admin-sports-set-creation-budget'].props.safeParse({
      ...leagueSettings,
      ...invalid,
    }).success
  ).toBe(false)
})
it('round-trips uncapped budgets as both the expected and the new value', async () => {
  const stored = {
    scope: 'global',
    cap: null,
    baseAnte: null,
    startsOn: null,
    groupSlugs: null,
  }
  jest.mocked(creationSettings).mockResolvedValueOnce([stored])
  await expect(read({}, admin)).resolves.toEqual({ settings: [stored] })
  const budgetSchema = API['admin-sports-set-creation-budget'].props
  for (const next of [leagueSettings, { scope: 'global', cap: 0 }]) {
    const expected = {
      ...stored,
      scope: 'league' in next ? next.league : next.scope,
    }
    const input = budgetSchema.parse({ ...next, expected })
    await save(input, admin)
    expect(saveCreationSetting).toHaveBeenLastCalledWith(
      'pg',
      expect.objectContaining({ cap: next.cap }),
      'admin',
      expected
    )
    expect(
      budgetSchema.safeParse({ ...next, cap: null, expected }).success
    ).toBe(true)
  }
})

it('accepts a zero spending cap and rejects more than 200 event selections', () => {
  expect(
    API['admin-sports-set-creation-budget'].props.safeParse({
      scope: 'global',
      cap: 0,
    }).success
  ).toBe(true)
  const many = Array.from({ length: 201 }, (_, i) => 'bdl:nba:' + (i + 1))
  const selected = { league: 'nba', dryRun: false, maxAnte: 100 }
  expect(schema.safeParse({ ...selected, keys: many }).success).toBe(false)
  expect(schema.safeParse({ ...selected, keys: many.slice(1) }).success).toBe(
    true
  )
})
it('binds a selected creation to the previewed ante, and nothing else to one', () => {
  const keys = ['bdl:nba:7']
  expect(schema.safeParse({ league: 'nba', dryRun: false, keys }).success).toBe(
    false
  )
  for (const maxAnte of [0, 1.5, 10_001])
    expect(
      schema.safeParse({ league: 'nba', dryRun: false, keys, maxAnte }).success
    ).toBe(false)
  for (const props of [
    { league: 'nba', dryRun: true, maxAnte: 100 },
    { league: 'nba', dryRun: false, maxAnte: 100 },
    { league: 'nba', dryRun: true, keys, maxAnte: 100 },
  ])
    expect(schema.safeParse(props).success).toBe(false)
})

it.each([read, create, save])(
  'returns 404 before opening the database or calling a provider when rollout is off',
  async (call) => {
    jest.mocked(isSportsBdlEnabled).mockReturnValueOnce(false)
    await expect(call({}, admin)).rejects.toMatchObject({ code: 404 })
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
    expect(runManualCreation).not.toHaveBeenCalled()
    expect(creationSettings).not.toHaveBeenCalled()
    expect(saveCreationSetting).not.toHaveBeenCalled()
  }
)
it('takes exact, distinct game keys from the chosen league and nothing else', () => {
  const base = { league: 'nba', dryRun: false, maxAnte: 100 }
  for (const keys of [
    [],
    ['bdl:nhl:7'],
    ['bdl:nba:01'],
    ['bdl:nba:7:season'],
    ['bdl:nba:7', 'bad'],
    ['bdl:nba:7', 'bdl:nba:7'],
  ])
    expect(schema.safeParse({ ...base, keys }).success).toBe(false)
  expect(schema.safeParse({ ...base, keys: ['bdl:nba:7'] }).success).toBe(true)
  expect(schema.safeParse({ league: 'nba', dryRun: false }).success).toBe(true)
  expect(schema.safeParse({ league: 'nba', dryRun: true }).success).toBe(true)
  // The retired per-game confirmations and force mode are refused.
  for (const extra of [
    { force: true },
    { competitionId: 'nba-regular-2026-27' },
    { maxAntes: { 'bdl:nba:7': 100 } },
    { confirmations: {} },
  ])
    expect(
      schema.safeParse({ ...base, keys: ['bdl:nba:7'], ...extra }).success
    ).toBe(false)
})
it('covers every automatic league, and no other', () => {
  for (const league of ['nba', 'epl', 'ncaaf', 'mma', 'atp', 'pga', 'cs'])
    expect(schema.safeParse({ league, dryRun: true }).success).toBe(true)
  expect(
    schema.safeParse({
      league: 'atp',
      dryRun: false,
      keys: ['bdl:atp:15451:2-5'],
      maxAnte: 100,
    }).success
  ).toBe(true)
  for (const league of ['f1', 'wta', 'ucl', 'imaginary', 'wave:1', 'global'])
    expect(schema.safeParse({ league, dryRun: true }).success).toBe(false)
  const budgetSchema = API['admin-sports-set-creation-budget'].props
  expect(
    budgetSchema.safeParse({ ...leagueSettings, league: 'epl' }).success
  ).toBe(true)
  expect(
    budgetSchema.safeParse({ ...leagueSettings, league: 'imaginary' }).success
  ).toBe(false)
})
