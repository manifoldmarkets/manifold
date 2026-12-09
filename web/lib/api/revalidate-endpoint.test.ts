// node:test suite for the page revalidation endpoint
// (pages/api/v0/revalidate.ts). From web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/api/revalidate-endpoint.test.ts

import { afterEach, beforeEach, test } from 'node:test'
import * as assert from 'node:assert/strict'
import crypto from 'crypto'
import type { NextApiRequest, NextApiResponse } from 'next'

import handler from 'web/pages/api/v0/revalidate'

const SECRET = 'revalidate-test-secret'
const PATH = '/Alice/a-market'
const previousSecret = process.env.API_SECRET

beforeEach(() => {
  process.env.API_SECRET = SECRET
})

afterEach(() => {
  if (previousSecret === undefined) delete process.env.API_SECRET
  else process.env.API_SECRET = previousSecret
})

const call = async (
  query: Record<string, string | string[]>,
  headers: Record<string, string | string[]> = {}
) => {
  const result: { status: number; body?: unknown; revalidated: string[] } = {
    status: 200,
    revalidated: [],
  }
  const res = {
    status(code: number) {
      result.status = code
      return res
    },
    json(body: unknown) {
      result.body = body
      return res
    },
    async revalidate(path: string) {
      result.revalidated.push(path)
    },
  }
  await handler(
    { query, headers } as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  )
  return result
}

test('the secret is accepted in the x-api-secret header', async () => {
  const result = await call(
    { pathToRevalidate: PATH },
    { 'x-api-secret': SECRET }
  )
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { revalidated: true })
  assert.deepEqual(result.revalidated, [PATH])
})

test('compares the header secret using equal-length buffers', async (t) => {
  const compare = t.mock.method(crypto, 'timingSafeEqual')
  const result = await call(
    { pathToRevalidate: PATH },
    { 'x-api-secret': 'wrong' }
  )
  assert.equal(result.status, 401)
  assert.equal(compare.mock.calls.length, 1)
  const [left, right] = compare.mock.calls[0].arguments
  assert.ok(Buffer.isBuffer(left) && Buffer.isBuffer(right))
  assert.equal(left.byteLength, right.byteLength)
})

test('an API server that has not been redeployed can still use the query', async () => {
  const result = await call({ pathToRevalidate: PATH, apiSecret: SECRET })
  assert.equal(result.status, 200)
  assert.deepEqual(result.revalidated, [PATH])
})

test('a wrong or missing secret is a 401 and revalidates nothing', async () => {
  const attempts: [
    Record<string, string>,
    Record<string, string | string[]>
  ][] = [
    [{}, {}],
    [{}, { 'x-api-secret': 'wrong' }],
    [{}, { 'x-api-secret': SECRET + 'x' }],
    [{}, { 'x-api-secret': SECRET.slice(0, -1) }],
    [{}, { 'x-api-secret': '' }],
    [{ apiSecret: 'wrong' }, {}],
    [{ apiSecret: '' }, {}],
    // A header that is present decides; the query is not a second chance.
    [{ apiSecret: SECRET }, { 'x-api-secret': 'wrong' }],
  ]
  for (const [query, headers] of attempts) {
    const result = await call({ pathToRevalidate: PATH, ...query }, headers)
    assert.equal(result.status, 401, JSON.stringify([query, headers]))
    assert.deepEqual(result.body, { message: 'Invalid api secret' })
    assert.deepEqual(result.revalidated, [])
  }
})

test('nothing is accepted when the server has no secret configured', async () => {
  delete process.env.API_SECRET
  const missing = await call({ pathToRevalidate: PATH })
  assert.equal(missing.status, 401)
  assert.deepEqual(missing.revalidated, [])
  for (const secret of ['', 'undefined', SECRET]) {
    const viaHeader = await call(
      { pathToRevalidate: PATH },
      { 'x-api-secret': secret }
    )
    const viaQuery = await call({ pathToRevalidate: PATH, apiSecret: secret })
    assert.equal(viaHeader.status, 401)
    assert.equal(viaQuery.status, 401)
    assert.deepEqual(viaHeader.revalidated.concat(viaQuery.revalidated), [])
  }
})

test('malformed requests are a 400, not a 500', async () => {
  const noPath = await call({}, { 'x-api-secret': SECRET })
  assert.equal(noPath.status, 400)
  const extra = await call(
    { pathToRevalidate: PATH, other: '1' },
    { 'x-api-secret': SECRET }
  )
  assert.equal(extra.status, 400)
  const repeated = await call(
    { pathToRevalidate: PATH, apiSecret: [SECRET, SECRET] },
    {}
  )
  assert.equal(repeated.status, 400)
  assert.deepEqual(
    noPath.revalidated.concat(extra.revalidated, repeated.revalidated),
    []
  )
})
