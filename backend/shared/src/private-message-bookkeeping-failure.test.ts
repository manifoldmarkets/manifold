// Private messages: once the message is saved, a step after it that fails must
// not reach the sender as an error, or they send it again. Real code against a
// fake client that fails the queries it is told to.
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: true,
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
}))
jest.mock('shared/analytics', () => ({ track: jest.fn() }))
jest.mock('shared/create-push-notifications', () => ({
  createPushNotifications: jest.fn(),
}))
jest.mock('shared/websockets/server', () => ({ broadcast: jest.fn() }))

import { createPrivateUserMessageMain } from './supabase/private-messages'
import { log } from './utils'
import { broadcast } from './websockets/server'

const INSERT = 'insert into private_user_messages'
const TOUCH_CHANNEL = 'update private_user_message_channels'
const MARK_JOINED = "set status = 'joined'"
const OTHER_MEMBERS = 'the other members'

const send = async (failing?: string) => {
  const ran: string[] = []
  const query = (result: unknown) => async (sql: string) => {
    ran.push(sql)
    if (failing && sql.includes(failing)) throw new Error('database busy')
    return result
  }
  const pg = {
    oneOrNone: query({}),
    // Two other members, so nobody is sent a push.
    manyOrNone: query([{ user_id: 'ann' }, { user_id: 'bob' }]),
    one: query({ created_time: 'now' }),
    none: query(null),
    map: async (sql: string) => {
      if (failing === OTHER_MEMBERS) throw new Error('database busy')
      return query(['ann', 'bob'])(sql)
    },
  }
  const result = await createPrivateUserMessageMain(
    { id: 'sender' } as any,
    7,
    { type: 'doc' },
    pg as any,
    'private'
  ).catch((error: Error) => error)
  return { result, saves: ran.filter((sql) => sql.includes(INSERT)).length }
}
const told = () => jest.mocked(broadcast).mock.calls.map(([topic]) => topic)

beforeEach(() => jest.clearAllMocks())

it.each([
  ['the channel update', TOUCH_CHANNEL],
  ['marking the sender as joined', MARK_JOINED],
])('is sent, and everyone is told, when %s fails', async (_name, failing) => {
  const { result, saves } = await send(failing)

  expect(result).toMatchObject({ status: 'success' })
  expect(saves).toBe(1)
  expect(told()).toEqual([
    'private-user-messages/ann',
    'private-user-messages/bob',
    'private-user-messages/sender',
  ])
  expect(log.error).toHaveBeenCalledTimes(1)
})

it('is sent when the other members cannot be read', async () => {
  const { result, saves } = await send(OTHER_MEMBERS)

  expect(result).toMatchObject({ status: 'success' })
  expect(saves).toBe(1)
  expect(told()).toEqual(['private-user-messages/sender'])
  expect(log.error).toHaveBeenCalledTimes(1)
})

it('still reports a message that was not saved', async () => {
  const { result } = await send(INSERT)

  expect(result).toEqual(new Error('database busy'))
  expect(broadcast).not.toHaveBeenCalled()
})
