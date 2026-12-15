import { omit } from 'lodash'
import { API } from 'common/api/schema'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  readLeagueAutomation,
  saveLeagueAutomation,
} from 'shared/bdl/league-automation'
import {
  adminSetSportsLeagueAutomation,
  adminSportsLeagueAutomation,
} from './admin-sports-league-automation'
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (id: string) => id === 'admin',
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => 'db'),
}))
jest.mock('shared/bdl/league-automation', () => ({
  readLeagueAutomation: jest.fn(),
  saveLeagueAutomation: jest.fn(),
}))
jest.mock('shared/utils', () => ({ LOCAL_ONLY: true }))
const setting = {
  scope: 'mma',
  enabled: false,
  baseAnte: 100,
  cap: null,
  kickoffKeepAmount: null,
}
const schema = API['admin-set-sports-league-automation'].props
const changes = [
  { expected: setting, next: { ...setting, enabled: true, cap: 0 } },
]
const [read, save] = [
  adminSportsLeagueAutomation,
  adminSetSportsLeagueAutomation,
] as unknown as ((args: unknown, auth: { uid: string }) => Promise<unknown>)[]
const master = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
beforeEach(() => {
  jest.clearAllMocks()
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
})
afterEach(() => {
  if (master === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = master
})
it('accepts the full range of supported caps and rejects stale-scope substitution, duplicates and invalid funding fields', () => {
  expect(schema.safeParse({ changes }).success).toBe(true)
  const row = {
    scope: 'wave:4',
    enabled: false,
    baseAnte: null,
    cap: 2147483647,
    kickoffKeepAmount: null,
  }
  expect(
    schema.safeParse({
      changes: [{ expected: row, next: { ...row, cap: null } }],
    }).success
  ).toBe(true)
  for (const fields of [
    { baseAnte: 0 },
    { baseAnte: null },
    { baseAnte: 1.2 },
    { cap: -1 },
    { cap: 2147483648 },
    { scope: 'nba' },
    { scope: 'f1' },
  ]) {
    expect(
      schema.safeParse({
        changes: [{ expected: setting, next: { ...setting, ...fields } }],
      }).success
    ).toBe(false)
  }
  expect(schema.safeParse({ changes: [...changes, ...changes] }).success).toBe(
    false
  )
  expect(
    schema.safeParse({
      changes: [{ expected: row, next: { ...row, enabled: true } }],
    }).success
  ).toBe(false)
})
it.each([read, save])(
  'checks operator identity and the emergency stop before database access',
  async (handler) => {
    await expect(handler({ changes }, { uid: 'user' })).rejects.toMatchObject({
      code: 403,
    })
    process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
    await expect(handler({ changes }, { uid: 'admin' })).rejects.toMatchObject({
      code: 404,
    })
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  }
)
it('passes each expected and replacement row through a single authenticated save', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue([setting])
  await expect(read({}, { uid: 'admin' })).resolves.toEqual({ rows: [setting] })
  await expect(save({ changes }, { uid: 'admin' })).resolves.toEqual({
    saved: true,
  })
  expect(saveLeagueAutomation).toHaveBeenCalledWith('db', changes, 'admin')
})

it('accepts an empty esports list and prevents omitting or injecting settings for another league', () => {
  const row = { ...setting, scope: 'cs', esportsTournaments: ['IEM'] }
  const accepts = (expected: unknown, next: unknown) =>
    schema.safeParse({ changes: [{ expected, next }] }).success
  expect(accepts(row, { ...row, esportsTournaments: [] })).toBe(true)
  expect(accepts(row, { ...row, esportsTournaments: undefined })).toBe(false)
  expect(accepts(setting, { ...setting, esportsTournaments: [] })).toBe(false)
  expect(accepts(row, { ...row, esportsTournaments: ['IEM', 'iem'] })).toBe(
    false
  )
})

it('accepts an amount left at kickoff from 0, or off, on a league, and only off on a shared budget', () => {
  const accepts = (expected: unknown, next: unknown) =>
    schema.safeParse({ changes: [{ expected, next }] }).success
  for (const kickoffKeepAmount of [null, 0, 1, 1000, 2147483647])
    expect(accepts(setting, { ...setting, kickoffKeepAmount })).toBe(true)
  for (const kickoffKeepAmount of [-1, 1.5, NaN, '500', 2147483648])
    expect(accepts(setting, { ...setting, kickoffKeepAmount })).toBe(false)
  const missing = omit(setting, 'kickoffKeepAmount')
  expect(accepts(setting, missing)).toBe(false)
  expect(accepts(missing, setting)).toBe(false)
  for (const scope of ['global', 'wave:2']) {
    const shared = { ...setting, scope, baseAnte: null }
    expect(accepts(shared, shared)).toBe(true)
    expect(accepts(shared, { ...shared, kickoffKeepAmount: 0 })).toBe(false)
    expect(accepts({ ...shared, kickoffKeepAmount: 1000 }, shared)).toBe(false)
  }
})
