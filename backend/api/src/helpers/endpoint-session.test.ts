// An API key must never reach an admin- route or a listed private-data /
// money route: typedEndpoint refuses it before validation or the handler.
// Ordinary routes keep taking keys, and signed-in sessions reach everything.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    oneOrNone: async () => ({ id: 'admin' }),
  }),
}))
jest.mock('firebase-admin', () => ({
  auth: () => ({
    verifyIdToken: jest.fn(async () => ({ user_id: 'admin' })),
  }),
}))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: false,
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  // An ordinary account. Admin and mod keys meet the same route gate (see
  // endpoint-staff-key.test.ts).
  getUnbannedPrivateUserByKey: jest.fn(async () => ({ id: 'user' })),
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (id: string) => id === 'admin',
}))

import type { Request, Response } from 'express'
import type { APIPath } from 'common/api/schema'
import { HOUSE_API_KEY_ACCOUNT_IDS } from 'common/envs/constants'
import {
  type APIHandler,
  keyRefusedOnRoute,
  requiresSignedInSession,
  typedEndpoint,
} from './endpoint'

const call = async (
  name: APIPath,
  authorization: string,
  query: Record<string, unknown> = {}
) => {
  const handler = jest.fn(async () => ({ ok: true }))
  const endpoint = typedEndpoint(
    name,
    handler as unknown as APIHandler<typeof name>
  )
  const req = {
    query,
    body: query,
    params: {},
    get: (header: string) =>
      header === 'Authorization' ? authorization : undefined,
  } as unknown as Request
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await endpoint(req, res as unknown as Response, next)
  return { handler, next }
}

const KEY = 'Key 00000000-0000-4000-8000-000000000000'
const JWT = 'Bearer signed-in-session'

it.each([
  ['admin-get-prize-claims', {}],
  ['admin-get-mana-sales', {}],
  ['get-user-info', { userId: 'someone' }],
  ['get-user-reports', {}],
  ['get-mod-reports', { statuses: ['new'] }],
] as const)('refuses an API key on %s before the handler', async (name, q) => {
  const { handler, next } = await call(name, KEY, q)
  expect(handler).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 403 }))
})

it.each([
  ['admin-get-prize-claims', {}],
  ['get-user-info', { userId: 'someone' }],
  ['get-user-reports', {}],
  ['get-mod-reports', { statuses: ['new'] }],
] as const)('lets a signed-in session reach %s', async (name, q) => {
  const { handler, next } = await call(name, JWT, q)
  expect(next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledTimes(1)
})

it('keeps API keys working on ordinary routes', async () => {
  const { handler, next } = await call('me', KEY)
  expect(next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledTimes(1)
})

it('covers every admin- route and nothing ordinary', () => {
  expect(requiresSignedInSession('admin-sports-create-markets')).toBe(true)
  expect(requiresSignedInSession('admin-delete-user')).toBe(true)
  expect(requiresSignedInSession('super-ban-user')).toBe(true)
  expect(requiresSignedInSession('anonymize-user')).toBe(true)
  expect(requiresSignedInSession('manalink')).toBe(true)
  expect(requiresSignedInSession('internal-write-oracle-price')).toBe(true)
  expect(requiresSignedInSession('set-model-classification')).toBe(true)
  expect(requiresSignedInSession('shop-reset-all')).toBe(true)
  expect(requiresSignedInSession('get-user-reports')).toBe(true)
  expect(requiresSignedInSession('get-mod-reports')).toBe(true)
  expect(requiresSignedInSession('update-mod-report')).toBe(true)
  expect(requiresSignedInSession('me/private/update')).toBe(false)
  expect(requiresSignedInSession('bet')).toBe(false)
  expect(requiresSignedInSession('market')).toBe(false)
  // Not listed: the perp creation scripts call them with a house account's
  // key, which lookupUser accepts for 24 hours. Every other key is refused
  // there.
  expect(requiresSignedInSession('create-perp')).toBe(false)
  expect(requiresSignedInSession('get-known-oracle-feeds')).toBe(false)
  for (const name of ['create-perp', 'get-known-oracle-feeds'] as const) {
    expect(keyRefusedOnRoute(name, 'admin')).toBe(true)
    expect(keyRefusedOnRoute(name, 'user')).toBe(true)
    for (const houseId of HOUSE_API_KEY_ACCOUNT_IDS)
      expect(keyRefusedOnRoute(name, houseId)).toBe(false)
  }
  expect(keyRefusedOnRoute('admin-delete-user', 'admin')).toBe(true)
  for (const houseId of HOUSE_API_KEY_ACCOUNT_IDS)
    expect(keyRefusedOnRoute('admin-delete-user', houseId)).toBe(true)
  expect(keyRefusedOnRoute('bet', 'admin')).toBe(false)
  expect(keyRefusedOnRoute('market', 'admin')).toBe(false)
})
