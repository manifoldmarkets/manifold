import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { aiSeriesCreatorIds } from 'common/ai-hub'
import { commoditySeries } from 'common/commodities'
import { createUnlisted, proposals, total } from './create'

const fakeClient = () => {
  const writes: string[] = []
  return {
    writes,
    me: async () => ({
      id: aiSeriesCreatorIds('PROD')[0],
      username: 'creator',
      balance: total,
    }),
    getGroup: async (slug: string) => ({ slug, id: slug, name: slug }),
    getMarket: async () => undefined,
    createMarket: async (payload: {
      idempotencyKey: string
      question: string
      visibility: string
    }) => {
      assert.equal(payload.visibility, 'unlisted')
      writes.push(payload.idempotencyKey)
      return {
        id: payload.idempotencyKey,
        question: payload.question,
        isResolved: false,
        outcomeType: 'BINARY',
      }
    },
  }
}
test('six fixed IDs form two three-level ladders', async () => {
  const markets = proposals.map(({ payload: p }) => ({
    id: p.idempotencyKey,
    question: p.question,
    prob: p.initialProb / 100,
    traders: 0,
  }))
  assert.deepEqual(
    commoditySeries(markets).map((s) => s.cells.length),
    [3, 3]
  )
  assert.equal(new Set(markets.map((m) => m.id)).size, 6)
})
test('preflights every proposal before writing', async () => {
  const api = fakeClient()
  await assert.rejects(createUnlisted(api, 'creator', NaN))
  await assert.rejects(createUnlisted(api, 'creator', total - 1))
  await assert.rejects(createUnlisted(api, 'wrong', total))
  await assert.rejects(
    createUnlisted(
      {
        ...api,
        getGroup: async (slug) =>
          slug === 'oil' ? api.getGroup(slug) : undefined,
      },
      'creator',
      total
    )
  )
  assert.equal(api.writes.length, 0)
})
test('creates unlisted and skips existing IDs on rerun', async () => {
  const api = fakeClient()
  await createUnlisted(api, 'creator', total, Date.UTC(2026, 11, 19))
  const again = {
    ...api,
    getMarket: async (id: string) => ({
      id,
      question: proposals.find((p) => p.payload.idempotencyKey === id)!.payload
        .question,
      creatorId: aiSeriesCreatorIds('PROD')[0],
      outcomeType: 'BINARY',
      isResolved: false,
    }),
  }
  await createUnlisted(again, 'creator', total, Date.UTC(2026, 11, 19))
  assert.equal(api.writes.length, 6)
})
