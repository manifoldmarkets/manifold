// The polls behind the perp panels stop while the tab is hidden, and what
// happened in the meantime is picked up on return. From web/:
//   node -r ./test-register.cjs --test components/perps/perp-polls.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

// The installed Node types predate this.
const { timers } = mock as unknown as {
  timers: {
    enable: (options: { apis: string[] }) => void
    tick: (ms: number) => void
    reset: () => void
  }
}

type Order = { id: string; status: string; createdTime: number }

let page: ReturnType<typeof openPage>
let user: { id: string } | null
let order: Order | null
let calls: { path: string; props: object }[]
let toasts: string[]

// How many reads were made since the last look.
const reads = () => calls.splice(0).length
const pass = (ms: number) => settled(() => timers.tick(ms))
const setHidden = (hidden: boolean) =>
  settled(() => {
    Object.assign(page.document, { hidden })
    page.document.dispatchEvent(new Event('visibilitychange'))
  })

beforeEach(() => {
  timers.enable({ apis: ['setInterval'] })
  page = openPage({
    setUp: (window) =>
      Object.assign(window, {
        setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
        clearInterval: (id: NodeJS.Timeout) => clearInterval(id),
      }),
  })
  Object.assign(page.document, { hidden: false })
  user = { id: 'me' }
  order = null
  calls = []
  toasts = []
  const toast = (text: string) => void toasts.push(text)
  standIn({
    'web/lib/api/api': {
      api: async (path: string, props: object) => {
        calls.push({ path, props })
        return path === 'get-perp-order' ? { order } : []
      },
    },
    'web/hooks/use-user': { useUser: () => user },
    'react-hot-toast': { toast: { success: toast, error: toast } },
  })
  reload(
    'web/components/perps/use-perp-order',
    'web/components/perps/use-perp-positions'
  )
})

afterEach(async () => {
  await unmountAll()
  page.close()
  timers.reset()
  restoreModules()
})

test('the order poll stops while hidden, and reports what finished', async () => {
  const { usePerpOrder } = await import('./use-perp-order')
  let filled = 0
  let accept: ((order: any) => void) | undefined
  await mountComponent(() => {
    accept = usePerpOrder('market', () => filled++).acceptOrder
    return null
  })
  assert.equal(reads(), 1)
  await pass(2000)
  await pass(2000)
  assert.equal(reads(), 2)

  order = { id: 'order', status: 'pending', createdTime: 1 }
  await settled(() => accept?.(order))
  await setHidden(true)
  order = { ...order, status: 'filled' }
  for (let i = 0; i < 30; i++) await pass(2000)
  assert.equal(reads(), 0)
  assert.deepEqual(toasts, [])

  await setHidden(false)
  assert.deepEqual(calls[0].props, { contractId: 'market', orderId: 'order' })
  assert.deepEqual(toasts, ['Order filled at the next price'])
  assert.equal(filled, 1)
  reads()
  await pass(2000)
  assert.equal(reads(), 1)
})

test('signed out, the order poll never runs', async () => {
  user = null
  const { usePerpOrder } = await import('./use-perp-order')
  await mountComponent(() => void usePerpOrder('market') ?? null)
  await pass(4000)
  await setHidden(true)
  await setHidden(false)
  assert.equal(reads(), 0)
})

test('the positions poll stops while hidden', async () => {
  const { usePerpPositions } = await import('./use-perp-positions')
  await mountComponent(() => void usePerpPositions('market') ?? null)
  await pass(15_000)
  assert.equal(reads(), 2)
  await setHidden(true)
  await pass(60_000)
  assert.equal(reads(), 0)
  await setHidden(false)
  assert.equal(reads(), 1)
})
