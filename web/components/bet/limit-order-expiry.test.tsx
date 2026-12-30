// Which expiry a new limit order starts with. From web/:
//   node -r ./test-register.cjs --test components/bet/limit-order-expiry.test.tsx
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import * as React from 'react'
import type { MarketContract } from 'common/contract'
import { HOUR_MS, WEEK_MS } from 'common/util/time'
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
  p: 0.5,
  prob: 0.5,
} as unknown as MarketContract

let page: ReturnType<typeof openPage>
let Menu: unknown
let Panel: React.FunctionComponent<any>
let sections: React.ReactNode[]

// A browser with this saved in it.
const openBrowser = async (saved: Record<string, string> = {}) => {
  // Loads what the form imports before there is a page: some of it would ask
  // more of the page than this one has.
  await import('./limit-order-panel')
  page = openPage({ localStorage: saved })
  standIn({
    // Runs the real form, but keeps its sections instead of drawing them.
    'web/components/layout/col': {
      Col: (props: Props) => {
        sections.push(props.children)
        return null
      },
    },
    'web/lib/service/analytics': { track: () => {}, withTracking: () => {} },
    'web/lib/api/api': { api: async () => ({}) },
  })
  reload(
    'web/lib/util/local',
    'web/hooks/use-persistent-local-state',
    'web/components/bet/limit-order-panel'
  )
  Panel = (await import('./limit-order-panel')).default
  Menu = (await import('../widgets/dropdown-menu')).default
}
const closeBrowser = async () => {
  await unmountAll()
  page.close()
  restoreModules()
}

afterEach(closeBrowser)

// Opens the form, as a window or another page would, and reads its menu.
const openForm = async (filledIn: Props = {}) => {
  await unmountAll()
  const Form = () => {
    sections = []
    return (
      <Panel
        contract={market}
        user={undefined}
        unfilledBets={[]}
        balanceByUserId={{}}
        outcome="YES"
        {...filledIn}
      />
    )
  }
  await mountComponent(Form)
}
const menu = () =>
  sections
    .flatMap((children) => React.Children.toArray(children) as Element[])
    .filter((child) => child.type === Menu)
    .at(-1)!.props
const chosen = () => {
  const [label] = React.Children.toArray(menu().buttonContent.props.children)
  return (label as Element).props.children
}
const pick = (name: string) =>
  settled(() =>
    menu()
      .items.find((item: Props) => item.name === name)
      .onClick()
  )

const findButton = (node: React.ReactNode): Props =>
  (React.Children.toArray(node) as Element[])
    .map(({ props }) =>
      props?.size === 'xl' ? props : props && findButton(props.children)
    )
    .find(Boolean)!

const pressed = { betAmount: 20, initialProb: 0.41, prefillTimestamp: 1 }

test('pressing an order in the book does not change later orders', async () => {
  await openBrowser()
  await openForm({ ...pressed, expiration: 1 })
  assert.equal(chosen(), 'Expires immediately')
  await openForm()
  assert.equal(chosen(), 'Never expires')
})

test('nor the next order in the same form', async () => {
  await openBrowser()
  const user = { id: 'me', balance: 1000 }
  await openForm({ ...pressed, user, expiration: 1 })
  await settled(() => void findButton(sections).onClick())
  assert.equal(chosen(), 'Never expires')
})

test('copying an order does not change later orders', async () => {
  await openBrowser()
  await openForm()
  await pick('Expires in 1 week')
  await openForm({ expiration: HOUR_MS })
  assert.equal(chosen(), 'Expires in 1 hour')
  await openForm({ expiration: 0 })
  assert.equal(chosen(), 'Never expires')
  await openForm()
  assert.equal(chosen(), 'Expires in 1 week')
})

test('what you pick is remembered, also "Expires immediately"', async () => {
  await openBrowser()
  await openForm({ ...pressed, expiration: 1 })
  await pick('Expires in 1 day')
  assert.equal(chosen(), 'Expires in 1 day')
  await openForm()
  assert.equal(chosen(), 'Expires in 1 day')
  await pick('Expires immediately')
  await openForm()
  assert.equal(chosen(), 'Expires immediately')
})

test('an "Expires immediately" saved before is dropped, other choices are kept', async () => {
  await openBrowser({ 'limit-order-expiration': '1' })
  await openForm()
  assert.equal(chosen(), 'Never expires')
  await closeBrowser()
  await openBrowser({ 'limit-order-expiration': JSON.stringify(WEEK_MS) })
  await openForm()
  assert.equal(chosen(), 'Expires in 1 week')
})
