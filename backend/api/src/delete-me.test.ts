jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  log: Object.assign(jest.fn(), { info: jest.fn(), warn: jest.fn() }),
  metrics: { inc: jest.fn() },
}))
jest.mock('shared/supabase/users', () => ({
  updateUser: jest.fn(),
  updatePrivateUser: jest.fn(),
}))
jest.mock('shared/analytics', () => ({ getIp: jest.fn() }))

import type { Request } from 'express'
import { updatePrivateUser } from 'shared/supabase/users'
import { getPrivateUser, getUser } from 'shared/utils'
import { deleteMe } from './delete-me'
import { AuthedUser } from './helpers/endpoint'

const auth = { uid: 'me', creds: { kind: 'jwt' } } as AuthedUser
const requestDelete = () =>
  deleteMe({ username: 'someone' }, auth, {} as Request)

// What the private user holds after each write, as in the database.
let privateUser: Record<string, unknown>

beforeEach(() => {
  privateUser = { id: 'me', email: 'me@example.com' }
  jest.mocked(getUser).mockResolvedValue({ username: 'someone' } as never)
  jest
    .mocked(getPrivateUser)
    .mockImplementation(async () => ({ ...privateUser } as never))
  jest
    .mocked(updatePrivateUser)
    .mockImplementation(async (_pg, _id, update) => {
      for (const [field, value] of Object.entries(update)) {
        // The removals are functions that write SQL.
        if (typeof value === 'function') delete privateUser[field]
        else privateUser[field] = value
      }
    })
})

describe('me/delete', () => {
  it('moves the email to where account recovery looks for it', async () => {
    await requestDelete()
    expect(privateUser).toEqual({ id: 'me', old_e_mail: 'me@example.com' })
  })

  it('keeps the saved email when the request is repeated', async () => {
    await requestDelete()
    await requestDelete()
    expect(privateUser).toEqual({ id: 'me', old_e_mail: 'me@example.com' })
  })
})
