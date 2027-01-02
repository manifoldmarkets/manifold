// Buying with crypto, from the button press to the mana. From web/:
//   node -r ./test-register.cjs --test hooks/use-crypto-checkout.test.tsx
import { APIError } from 'common/api/utils'
import {
  type CryptoOrder,
  type CryptoOrderStatus,
} from 'common/crypto-checkout'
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
import { type useCryptoCheckout } from './use-crypto-checkout'

type Checkout = ReturnType<typeof useCryptoCheckout>

// Node has had these since 20. The installed type package predates them.
const { timers } = mock as unknown as {
  timers: {
    enable: (options: { apis: string[] }) => void
    tick: (ms: number) => void
    reset: () => void
  }
}

const makeOrder = (
  status: CryptoOrderStatus,
  fields: Partial<CryptoOrder> = {}
): CryptoOrder => ({
  id: 'order-1',
  status,
  amountDollars: 10,
  receivedDollars: 0,
  manaAmount: null,
  ...fields,
})

let checkout: Checkout
let calls: string[]
let orderChanges: number
// What the API answers. A test changes these as the order moves along.
let created: () => Promise<{ orderId: string; clientSecret: string }>
let latest: () => Promise<CryptoOrder>
let canceled: () => Promise<CryptoOrder>
let closePage = () => {}

const mount = async () => {
  const { useCryptoCheckout } = await import('./use-crypto-checkout')
  await mountComponent(function Buyer() {
    checkout = useCryptoCheckout({ onOrderChange: () => orderChanges++ })
    return null
  })
}

const paymentWindow = () => {
  assert.ok(checkout.paymentWindow, 'the payment window is open')
  return checkout.paymentWindow.props
}

const openWindow = async () => {
  await mount()
  await settled(() => void checkout.start({ amountDollars: 10 }))
  return paymentWindow()
}

// Lets the next check of the order run, and its answer arrive.
const nextPoll = (ms = 3000) => settled(() => timers.tick(ms))

const count = (path: string) => calls.filter((call) => call === path).length

beforeEach(() => {
  process.env.NEXT_PUBLIC_UNIFOLD_KEY = 'pk_test'
  timers.enable({ apis: ['setTimeout', 'Date'] })
  mock.method(console, 'error', () => {})
  calls = []
  orderChanges = 0
  created = async () => ({ orderId: 'order-1', clientSecret: 'secret' })
  latest = async () => makeOrder('awaiting_payment')
  canceled = async () => makeOrder('canceled')
  standIn({
    'web/lib/api/api': {
      api: (path: string) => {
        calls.push(path)
        if (path === 'create-crypto-order') return created()
        if (path === 'get-crypto-order') return latest()
        if (path === 'cancel-crypto-order') return canceled()
        throw new Error(`Unexpected call: ${path}`)
      },
    },
    'web/components/checkout/unifold-window': { default: () => null },
  })
  reload('web/hooks/use-crypto-checkout')
  closePage = openPage().close
})

afterEach(async () => {
  await unmountAll()
  restoreModules()
  closePage()
  timers.reset()
  mock.restoreAll()
  delete process.env.NEXT_PUBLIC_UNIFOLD_KEY
})

test('opens the window with the new order', async () => {
  const props = await openWindow()
  assert.equal(props.clientSecret, 'secret')
  assert.equal(checkout.isBusy, true)
  assert.equal(checkout.payment, undefined)
})

test('closed before picking a way to pay: gives the order up', async () => {
  const { onClose } = await openWindow()
  await settled(onClose)
  assert.equal(count('cancel-crypto-order'), 1)
  assert.equal(checkout.isBusy, false)
  assert.equal(checkout.payment, undefined)
  assert.equal(orderChanges, 1)
})

test('closed after picking a way to pay: asks, and cancels nothing', async () => {
  const { onMethodPicked, onClose } = await openWindow()
  await settled(onMethodPicked)
  await settled(onClose)
  assert.equal(checkout.payment?.isAsking, true)
  assert.equal(count('cancel-crypto-order'), 0)

  await settled(() => void checkout.cancel())
  assert.equal(count('cancel-crypto-order'), 1)
  assert.equal(checkout.payment, undefined)
})

for (const [name, answer] of [
  [
    'fails',
    async () => {
      throw new Error('offline')
    },
  ],
  ['is not confirmed', async () => makeOrder('awaiting_payment')],
] as const) {
  test(`a cancel that ${name} keeps an order that may be paid`, async () => {
    canceled = answer
    const { onMethodPicked, onClose } = await openWindow()
    await settled(onMethodPicked)
    await settled(onClose)
    await settled(() => void checkout.cancel())
    assert.equal(checkout.payment?.isAsking, true)
    assert.match(checkout.payment?.error ?? '', /couldn't cancel/)

    latest = async () => makeOrder('credited', { manaAmount: 1100 })
    await nextPoll()
    assert.equal(checkout.payment?.order?.status, 'credited')
  })
}

test('a wallet that answers late only counts for its own order', async () => {
  const first = await openWindow()
  await settled(first.onMethodPicked)
  await settled(first.onClose)
  await settled(() => void checkout.cancel())

  created = async () => ({ orderId: 'order-2', clientSecret: 'secret-2' })
  await settled(() => void checkout.start({ amountDollars: 10 }))
  await settled(first.onPaid)
  await settled(paymentWindow().onClose)
  // Nothing was chosen for the second order, so it is given up.
  assert.equal(count('cancel-crypto-order'), 2)
  assert.equal(checkout.payment, undefined)
})

test('a wallet that answers while we ask answers the question', async () => {
  const { onMethodPicked, onPaid, onClose } = await openWindow()
  await settled(onMethodPicked)
  await settled(onClose)
  await settled(onPaid)
  assert.equal(checkout.payment?.isAsking, false)
  assert.equal(checkout.payment?.isReceived, false)
})

test('a payment that turns up while we ask answers the question', async () => {
  const { onMethodPicked, onClose } = await openWindow()
  await settled(onMethodPicked)
  await settled(onClose)
  latest = async () => makeOrder('processing', { receivedDollars: 10 })
  await nextPoll()
  assert.equal(checkout.payment?.isAsking, false)
  assert.equal(count('cancel-crypto-order'), 0)
})

test("the window's success is not the mana: waits for the API", async () => {
  const { onPaid, onClose } = await openWindow()
  // Both at once, as when the buyer closes the window the moment it's done.
  await settled(() => {
    onPaid()
    onClose()
  })
  assert.equal(count('cancel-crypto-order'), 0)
  assert.equal(checkout.payment?.isAsking, false)
  assert.equal(checkout.payment?.isReceived, false)
  assert.equal(checkout.payment?.order?.status, 'awaiting_payment')

  latest = async () => makeOrder('credited', { manaAmount: 1100 })
  await nextPoll()
  assert.equal(checkout.payment?.order?.manaAmount, 1100)
  assert.equal(orderChanges, 1)

  // Nothing left to ask about.
  const polls = count('get-crypto-order')
  await nextPoll(60_000)
  assert.equal(count('get-crypto-order'), polls)
})

test('a cancel that came too late shows the payment', async () => {
  canceled = async () => makeOrder('processing', { receivedDollars: 10 })
  const { onClose } = await openWindow()
  latest = canceled
  await settled(onClose)
  assert.equal(count('cancel-crypto-order'), 1)
  assert.equal(checkout.payment?.order?.status, 'processing')
  latest = async () => makeOrder('credited', { manaAmount: 1000 })
  await nextPoll()
  assert.equal(checkout.payment?.order?.status, 'credited')
})

test('a part payment can be finished in the same order', async () => {
  latest = async () => makeOrder('processing', { receivedDollars: 6 })
  const { onClose } = await openWindow()
  await settled(onClose)
  assert.equal(count('cancel-crypto-order'), 0)

  await settled(checkout.reopenWindow)
  assert.equal(paymentWindow().clientSecret, 'secret')
  assert.equal(count('create-crypto-order'), 1)
  await settled(paymentWindow().onClose)
  assert.equal(count('cancel-crypto-order'), 0)
  assert.equal(checkout.payment?.order?.receivedDollars, 6)
})

test('paying the rest never asks for the same money twice', async () => {
  latest = async () => makeOrder('processing', { receivedDollars: 6 })
  const { onClose } = await openWindow()
  await settled(onClose)
  assert.equal(checkout.payment?.isMoreComing, false)

  await settled(checkout.reopenWindow)
  await settled(paymentWindow().onPaid)
  await settled(paymentWindow().onClose)
  await nextPoll()
  assert.equal(checkout.payment?.order?.receivedDollars, 6)
  assert.equal(checkout.payment?.isMoreComing, true)

  latest = async () => makeOrder('processing', { receivedDollars: 9 })
  await nextPoll()
  assert.equal(checkout.payment?.isMoreComing, false)
})

test('a late answer for an old order does not touch a part payment', async () => {
  const first = await openWindow()
  await settled(first.onMethodPicked)
  await settled(first.onClose)
  await settled(() => void checkout.cancel())

  created = async () => ({ orderId: 'order-2', clientSecret: 'secret-2' })
  latest = async () => makeOrder('processing', { receivedDollars: 6 })
  await settled(() => void checkout.start({ amountDollars: 10 }))
  await settled(paymentWindow().onPaid)
  await settled(paymentWindow().onClose)
  await settled(first.onPaid)
  assert.equal(checkout.payment?.isMoreComing, true)
})

test('a payment made while canceling stays on screen', async () => {
  let answer = () => {}
  canceled = () =>
    new Promise((resolve) => {
      answer = () => resolve(makeOrder('canceled'))
    })
  const { onMethodPicked, onPaid, onClose } = await openWindow()
  await settled(onMethodPicked)
  await settled(onClose)
  await settled(() => void checkout.cancel())
  await settled(onPaid)
  await settled(() => answer())
  assert.equal(checkout.payment?.order?.status, 'canceled')
})

test('a buyer who says they paid is not asked again', async () => {
  const { onMethodPicked, onClose } = await openWindow()
  await settled(onMethodPicked)
  await settled(onClose)
  await settled(checkout.confirmSent)
  await settled(checkout.reopenWindow)
  await settled(paymentWindow().onClose)
  assert.equal(checkout.payment?.isAsking, false)
})

test('a payment on its way has not arrived yet', async () => {
  latest = async () => makeOrder('processing')
  const { onPaid, onClose } = await openWindow()
  await settled(onPaid)
  await settled(onClose)
  assert.equal(checkout.payment?.isReceived, false)
})

test('an order staff are looking at can still be credited', async () => {
  latest = async () => makeOrder('needs_review', { receivedDollars: 6 })
  const { onPaid, onClose } = await openWindow()
  await settled(onPaid)
  await settled(onClose)
  latest = async () => makeOrder('credited', { manaAmount: 1100 })
  await nextPoll()
  assert.equal(checkout.payment?.order?.status, 'credited')
  assert.equal(orderChanges, 1)
})

test('a failed check is tried again', async () => {
  const { onPaid, onClose } = await openWindow()
  latest = async () => {
    throw new Error('offline')
  }
  await settled(onPaid)
  await settled(onClose)
  await nextPoll()
  latest = async () => makeOrder('credited', { manaAmount: 1000 })
  await nextPoll()
  assert.equal(checkout.payment?.order?.status, 'credited')
})

test("shows the API's reason, and can start again", async () => {
  created = async () => {
    throw new APIError(409, 'A checkout for this offer is already in progress.')
  }
  await mount()
  await settled(() => void checkout.start({ offerId: 'offer-1' }))
  assert.match(checkout.error ?? '', /already in progress/)
  assert.equal(checkout.isBusy, false)
  assert.equal(checkout.paymentWindow, undefined)

  created = async () => ({ orderId: 'order-2', clientSecret: 'secret-2' })
  await settled(() => void checkout.start({ offerId: 'offer-1' }))
  assert.equal(checkout.error, undefined)
  assert.equal(checkout.offerId, 'offer-1')
  assert.equal(paymentWindow().clientSecret, 'secret-2')
})

test('without a key no order is made', async () => {
  delete process.env.NEXT_PUBLIC_UNIFOLD_KEY
  await mount()
  await settled(() => void checkout.start({ amountDollars: 10 }))
  assert.match(checkout.error ?? '', /pay by card/)
  assert.deepEqual(calls, [])
})

test('leaving an untouched window gives the order up', async () => {
  await openWindow()
  await unmountAll()
  assert.equal(count('cancel-crypto-order'), 1)
})

test('leaving after picking a way to pay cancels nothing', async () => {
  const { onMethodPicked } = await openWindow()
  await settled(onMethodPicked)
  await unmountAll()
  assert.equal(count('cancel-crypto-order'), 0)
})

test('leaving while the order is being made gives it up', async () => {
  let answer = () => {}
  created = () =>
    new Promise((resolve) => {
      answer = () => resolve({ orderId: 'order-1', clientSecret: 'secret' })
    })
  await mount()
  await settled(() => void checkout.start({ amountDollars: 10 }))
  await unmountAll()
  answer()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(count('cancel-crypto-order'), 1)
})
