// A limit price that is not a whole percent. From web/:
//   node -r ./test-register.cjs --test components/bet/limit-price-whole.test.tsx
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

const market = {
  id: 'c1',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  token: 'MANA',
  pool: { YES: 100, NO: 100 },
  p: 0.5,
  prob: 0.5,
  collectedFees: { creatorFee: 0, platformFee: 0, liquidityFee: 0 },
}

let page: ReturnType<typeof openPage>
let Panel: React.FunctionComponent<any>
// The form's sections as last drawn, and the orders it sent.
let sections: React.ReactNode[]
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
      api: async (_path: string, props: Props) => {
        sent.push(props)
        return { betId: 'b1' }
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

// The props of the newest element on screen for which `is` holds.
const find = (is: (props: Props) => unknown): Props => {
  const search = (node: React.ReactNode): Props | undefined => {
    for (const child of React.Children.toArray(node)) {
      const props = (child as React.ReactElement<Props>).props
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
const price = () => find((props) => props.type === 'number')

const openForm = (contract: Props) =>
  mountComponent(() => (
    <Panel
      contract={contract}
      user={{ id: 'me', balance: 1000 }}
      unfilledBets={[]}
      balanceByUserId={{}}
      outcome="YES"
    />
  ))
// Types a price and presses Buy, without leaving the box.
const order = async (value: string) => {
  await settled(() => find((props) => props.showSlider).onChange(100))
  await settled(() => price().onChange({ target: { value } }))
  assert.equal(price().value, Number(value), 'the box keeps what you type')
  await settled(() => void find((props) => props.size === 'xl').onClick())
  return sent.pop()?.limitProb
}

test('the order has a whole percent, and so has the box afterwards', async () => {
  await openForm(market)
  assert.equal(await order('42.5'), 0.43)
  assert.equal(await order('7.25'), 0.07)
  assert.equal(await order('30'), 0.3)

  await settled(() => price().onChange({ target: { value: '42.5' } }))
  await settled(() => price().onBlur())
  assert.equal(price().value, 43)
})

test('an old number market keeps its decimals', async () => {
  await openForm({
    ...market,
    outcomeType: 'PSEUDO_NUMERIC',
    min: 0,
    max: 10,
    isLogScale: false,
  })
  assert.equal(await order('4.25'), 0.425)
  await settled(() => price().onBlur?.())
  assert.equal(price().value, 4.25)
})
