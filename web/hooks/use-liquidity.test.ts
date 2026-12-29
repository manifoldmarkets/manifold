// Liquidity is only read while something shows it. From web/:
//   node -r ./test-register.cjs --test hooks/use-liquidity.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

let page: ReturnType<typeof openPage>
let reads: number
let subscription: { enabled?: boolean; onBroadcast: () => void } | undefined

beforeEach(() => {
  page = openPage()
  reads = 0
  standIn({
    'web/lib/supabase/liquidity': {
      getLiquidityDocs: async () => [{ id: `read ${++reads}` }],
    },
    'client-common/hooks/use-api-subscription': {
      useApiSubscription: (options: typeof subscription) => {
        subscription = options
      },
    },
    'web/hooks/use-page-visible': { useIsPageVisible: () => true },
  })
  reload('web/hooks/use-liquidity')
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
})

test('nothing is read for a closed window, and each opening reads afresh', async () => {
  const { useLiquidity } = await import('./use-liquidity')
  let open = false
  let pool = 1
  let rows: { id: string }[] | undefined
  const { rerender } = await mountComponent(() => {
    rows = useLiquidity('market', `${pool}`, open)
    return null
  })
  pool++
  await rerender()
  assert.equal(reads, 0)
  assert.equal(subscription?.enabled, false)

  open = true
  await rerender()
  assert.equal(reads, 1)
  pool++
  await rerender()
  await settled(() => subscription?.onBroadcast())
  assert.equal(reads, 3)

  // The rows stay while the window fades out.
  open = false
  pool++
  await rerender()
  assert.equal(reads, 3)
  assert.equal(rows?.[0].id, 'read 3')

  open = true
  await rerender()
  assert.equal(rows?.[0].id, 'read 4')
})

test('without a condition it reads at once', async () => {
  const { useLiquidity } = await import('./use-liquidity')
  await mountComponent(() => void useLiquidity('market') ?? null)
  assert.equal(reads, 1)
})
