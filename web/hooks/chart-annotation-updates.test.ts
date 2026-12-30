import { test } from 'node:test'
import assert from 'node:assert/strict'
import { latestChartEdit, observeChartChange } from './chart-annotation-updates'
test('late saves cannot resurrect a deleted note or replace a newer update', async () => {
  const pending = latestChartEdit(7, async () => 'old')
  observeChartChange(7)
  observeChartChange(7)
  assert.equal(await pending, undefined)
  const first = latestChartEdit(7, async () => 'first')
  const last = latestChartEdit(7, async () => 'last')
  assert.equal(await last, 'last')
  assert.equal(await first, undefined)
})
test('a disconnected save still applies and unrelated changes are isolated', async () => {
  const pending = latestChartEdit(12, async () => 'updated')
  observeChartChange(7)
  assert.equal(await pending, 'updated')
  await assert.rejects(
    latestChartEdit(12, async () => {
      throw Error('offline')
    })
  )
  assert.equal(await latestChartEdit(12, async () => 'retry'), 'retry')
})
