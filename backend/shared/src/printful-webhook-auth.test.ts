jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: jest.fn() },
}))
jest.mock('shared/supabase/notifications', () => ({
  insertNotificationToSupabase: jest.fn(),
}))
jest.mock(
  'shared/notifications/create-personalized-mana-offer-notification',
  () => ({ createPersonalizedManaOfferNotification: jest.fn() })
)

import * as crypto from 'node:crypto'
import { Request, Response } from 'express'
import { printfulWebhook } from 'api/printful-webhook'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const SECRET = 'printful-test-secret'
const previousSecret = process.env.PRINTFUL_WEBHOOK_SECRET

// An event type the handler acknowledges without touching the database.
const body = {
  type: 'order_updated',
  data: { order: { id: 123, status: 'pending' } },
}

const deliver = async (token: unknown) => {
  const res = { status: jest.fn(), send: jest.fn() }
  res.status.mockReturnValue(res)
  await printfulWebhook(
    { query: { token }, body } as unknown as Request,
    res as unknown as Response
  )
  return {
    status: res.status.mock.calls[0]?.[0] as number,
    sent: res.send.mock.calls[0]?.[0] as string,
  }
}

beforeEach(() => {
  process.env.PRINTFUL_WEBHOOK_SECRET = SECRET
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  if (previousSecret === undefined) delete process.env.PRINTFUL_WEBHOOK_SECRET
  else process.env.PRINTFUL_WEBHOOK_SECRET = previousSecret
  jest.restoreAllMocks()
  jest.clearAllMocks()
})

it('accepts a delivery that carries the configured token', async () => {
  expect(await deliver(SECRET)).toEqual({ status: 200, sent: 'OK' })
})

it('compares the webhook token using equal-length buffers', async () => {
  const compare = jest.spyOn(crypto, 'timingSafeEqual')
  expect((await deliver('wrong')).status).toBe(401)
  expect(compare).toHaveBeenCalledTimes(1)
  const [left, right] = compare.mock.calls[0]
  expect(Buffer.isBuffer(left) && Buffer.isBuffer(right)).toBe(true)
  expect(left.byteLength).toBe(right.byteLength)
})

it.each([
  ['a missing token', undefined],
  ['an empty token', ''],
  ['a wrong token of the same length', 'printful-test-secreT'],
  ['a prefix of the token', SECRET.slice(0, -1)],
  ['the token with a suffix', SECRET + 'x'],
  ['a repeated token parameter', [SECRET, SECRET]],
  ['a nested token parameter', { a: SECRET }],
])('refuses %s with 401 and does nothing else', async (_name, token) => {
  expect(await deliver(token)).toEqual({ status: 401, sent: 'Unauthorized' })
  expect(createSupabaseDirectClient).not.toHaveBeenCalled()
})

it('refuses every delivery when no secret is configured', async () => {
  delete process.env.PRINTFUL_WEBHOOK_SECRET
  expect((await deliver('')).status).toBe(401)
  expect((await deliver(undefined)).status).toBe(401)
  expect((await deliver('undefined')).status).toBe(401)
})
