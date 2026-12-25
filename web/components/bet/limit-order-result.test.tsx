// What the limit order form says and does once an order is placed. From web/:
//   node -r ./test-register.cjs --test components/bet/limit-order-result.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import * as React from 'react'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Props = Record<string, any>
type Element = React.ReactElement<Props>

const market = {
  id: 'c1',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  token: 'MANA',
  pool: { YES: 100, NO: 100 },
  p: 0.37,
  prob: 0.37,
  collectedFees: { creatorFee: 0, platformFee: 0, liquidityFee: 0 },
}

let page: ReturnType<typeof openPage>
let Panel: React.FunctionComponent<any>
// The form's sections as last drawn, and what the server answers.
let sections: React.ReactNode[]
let answer: () => Promise<Props>
let sent: Props[]

beforeEach(async () => {
  // Loads what the form imports before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./limit-order-panel')
  sections = []
  sent = []
  page = openPage()
  standIn({
    // Runs the real form, but keeps its sections instead of drawing them.
    'web/components/layout/col': {
      Col: (props: Props) => {
        sections.unshift(props.children)
        return null
      },
    },
    'web/lib/service/analytics': { track: () => {}, withTracking: () => {} },
    'web/lib/api/api': {
      api: (_path: string, props: Props) => {
        sent.push(props)
        return answer()
      },
    },
  })
  reload('web/components/bet/limit-order-panel')
  Panel = (await import('./limit-order-panel')).default
})

afterEach(async () => {
  await unmountAll()
  page.close()
  restoreModules()
})

const openForm = () =>
  mountComponent(() => (
    <Panel
      contract={market}
      user={{ id: 'me', balance: 1000 }}
      unfilledBets={[]}
      balanceByUserId={{}}
      outcome="YES"
      betAmount={100}
      initialProb={0.2}
    />
  ))

// The props of the newest element on screen for which `is` holds.
const find = (is: (props: Props) => unknown): Props => {
  const search = (node: React.ReactNode): Props | undefined => {
    for (const { props } of React.Children.toArray(node) as Element[]) {
      const found = props && (is(props) ? props : search(props.children))
      if (found) return found
    }
  }
  for (const section of sections) {
    const found = search(section)
    if (found) return found
  }
  return assert.fail('not on screen')
}
const button = () => find((p) => p.size === 'xl')
const amount = () => find((p) => p.showSlider).amount
const announced = () => find((p) => 'message' in p).message

const place = async (result: Props, expiry?: string) => {
  if (expiry)
    await settled(() =>
      find((p) => p.items)
        .items.find((item: Props) => item.name === expiry)
        .onClick()
    )
  answer = async () => ({
    betId: 'b1',
    outcome: 'YES',
    orderAmount: 100,
    limitProb: 0.2,
    createdTime: 1000,
    isFilled: result.amount === 100,
    ...result,
  })
  await settled(() => void button().onClick())
}

test('says what became of the order', async () => {
  await openForm()
  assert.equal(announced(), undefined)
  await place({ amount: 0 })
  assert.equal(announced(), 'Order placed, waiting at 20%')
})

test('partly and wholly filled', async () => {
  await openForm()
  await place({ amount: 30 })
  assert.equal(announced(), 'Ṁ30 filled, Ṁ70 waiting at 20%')
  await unmountAll()
  await openForm()
  await place({ amount: 30.6 })
  assert.equal(announced(), 'Ṁ30 filled, Ṁ70 waiting at 20%')
  await unmountAll()
  await openForm()
  await place({ amount: 100 })
  assert.equal(announced(), 'Order filled')
})

test('an order that expires at once does not wait', async () => {
  for (const [amount, text] of [
    [0, 'Nothing filled, order expired'],
    [30, 'Ṁ30 filled, the rest expired'],
  ] as const) {
    await openForm()
    await place({ amount, expiresAt: 1001 }, 'Expires immediately')
    assert.equal(announced(), text)
    await unmountAll()
  }
})

test('an order with an hour to go does', async () => {
  await openForm()
  await place({ amount: 0, expiresAt: 3_601_000 }, 'Expires in 1 hour')
  assert.equal(announced(), 'Order placed, waiting at 20%')
})

test('the amount is cleared, so a second press sends nothing', async () => {
  await openForm()
  assert.equal(amount(), 100)
  await place({ amount: 0 })
  assert.equal(amount(), undefined)
  assert.equal(button().disabled, true)
  await settled(() => void button().onClick())
  assert.equal(sent.length, 1)
})

test('a refused order keeps the amount and is not said to be placed', async () => {
  await openForm()
  answer = () => Promise.reject(new Error('no connection'))
  await settled(() => void button().onClick())
  assert.equal(amount(), 100)
  assert.equal(announced(), undefined)
})
