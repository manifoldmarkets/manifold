// useBetsOnce asks for nothing until it is enabled. From web/:
//   node -r ./test-register.cjs --test hooks/use-bets-once.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { useBetsOnce } from 'client-common/hooks/use-bets'
import {
  mountComponent,
  openPage,
  settled,
  unmountAll,
} from 'web/lib/native/test-page'

let page: ReturnType<typeof openPage>
beforeEach(() => {
  page = openPage()
})
afterEach(async () => {
  await unmountAll()
  page.close()
})

test('no request without a user, and a late answer is not shown', async () => {
  const requests: { userId?: string; answer: () => void }[] = []
  const api = ({ userId }: { userId?: string }) =>
    new Promise<any>((resolve) =>
      requests.push({ userId, answer: () => resolve([{ id: `by ${userId}` }]) })
    )
  let userId: string | undefined
  let bets: { id: string }[] | undefined
  const shown = () => bets?.[0].id
  const { rerender } = await mountComponent(() => {
    bets = useBetsOnce(api, { contractId: 'market', userId }, !!userId)
    return null
  })
  assert.equal(requests.length, 0)

  userId = 'one'
  await rerender()
  await settled(() => requests[0].answer())
  assert.equal(shown(), 'by one')

  userId = 'two'
  await rerender()
  assert.equal(shown(), undefined)
  userId = undefined
  await rerender()
  await settled(() => requests[1].answer())
  assert.equal(shown(), undefined)
  assert.equal(requests.length, 2)

  userId = 'one'
  await rerender()
  assert.equal(shown(), 'by one')
})
