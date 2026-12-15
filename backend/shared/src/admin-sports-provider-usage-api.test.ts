import { isSportsBdlEnabled } from 'common/bdl/rollout'
jest.mock('common/bdl/rollout', () => ({
  isSportsBdlEnabled: jest.fn(() => true),
}))
import { API } from 'common/api/schema'
import type { SportsProviderUsage } from 'common/sports-provider-usage'
import { adminSportsProviderUsage } from '../../api/src/admin-sports-provider-usage'
import { getBdlRequestUsage } from './bdl/provider-usage-queries'
import { createSupabaseDirectClient } from './supabase/init'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => 'db'),
}))
jest.mock('shared/bdl/provider-usage-queries', () => ({
  getBdlRequestUsage: jest.fn(async () => ({ provider: 'bdl' })),
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (id: string) => id === 'admin',
}))

type Handler = (
  props: unknown,
  auth: { uid: string }
) => Promise<SportsProviderUsage>
const get = adminSportsProviderUsage as unknown as Handler

beforeEach(() => jest.clearAllMocks())

it('is a private, uncached, undocumented GET with no props', () => {
  expect(API['admin-sports-provider-usage']).toMatchObject({
    method: 'GET',
    authed: true,
    visibility: 'undocumented',
    cache: 'private, no-store',
  })
  expect(
    API['admin-sports-provider-usage'].props.safeParse({ provider: 'odds' })
      .success
  ).toBe(false)
})

it('refuses non-admins, and everyone while BDL is off, before opening the database', async () => {
  await expect(get({}, { uid: 'member' })).rejects.toMatchObject({ code: 403 })
  jest.mocked(isSportsBdlEnabled).mockReturnValue(false)
  try {
    await expect(get({}, { uid: 'admin' })).rejects.toMatchObject({
      code: 404,
    })
  } finally {
    jest.mocked(isSportsBdlEnabled).mockReturnValue(true)
  }
  expect(createSupabaseDirectClient).not.toHaveBeenCalled()
  expect(getBdlRequestUsage).not.toHaveBeenCalled()
})

it("returns BALLDONTLIE's usage to an admin", async () => {
  await expect(get({}, { uid: 'admin' })).resolves.toEqual({ provider: 'bdl' })
  expect(getBdlRequestUsage).toHaveBeenCalledWith('db')
})
