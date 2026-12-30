// A topic's page is cached for hours, and the site reloads it after a new
// name. So a change has to refresh the page before the call returns.
const mockPg = { oneOrNone: jest.fn() }
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => mockPg),
}))
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  revalidateStaticProps: jest.fn(),
}))
jest.mock('shared/supabase/utils', () => ({ update: jest.fn() }))
jest.mock('./helpers/endpoint', () => ({
  ...jest.requireActual('common/api/utils'),
  authEndpoint: (fn: unknown) => fn,
  validate: (_schema: unknown, value: unknown) => value,
}))

import { update } from 'shared/supabase/utils'
import { revalidateStaticProps } from 'shared/utils'
import { updategroup } from './update-group'

const rename = (role: string) => {
  mockPg.oneOrNone.mockResolvedValueOnce({ role }).mockResolvedValueOnce(null)
  return (updategroup as any)(
    { body: { id: 'g1', name: 'New name' } },
    { uid: 'u1' }
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPg.oneOrNone.mockReset()
  jest.mocked(update).mockResolvedValue({ id: 'g1', slug: 'old-name' } as never)
  jest.mocked(revalidateStaticProps).mockResolvedValue(undefined)
})

describe('updategroup', () => {
  it("refreshes the topic's page before it returns", async () => {
    let refreshed = false
    jest.mocked(revalidateStaticProps).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      refreshed = true
    })
    await rename('admin')
    expect(revalidateStaticProps).toHaveBeenCalledWith('/topic/old-name')
    expect(refreshed).toBe(true)
  })

  it("doesn't report a saved change as failed when the refresh fails", async () => {
    jest.mocked(revalidateStaticProps).mockRejectedValue(new Error('offline'))
    await expect(rename('admin')).resolves.toEqual({ status: 'success' })
  })

  it('changes nothing for someone who is not a topic admin', async () => {
    await expect(rename('member')).rejects.toMatchObject({ code: 403 })
    expect(update).not.toHaveBeenCalled()
    expect(revalidateStaticProps).not.toHaveBeenCalled()
  })
})
