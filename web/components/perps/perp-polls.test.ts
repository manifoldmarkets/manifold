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

type Order = {
  id: string
  contractId: string
  status: string
  createdTime: number
}
const pendingOrder: Order = {
  id: 'order',
  contractId: 'market',
  status: 'pending',
  createdTime: 1,
}

let page: ReturnType<typeof openPage>
let user: { id: string } | null
let order: Order | null
// When the answer depends on whether the page asks for one order by id.
let answer: ((props: { orderId?: string }) => Order) | undefined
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
  answer = undefined
  calls = []
  toasts = []
  const toast = (text: string) => void toasts.push(text)
  standIn({
    'web/lib/api/api': {
      api: async (path: string, props: object) => {
        calls.push({ path, props })
        return path === 'get-perp-order'
          ? { order: answer ? answer(props) : order }
          : []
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
  mock.restoreAll()
  restoreModules()
})

test('the order poll is quick only while an order waits', async () => {
  const { usePerpOrder } = await import('./use-perp-order')
  await mountComponent(() => void usePerpOrder('market') ?? null)
  assert.equal(reads(), 1)
  // Placed in another tab: seen at the next look, then followed closely.
  order = pendingOrder
  await pass(14_000)
  assert.equal(reads(), 0)
  await pass(1000)
  assert.equal(reads(), 1)
  await pass(2000)
  assert.deepEqual(calls[0].props, { contractId: 'market', orderId: 'order' })
  assert.equal(reads(), 1)
  order = { ...order, status: 'filled' }
  await pass(2000)
  assert.deepEqual(toasts, ['Order filled at the next price'])
  reads()
  await pass(8000)
  assert.equal(reads(), 0)
})

test('an order placed elsewhere and filled between two looks is reported', async () => {
  const { usePerpOrder } = await import('./use-perp-order')
  let filled = 0
  const old = { ...pendingOrder, id: 'old', status: 'filled', createdTime: 0 }
  order = old
  await mountComponent(
    () => void usePerpOrder('market', () => filled++) ?? null
  )
  // Not one from before the page was opened.
  assert.deepEqual(toasts, [])
  order = { ...pendingOrder, status: 'filled' }
  await pass(15_000)
  assert.deepEqual(toasts, ['Order filled at the next price'])
  assert.equal(filled, 1)
  await pass(15_000)
  assert.equal(filled, 1)

  // One that came and went while the tab was hidden for an hour is old news.
  await setHidden(true)
  order = { ...order, id: 'while away', createdTime: 2 }
  const now = Date.now()
  mock.method(Date, 'now', () => now + 60 * 60_000)
  await setHidden(false)
  assert.equal(toasts.length, 1)
  assert.equal(filled, 1)
})

test('an order that finished before the page was opened is not reported', async () => {
  const { usePerpOrder } = await import('./use-perp-order')
  // A waiting order comes first, so it hides the newer one that is done.
  const newer = { ...pendingOrder, id: 'newer', status: 'filled' }
  newer.createdTime = 2
  order = pendingOrder
  let filled = 0
  await mountComponent(
    () => void usePerpOrder('market', () => filled++) ?? null
  )
  answer = ({ orderId }) =>
    orderId ? { ...pendingOrder, status: 'filled' } : newer
  await pass(2000)
  assert.deepEqual(calls.at(-1)?.props, { contractId: 'market' })
  assert.equal(filled, 1)
  assert.equal(toasts.length, 1)

  // One placed elsewhere after that is.
  answer = undefined
  order = { ...newer, id: 'latest', createdTime: 3 }
  await pass(15_000)
  assert.equal(filled, 2)
  assert.equal(toasts.length, 2)
})

test('an order placed elsewhere while another waits is reported', async () => {
  const { usePerpOrder } = await import('./use-perp-order')
  let filled = 0
  await mountComponent(
    () => void usePerpOrder('market', () => filled++) ?? null
  )
  // The page saw no order at all when it was opened.
  order = pendingOrder
  await pass(15_000)
  const newer = { ...pendingOrder, id: 'newer', status: 'filled' }
  newer.createdTime = 2
  answer = ({ orderId }) =>
    orderId ? { ...pendingOrder, status: 'filled' } : newer
  await pass(2000)
  assert.equal(filled, 2)
  assert.equal(toasts.length, 2)
})

test('an order placed in one panel is followed by the others', async () => {
  const { usePerpOrder } = await import('./use-perp-order')
  const panels: Record<string, ReturnType<typeof usePerpOrder>> = {}
  const panel = (name: string, contractId: string) =>
    mountComponent(() => {
      panels[name] = usePerpOrder(contractId)
      return null
    })
  await panel('trade', 'market')
  await panel('close', 'market')
  await panel('other', 'other market')
  const accept = (name: string, next: Order) =>
    settled(() => panels[name].acceptOrder(next as any))
  await accept('trade', pendingOrder)
  assert.equal(panels.close.pending, true)
  assert.equal(panels.other.pending, false)

  // The trade panel stays with its own order until that one is done.
  await accept('close', { ...pendingOrder, id: 'closing', createdTime: 2 })
  assert.equal(panels.close.order?.id, 'closing')
  assert.equal(panels.trade.order?.id, 'order')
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

  order = pendingOrder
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
  await pass(15_000)
  assert.equal(reads(), 1)
})

test('signed out, the order poll never runs', async () => {
  user = null
  const { usePerpOrder } = await import('./use-perp-order')
  await mountComponent(() => void usePerpOrder('market') ?? null)
  await pass(15_000)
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
